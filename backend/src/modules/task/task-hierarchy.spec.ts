import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import {
  addHierarchyUpdate,
  readHierarchy,
  readHierarchyItems,
  rejectionTargets,
  rejectHierarchyItems,
  submitHierarchyReport,
} from './task-hierarchy';
import type { Actor, WorkScope } from '../core/core.service';

jest.mock('../../database/data-source', () => ({
  ensureDataSourceInitialized: jest.fn(() => {
    throw new Error('Unexpected database connection');
  }),
}));

const first = 'de5cbc21-d475-4ddf-9271-4942fb4ebb2b';
const second = 'e68ef50a-abd0-488b-bf76-a76abbac77cb';

const reviewer: Actor = {
  id: second,
  role: 'SUPERVISOR',
  display_name: 'Supervisor',
  email: null,
  auth_version: 1,
};
const reviewScope: WorkScope = {
  companyId: first,
  companyName: 'Company',
  employeeId: 'supervisor-employee',
  supervisorDepartmentIds: ['department'],
};

describe('task hierarchy review', () => {
  it('returns Self notes and photos to the original Admin using the saved progress ID on each assignment', async () => {
    const firstNote = {
      taskId: 'shared',
      assignmentId: 'worker-a',
      message: 'Counted',
      evidence: { progressUpdateId: 'photo-a', hasPhoto: true },
    };
    const secondNote = {
      taskId: 'shared',
      assignmentId: 'worker-b',
      message: 'Packing',
      evidence: { progressUpdateId: 'note-b', hasPhoto: false },
    };
    const regular = {
      taskId: 'ordinary',
      assignmentId: 'own',
      message: 'Checked',
    };
    const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>(
      async (sql, args = []) => {
        if (sql.includes('SELECT to_char(clock_timestamp()'))
          return [{ localDate: '2026-12-15' }];
        if (
          sql.includes("to_regclass('public.temporary_reporting_submissions')")
        )
          return [{ reporting: true }];
        if (sql.includes('SELECT h.id, h.task_id AS "taskId"')) {
          expect(args).toEqual([reviewScope.companyId, reviewer.id, null]);
          expect(sql).toContain('responsibility.admin_user_id = $2');
          expect(sql).toContain(
            'p.assignment_id = a.id AND p.id = submission.progress_update_id',
          );
          return [firstNote, secondNote, { ...regular, evidence: null }];
        }
        return [];
      },
    );
    const data = await readHierarchy(
      {
        manager: { query } as unknown as EntityManager,
        scope: reviewScope,
        actor: { ...reviewer, role: 'ADMIN' },
      },
      undefined,
    );
    expect(data.submittedSupervisorUpdates).toEqual([
      {
        taskId: 'shared',
        assignmentId: 'worker-a',
        message: 'Counted',
        progressUpdateId: 'photo-a',
        hasPhoto: true,
      },
      {
        taskId: 'shared',
        assignmentId: 'worker-b',
        message: 'Packing',
        progressUpdateId: 'note-b',
        hasPhoto: false,
      },
      regular,
    ]);
  });
  it.each([false, true])(
    'includes only the correct Employee evidence with reporting schema available=%s',
    async (reporting) => {
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) return [{ reporting }];
        return [];
      });
      await readHierarchyItems({
        manager: { query } as unknown as EntityManager,
        scope: reviewScope,
        actor: { ...reviewer, role: 'EMPLOYEE' },
      });
      const read = query.mock.calls.find(([sql]) =>
        sql.includes('FROM public.task_hierarchy_items i'),
      )![0];
      expect(read).toContain(
        "WHEN 'EMPLOYEE' THEN i.employee_user_id = $3 AND e.id = $2",
      );
      expect(read).toContain('placement.employee_id = $2');
      if (reporting) {
        expect(read).toContain(
          'submission.assignment_id = i.assignment_id AND submission.progress_update_id = i.progress_update_id',
        );
        expect(read).toContain(
          'submission.hierarchy_item_id = i.id AND submission.submitted_by_user_id = i.employee_user_id',
        );
        expect(read).toContain(
          'responsibility.supervisor_user_id = i.supervisor_user_id AND responsibility.admin_user_id = i.admin_user_id',
        );
        expect(read).toContain(
          "i.stage IN ('ADMIN_REVIEW', 'SUPERVISOR_REWORK')",
        );
        expect(read).toContain('i.supervisor_report_id IS NOT NULL');
      } else {
        expect(read).not.toContain('public.temporary_reporting_');
        expect(read).not.toContain('a.temporary_employee_id');
      }
    },
  );

  it.each([false, true])(
    'freezes two Self updates on one task and replays them once, prior daily report=%s',
    async (previous) => {
      const date = '2026-12-15';
      const originalReport = { id: 'report', localDate: date, decisions: [] };
      let report = previous ? originalReport : undefined;
      const firstEvidence = {
        taskId: 'task',
        assignmentId: 'temp-a',
        progressUpdateId: 'photo-a',
        note: 'Counted one',
      };
      const secondEvidence = {
        taskId: 'task',
        assignmentId: 'temp-b',
        progressUpdateId: 'photo-b',
        note: 'Counted two',
      };
      const saved = new Map<string, unknown[]>();
      const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>(
        async (sql, args = []) => {
          if (sql.includes("to_regclass('public.task_hierarchy_items')"))
            return [{ hierarchyAvailable: true }];
          if (
            sql.includes(
              "to_regclass('public.temporary_reporting_submissions')",
            )
          )
            return [{ reporting: true }];
          if (sql.includes('SELECT u.id FROM public.users u'))
            return [{ id: reviewer.id }];
          if (sql.includes('SELECT to_char(clock_timestamp()'))
            return [{ localDate: date }];
          if (sql.includes('SELECT r.id, to_char(r.local_date'))
            return report ? [report] : [];
          if (
            sql.includes(
              'FROM public.temporary_reporting_responsibilities responsibility',
            ) &&
            sql.includes('JOIN LATERAL')
          ) {
            expect(sql).toContain(
              'p.assignment_id = a.id AND p.recorded_by_user_id = $2',
            );
            expect(sql).toContain('p.recorded_at >= responsibility.changed_at');
            expect(sql).toContain(
              "p.recorded_at >= $3::date::timestamp AT TIME ZONE 'Asia/Kolkata'",
            );
            expect(sql).toContain(
              "a.status = 'COMPLETED' AND p.kind = 'COMPLETED' AND p.recorded_at <= a.completed_at",
            );
            expect(sql).toContain(
              'responsibility.collector_employee_id IS NULL',
            );
            return [firstEvidence, secondEvidence].filter(
              ({ assignmentId }) => !saved.has(assignmentId),
            );
          }
          if (sql.includes('INSERT INTO public.supervisor_task_reports')) {
            report = originalReport;
            return [originalReport];
          }
          if (
            sql.includes('INSERT INTO public.temporary_reporting_submissions')
          ) {
            if (saved.has(String(args[2])))
              throw new Error('Duplicate evidence');
            saved.set(String(args[2]), args);
          }
          return [];
        },
      );
      const context = {
        actor: reviewer,
        scope: reviewScope,
        manager: { query } as unknown as EntityManager,
      };
      await submitHierarchyReport(
        context,
        {
          localDate: date,
          requestKey: first,
        },
        jest.fn(),
      );
      await submitHierarchyReport(
        context,
        {
          localDate: date,
          requestKey: second,
        },
        jest.fn(),
      );
      expect([...saved.values()]).toEqual(
        [firstEvidence, secondEvidence].map(
          ({ taskId, assignmentId, progressUpdateId }) => [
            first,
            taskId,
            assignmentId,
            progressUpdateId,
            reviewer.id,
            originalReport.id,
          ],
        ),
      );
      const marks = query.mock.calls.filter(
        ([sql, args]) =>
          sql.includes('INSERT INTO public.task_hierarchy_events') &&
          args?.[1] === 'task',
      );
      expect(marks.map(([, args]) => [args[2], args[9], args[10]])).toEqual([
        ['temp-a', 'Counted one', 'report'],
        ['temp-b', 'Counted two', 'report'],
      ]);
      const taskLock = query.mock.calls.findIndex(([sql]) =>
        sql.includes('ORDER BY id FOR UPDATE'),
      );
      const receipt = query.mock.calls.findIndex(([sql]) =>
        sql.includes('INSERT INTO public.temporary_reporting_submissions'),
      );
      expect(taskLock).toBeGreaterThan(-1);
      expect(taskLock).toBeLessThan(receipt);
    },
  );
  it('normalizes common and individual remarks into ordered revision targets', () => {
    const items = [
      { itemId: second, revision: 8 },
      { itemId: first.toUpperCase(), revision: 2 },
    ];
    expect(
      rejectionTargets({ items, commonRemark: '  Add evidence  ' }, true),
    ).toEqual([
      { itemId: first, revision: 2, remark: 'Add evidence' },
      { itemId: second, revision: 8, remark: 'Add evidence' },
    ]);
    expect(
      rejectionTargets(
        {
          items: [
            { ...items[0], remark: 'Clarify the result' },
            { ...items[1], remark: 'Attach proof' },
          ],
        },
        true,
      ),
    ).toEqual([
      { itemId: first, revision: 2, remark: 'Attach proof' },
      { itemId: second, revision: 8, remark: 'Clarify the result' },
    ]);
  });

  it('includes an exact delegated item submitted after the original Supervisor report and addresses the original Admin', async () => {
    const date = '2026-12-15';
    const report = { id: 'report', localDate: date, decisions: [] };
    const item = {
      id: 'delegated-item',
      assignmentId: 'temp',
      taskId: 'same-task',
      employeeId: 'collector',
      employeeUserId: 'collector-user',
      employeeName: 'Reporter',
      temporaryEmployeeId: 'worker',
      supervisorUserId: reviewer.id,
      adminUserId: 'original-admin',
      stage: 'SUPERVISOR_REVIEW',
      revision: 1,
      active: true,
      localDate: date,
      events: [],
    };
    const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>(
      async (sql) => {
        if (sql.includes("to_regclass('public.task_hierarchy_items')"))
          return [{ hierarchyAvailable: true }];
        if (
          sql.includes("to_regclass('public.temporary_reporting_submissions')")
        )
          return [{ reporting: true }];
        if (sql.includes('SELECT u.id FROM public.users u'))
          return [{ id: reviewer.id }];
        if (sql.includes('SELECT to_char(clock_timestamp()'))
          return [{ localDate: date }];
        if (sql.includes('SELECT r.id, to_char(r.local_date')) return [report];
        if (sql.includes('AS "forwardedAssignmentIds"')) {
          expect(sql).toContain(
            'i.supervisor_user_id = $3 AND i.local_date = r.local_date',
          );
          expect(sql).toContain('submitted.submitted_at > r.submitted_at');
          return [
            {
              taskId: item.taskId,
              assignmentId: item.assignmentId,
              forwardedAssignmentIds: [],
              itemId: item.id,
              retained: false,
            },
          ];
        }
        if (sql.includes('SELECT i.id, i.task_id AS "taskId"'))
          return [
            item,
            {
              ...item,
              id: 'other-item',
              assignmentId: item.assignmentId,
              adminUserId: 'unrelated-admin',
            },
          ];
        if (sql.includes('UPDATE public.task_hierarchy_items'))
          return [{ revision: 2 }];
        return [];
      },
    );
    await submitHierarchyReport(
      {
        manager: { query } as unknown as EntityManager,
        actor: reviewer,
        scope: reviewScope,
      },
      { localDate: date, requestKey: first },
      jest.fn(),
    );
    const approvals = query.mock.calls.filter(
      ([sql, args]) =>
        sql.includes('INSERT INTO public.task_hierarchy_events') &&
        args?.[6] === 'SUPERVISOR_APPROVED',
    );
    expect(
      approvals.map(([, args]) => [
        args[1],
        args[2],
        args[3],
        args[7],
        args[8],
        args[10],
      ]),
    ).toEqual([
      [
        item.taskId,
        item.assignmentId,
        item.id,
        'ADMIN_REVIEW',
        item.adminUserId,
        report.id,
      ],
    ]);
  });

  it.each([
    { items: [] },
    {
      items: [
        { itemId: first, revision: 1 },
        { itemId: first.toUpperCase(), revision: 2 },
      ],
      commonRemark: 'Duplicate',
    },
    {
      items: [{ itemId: first, revision: 0 }],
      commonRemark: 'Invalid revision',
    },
    {
      items: [{ itemId: first, revision: '2' }],
      commonRemark: 'Invalid revision',
    },
    { items: [{ itemId: first, revision: 1 }], commonRemark: '   ' },
    { items: [{ itemId: first, revision: 1 }], commonRemark: 'x'.repeat(2001) },
    {
      items: [{ itemId: first, revision: 1, remark: 'Individual' }],
      commonRemark: 'Common',
    },
  ])('rejects ambiguous or invalid bulk inputs', (body) => {
    expect(() => rejectionTargets(body, true)).toThrow(BadRequestException);
  });

  it('requires a nonblank individual remark', () => {
    expect(() =>
      rejectionTargets({ itemId: first, revision: 1 }, false),
    ).toThrow(BadRequestException);
    expect(() =>
      rejectionTargets({ itemId: first, revision: 1, remark: '  \t' }, false),
    ).toThrow(BadRequestException);
  });

  it('restricts Supervisors’ report and note operations and blocks Employee rejection', async () => {
    const query = jest.fn();
    const manager = { query } as unknown as EntityManager;
    const scope: WorkScope = {
      companyId: first,
      companyName: 'Company',
      employeeId: null,
    };
    const actor: Actor = {
      id: second,
      role: 'ADMIN',
      display_name: 'Reviewer',
      email: 'review@example.invalid',
      auth_version: 1,
    };
    await expect(
      submitHierarchyReport({ actor, scope, manager }, {}, jest.fn()),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      addHierarchyUpdate({ actor, scope, manager }, {}),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      rejectHierarchyItems(
        { actor: { ...actor, role: 'EMPLOYEE' }, scope, manager },
        {},
        false,
        jest.fn(),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).not.toHaveBeenCalled();
  });

  it('routes a mixed Admin bulk rejection to the Employee or Supervisor for each item', async () => {
    const direct = {
      id: first,
      taskId: 'direct-task',
      assignmentId: 'direct-assignment',
      employeeId: 'direct-employee',
      employeeUserId: 'direct-user',
      supervisorUserId: null,
      supervisorReportId: null,
      stage: 'ADMIN_REVIEW',
      revision: 2,
      active: true,
    };
    const forwarded = {
      ...direct,
      id: second,
      taskId: 'forwarded-task',
      assignmentId: 'forwarded-assignment',
      employeeId: 'forwarded-employee',
      employeeUserId: 'forwarded-user',
      supervisorUserId: 'responsible-supervisor',
      supervisorReportId: 'frozen-report',
    };
    const actor: Actor = {
      id: 'admin-user',
      role: 'ADMIN',
      display_name: 'Reviewer',
      email: 'review@example.invalid',
      auth_version: 1,
    };
    const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>(
      async (sql) => {
        if (sql.includes("to_regclass('public.task_hierarchy_items')"))
          return [{ hierarchyAvailable: true }];
        if (sql.includes('FROM public.users u')) return [{ id: actor.id }];
        if (sql.includes('FROM public.task_hierarchy_items i'))
          return [direct, forwarded];
        if (sql.includes('UPDATE public.task_hierarchy_items'))
          return sql.includes('SELECT revision FROM changed')
            ? [{ revision: 3 }]
            : [[{ revision: 3 }], 1];
        return [];
      },
    );
    const manager = { query } as unknown as EntityManager;
    const scope: WorkScope = {
      companyId: first,
      companyName: 'Company',
      employeeId: null,
    };
    const rollup = jest.fn();
    await rejectHierarchyItems(
      { actor, scope, manager },
      {
        requestKey: first,
        commonRemark: 'Verify the evidence',
        items: [direct, forwarded].map(({ id, revision }) => ({
          itemId: id,
          revision,
        })),
      },
      true,
      rollup,
    );
    const assignmentLocks = query.mock.calls.filter(([sql]) =>
      sql.includes('FROM public.task_assignments WHERE'),
    );
    expect(assignmentLocks.map(([, values]) => values)).toEqual([
      [first, [direct.assignmentId]],
    ]);
    const events = query.mock.calls
      .filter(([sql]) =>
        sql.includes('INSERT INTO public.task_hierarchy_events'),
      )
      .map(([, values]) => values?.slice(6, 12));
    expect(events).toEqual([
      [
        'ADMIN_REJECTED',
        'EMPLOYEE_REWORK',
        direct.employeeUserId,
        'Verify the evidence',
        null,
        3,
      ],
      [
        'ADMIN_REJECTED',
        'SUPERVISOR_REWORK',
        forwarded.supervisorUserId,
        'Verify the evidence',
        forwarded.supervisorReportId,
        3,
      ],
      [
        'RETURNED_TO_SUPERVISOR',
        'SUPERVISOR_REWORK',
        forwarded.supervisorUserId,
        null,
        forwarded.supervisorReportId,
        3,
      ],
    ]);
    expect(rollup).toHaveBeenCalledTimes(1);
    expect(rollup).toHaveBeenCalledWith(direct.taskId);
  });

  it('denies a frozen report replay when the authorized decision IDs change', async () => {
    const localDate = '2026-12-11';
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ localDate }))
      .digest('hex');
    const actor: Actor = {
      id: second,
      role: 'SUPERVISOR',
      display_name: 'Supervisor',
      email: 'supervisor@example.invalid',
      auth_version: 1,
    };
    const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>(
      async (sql) => {
        if (sql.includes("to_regclass('public.task_hierarchy_items')"))
          return [{ hierarchyAvailable: true }];
        if (sql.includes('FROM public.users u')) return [{ id: actor.id }];
        if (sql.includes('FROM public.task_hierarchy_requests'))
          return [
            {
              operation: 'supervisor-report',
              fingerprint,
              response: {
                items: [],
                report: { localDate, decisions: [{ id: 'lost-scope' }] },
              },
            },
          ];
        if (sql.includes('FROM public.supervisor_task_reports r'))
          return [{ localDate, decisions: [{ id: 'new-scope' }] }];
        return [];
      },
    );
    const manager = { query } as unknown as EntityManager;
    const scope: WorkScope = {
      companyId: first,
      companyName: 'Company',
      employeeId: 'supervisor-employee',
      supervisorDepartmentIds: ['authorized-department'],
    };

    await expect(
      submitHierarchyReport(
        { actor, scope, manager },
        {
          localDate,
          requestKey: first,
        },
        jest.fn(),
      ),
    ).rejects.toThrow('Supervisor report not found');
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO'))).toBe(
      false,
    );
  });
});
