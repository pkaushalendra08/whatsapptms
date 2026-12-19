import { BadRequestException, ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { unfrozenAssignment } from './task-reschedule-visibility';
import {
  employeeReworkEvent,
  employeeTaskDepartmentAccess,
  forwardingHistoryFrom,
} from './task-visibility';

type DailyUpdateScope = { companyId: string; employeeId: string };
type EmployeeUpdateTarget = {
  taskId: string;
  assignmentId: string;
  actorId: string;
};

type DailyReceipt = {
  localDate: string;
  submittedAt: Date | string;
  eligibleTaskCount: number;
  updatedTaskCount: number;
  eligibleTaskIds: string[];
};

type LatestUpdate = {
  taskId: string;
  updateId: string;
  note: string | null;
  status: 'PROGRESS' | 'COMPLETED';
  recordedAt: string;
  hasPhoto: boolean;
  photoWebViewLink: string | null;
};

type DailyUpdateRow = {
  localDate: string;
  currentDate: string;
  observedAt: string;
  nextRolloverAt: Date;
  eligibleTaskIds: string[];
  updatedTaskCount: number;
  reworkTaskIds?: string[];
  lateForwardedTaskIds?: string[];
  reportingWork?: {
    assignmentId: string;
    taskId: string;
    updateId: string | null;
  }[];
  latestReportingUpdates?: (LatestUpdate & { assignmentId: string })[];
  receipt: DailyReceipt | null;
  latestUpdates: LatestUpdate[];
};

export function parseDailyUpdateDate(value: unknown): string | null {
  if (value === undefined) return null;
  if (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !value.startsWith('0000')
  ) {
    const date = new Date(`${value}T00:00:00Z`);
    if (
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === value
    )
      return value;
  }
  throw new BadRequestException('Enter a valid date in YYYY-MM-DD format.');
}

// A single statement supplies the business date, timestamp and assignment snapshot.
const dailyBounds = `observed AS (
    SELECT statement_timestamp() AS observed_at,
      (statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date AS kolkata_date
  ), selected_day AS (
    SELECT observed.*, COALESCE($2::date, kolkata_date) AS local_date FROM observed
  ), bounds AS (
    SELECT selected_day.*,
      local_date::timestamp AT TIME ZONE 'Asia/Kolkata' AS day_start,
      (local_date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata' AS day_end,
      (kolkata_date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata' AS next_rollover
    FROM selected_day
  )`;

// Today uses current assignments and department access. Past dates retain their assignment history.
const eligibleAssignment = `a.started_at < b.day_end AND a.started_at <= b.observed_at
    AND (a.completed_at IS NULL OR a.completed_at >= b.day_start)
    AND (a.unassigned_at IS NULL OR
      (b.local_date < b.kolkata_date AND a.unassigned_at >= b.day_end))
    AND (b.local_date < b.kolkata_date OR ${employeeTaskDepartmentAccess('t', 'a.employee_id')})`;

function freezeFilter(
  available: boolean,
  at = "LEAST(b.observed_at, b.day_end - interval '1 microsecond')",
) {
  return available ? `AND ${unfrozenAssignment('a', at)}` : '';
}

const ownedQuickUpdate = `p.source = 'WEB' AND p.recorded_by_user_id = $4
    AND p.kind IN ('PROGRESS', 'COMPLETED')`;

// Callers supply service-owned SQL expressions and the employee assignment as a.
export function hasUnresolvedSupervisorRework(
  actorId: string,
  receiptAt: string,
  observedAt: string,
) {
  return `EXISTS (
    SELECT 1 FROM public.task_hierarchy_items rejected
    JOIN public.task_hierarchy_events decision
      ON decision.company_id = rejected.company_id AND decision.item_id = rejected.id
    WHERE rejected.company_id = a.company_id AND rejected.assignment_id = a.id
      AND rejected.employee_user_id = ${actorId} AND rejected.stage = 'EMPLOYEE_REWORK'
      AND decision.event_type = 'SUPERVISOR_REJECTED' AND decision.actor_role = 'SUPERVISOR'
      AND decision.stage = 'EMPLOYEE_REWORK' AND decision.recipient_user_id = rejected.employee_user_id
      AND decision.occurred_at > ${receiptAt} AND decision.occurred_at <= ${observedAt}
      AND NOT EXISTS (
        SELECT 1 FROM public.task_hierarchy_items replacement
        JOIN public.task_progress_updates progress ON progress.company_id = replacement.company_id
          AND progress.assignment_id = replacement.assignment_id AND progress.id = replacement.progress_update_id
        WHERE replacement.company_id = rejected.company_id AND replacement.assignment_id = rejected.assignment_id
          AND replacement.employee_user_id = rejected.employee_user_id
          AND progress.recorded_at > decision.occurred_at
      )
  )`;
}

// An active recipient may publish the exact late-forwarded assignment once.
export function hasUnpublishedLateForward(
  receiptAt: string,
  observedAt: string,
) {
  return `(a.assigned_at > ${receiptAt} AND a.assigned_at <= ${observedAt}
    AND EXISTS (
      SELECT 1 ${forwardingHistoryFrom('a.company_id', 'a.task_id')}
      AND recipient.id = a.id AND supervisor.role = 'SUPERVISOR'
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.task_hierarchy_items published
      WHERE published.company_id = a.company_id AND published.assignment_id = a.id
    ))`;
}

const dailyReceipt = `receipt AS (
    SELECT r.* FROM public.employee_daily_task_submissions r CROSS JOIN bounds b
    WHERE r.company_id = $1 AND r.employee_id = $3 AND r.local_date = b.local_date
  )`;

const sameDaySupplementalUpdates = (
  reschedules: boolean,
) => `supplemental_candidates AS (
    SELECT a.id AS assignment_id, a.task_id,
      ${hasUnresolvedSupervisorRework('$4', 'r.submitted_at', 'b.observed_at')} AS needs_rework,
      ${hasUnpublishedLateForward('r.submitted_at', 'b.observed_at')} AS late_forward
    FROM public.task_assignments a
    JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
    CROSS JOIN bounds b CROSS JOIN receipt r
    WHERE a.company_id = r.company_id AND a.employee_id = r.employee_id AND b.local_date = b.kolkata_date
      AND ${eligibleAssignment} ${freezeFilter(reschedules)}
  ), supplemental AS (
    SELECT * FROM supplemental_candidates WHERE needs_rework OR late_forward
  )`;

// A rejection of this employee's branch invalidates only earlier evidence.
function freshEmployeeProgress(
  before: string,
  assignmentOnly = 'false',
  separateReporting = false,
) {
  return `NOT EXISTS (
      SELECT 1 FROM public.task_hierarchy_items rejected
      JOIN public.task_hierarchy_events decision
        ON decision.company_id = rejected.company_id AND decision.item_id = rejected.id
      WHERE rejected.company_id = a.company_id AND rejected.task_id = a.task_id
        AND rejected.employee_user_id = p.recorded_by_user_id
        AND (NOT (${assignmentOnly}) OR rejected.assignment_id = a.id)
        ${
          separateReporting
            ? `AND NOT EXISTS (
          SELECT 1 FROM public.temporary_reporting_responsibilities delegated
          WHERE delegated.company_id = rejected.company_id AND delegated.assignment_id = rejected.assignment_id
        )`
            : ''
        }
        AND ${employeeReworkEvent('decision')}
        AND decision.occurred_at >= p.recorded_at AND decision.occurred_at < ${before}
    )`;
}

const reportingJoin = `FROM public.temporary_reporting_responsibilities responsibility
    JOIN public.task_assignments a ON a.company_id = responsibility.company_id
      AND a.task_id = responsibility.task_id AND a.id = responsibility.assignment_id
    JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id`;

const reportingDepartment = `EXISTS (SELECT 1 FROM public.temporary_employees te
    WHERE te.company_id = a.company_id AND te.id = a.temporary_employee_id AND te.department_id = t.department_id)`;

const reportingInScope = `a.assignment_type = 'TEMPORARY' AND a.unassigned_at IS NULL
    AND t.deleted_at IS NULL AND ${reportingDepartment}
    AND ${employeeTaskDepartmentAccess('t', 'responsibility.collector_employee_id')}`;

function noReportSubmitted(before: string) {
  return `NOT EXISTS (SELECT 1 FROM public.temporary_reporting_submissions submitted
    WHERE submitted.company_id = a.company_id AND submitted.assignment_id = a.id
      AND submitted.submitted_at <= ${before})`;
}

function reportingSupplemental(actor: string, receipt: string, before: string) {
  return `((responsibility.changed_at > ${receipt} AND responsibility.changed_at <= ${before}
      AND ${noReportSubmitted(before)})
    OR ${hasUnresolvedSupervisorRework(actor, receipt, before)})`;
}

// Reassignment notices are persisted with the collector change. For an earlier day
// use the last revision that day; an A-to-B change contains both removal and addition.
const reportingDayTenure = `CROSS JOIN bounds b
    JOIN LATERAL (
      SELECT responsibility.collector_employee_id AS employee_id, responsibility.changed_at AS since
      WHERE responsibility.changed_at < b.day_end
      UNION ALL
      SELECT member.employee_id, previous.created_at
      FROM (
        SELECT notice.recipient_user_id, notice.kind, notice.created_at
        FROM public.task_reporting_notifications notice
        WHERE notice.company_id = a.company_id AND notice.assignment_id = a.id
          AND notice.created_at < b.day_end AND responsibility.changed_at >= b.day_end
        ORDER BY notice.revision DESC, (notice.kind = 'ADDED') DESC LIMIT 1
      ) previous
      JOIN public.company_memberships member ON member.company_id = a.company_id
        AND member.user_id = previous.recipient_user_id
      WHERE previous.kind = 'ADDED'
    ) tenure ON true`;

const reportingEligibleDay = `tenure.since <= b.observed_at AND a.assignment_type = 'TEMPORARY'
    AND (t.deleted_at IS NULL OR (b.local_date < b.kolkata_date AND t.deleted_at >= b.day_end))
    AND (a.unassigned_at IS NULL OR (b.local_date < b.kolkata_date AND a.unassigned_at >= b.day_end))
    AND (b.local_date < b.kolkata_date OR (${reportingDepartment} AND ${employeeTaskDepartmentAccess('t', 'tenure.employee_id')}))
    AND (a.completed_at IS NULL OR a.completed_at >= b.day_start OR ${noReportSubmitted('b.day_end')})`;

// Keep each temporary assignment distinct even when its collector also owns the task.
const reportingDay = (reschedules: boolean) => `reporting_work AS (
    SELECT a.id AS assignment_id, a.task_id,
      CASE WHEN p.recorded_at >= b.day_start AND ${freshEmployeeProgress('b.day_end', 'true')}
        THEN p.id END AS update_id,
      CASE WHEN p.id IS NOT NULL AND responsibility.collector_employee_id = $3 AND ${reportingInScope} THEN jsonb_build_object(
        'taskId', a.task_id, 'assignmentId', a.id, 'updateId', p.id, 'status', p.kind,
        'note', p.note, 'recordedAt', p.recorded_at,
        'hasPhoto', p.has_photo,
        'photoWebViewLink', p.photo_drive_web_view_link) END AS latest,
      (r.submitted_at IS NULL OR (b.local_date = b.kolkata_date AND
        ${reportingSupplemental('$4', 'r.submitted_at', 'b.observed_at')})) AS eligible
    ${reportingJoin}
    ${reportingDayTenure} LEFT JOIN receipt r ON true
    LEFT JOIN LATERAL (
      SELECT p.id, p.kind, p.note, p.recorded_at, p.recorded_by_user_id, p.photo_drive_web_view_link,
        (p.photo_drive_file_id IS NOT NULL OR p.photo_bytes IS NOT NULL) AS has_photo
      FROM public.task_progress_updates p
      WHERE p.company_id = a.company_id AND p.assignment_id = a.id AND ${ownedQuickUpdate}
        AND p.recorded_at >= tenure.since AND p.recorded_at <= b.observed_at
        AND p.recorded_at < b.day_end AND (b.local_date = b.kolkata_date OR p.recorded_at >= b.day_start)
      ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1
    ) p ON true
    WHERE a.company_id = $1 AND tenure.employee_id = $3 AND ${reportingEligibleDay} ${freezeFilter(reschedules)}
  )`;

const readDailyUpdate = (
  hierarchyAvailable: boolean,
  reportingAvailable: boolean,
  reschedules: boolean,
) => `WITH ${dailyBounds}, ${dailyReceipt}, ${reportingAvailable ? `${reportingDay(reschedules)},` : ''} ${hierarchyAvailable ? `${sameDaySupplementalUpdates(reschedules)}, ` : ''}eligible AS (
    SELECT DISTINCT a.task_id FROM public.task_assignments a
    JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
    CROSS JOIN bounds b
    WHERE a.company_id = $1 AND a.employee_id = $3 AND ${eligibleAssignment} ${freezeFilter(reschedules)}
      AND NOT EXISTS (SELECT 1 FROM receipt)
    ${hierarchyAvailable ? 'UNION SELECT task_id FROM supplemental' : ''}
  ), latest AS (
    SELECT DISTINCT ON (a.task_id) a.task_id AS "taskId", p.id AS "updateId",
      p.note, p.kind::text AS status, p.recorded_at AS "recordedAt",
      (p.photo_drive_file_id IS NOT NULL OR p.photo_bytes IS NOT NULL) AS "hasPhoto",
      p.photo_drive_web_view_link AS "photoWebViewLink"
    FROM public.task_assignments a
    JOIN public.task_progress_updates p ON p.company_id = a.company_id AND p.assignment_id = a.id
    JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
    CROSS JOIN bounds b
    WHERE a.company_id = $1 AND a.employee_id = $3 AND ${ownedQuickUpdate}
      AND (b.local_date = b.kolkata_date OR (p.recorded_at >= b.day_start AND p.recorded_at < b.day_end))
      AND EXISTS (
        SELECT 1 FROM public.task_assignments current_assignment
        WHERE current_assignment.company_id = a.company_id AND current_assignment.task_id = a.task_id
          AND current_assignment.employee_id = a.employee_id AND current_assignment.unassigned_at IS NULL
      )
      AND ${employeeTaskDepartmentAccess('t', 'a.employee_id')}
    ORDER BY a.task_id, p.recorded_at DESC, p.id DESC
  )
  SELECT to_char(b.local_date, 'YYYY-MM-DD') AS "localDate",
    to_char(b.kolkata_date, 'YYYY-MM-DD') AS "currentDate",
    b.observed_at::text AS "observedAt", b.next_rollover AS "nextRolloverAt",
    ARRAY(SELECT task_id FROM eligible ORDER BY task_id) AS "eligibleTaskIds",
    ${
      reportingAvailable
        ? `COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'assignmentId', assignment_id, 'taskId', task_id, 'updateId', update_id) ORDER BY assignment_id)
      FROM reporting_work WHERE eligible), '[]'::jsonb) AS "reportingWork",
    COALESCE((SELECT jsonb_agg(latest ORDER BY assignment_id) FROM reporting_work WHERE latest IS NOT NULL),
      '[]'::jsonb) AS "latestReportingUpdates",`
        : ''
    }
    ${
      hierarchyAvailable
        ? `ARRAY(SELECT task_id FROM supplemental WHERE needs_rework ORDER BY task_id) AS "reworkTaskIds",
    ARRAY(SELECT task_id FROM supplemental WHERE late_forward ORDER BY task_id) AS "lateForwardedTaskIds",`
        : ''
    }
    (SELECT count(*)::int FROM eligible e WHERE EXISTS (
      SELECT 1 FROM public.task_assignments a
      JOIN public.task_progress_updates p ON p.company_id = a.company_id AND p.assignment_id = a.id
      WHERE a.company_id = $1 AND a.employee_id = $3 AND a.task_id = e.task_id ${freezeFilter(reschedules)}
        AND ${ownedQuickUpdate} AND p.recorded_at >= b.day_start AND p.recorded_at < b.day_end
        ${
          hierarchyAvailable
            ? `AND (b.local_date < b.kolkata_date OR (a.unassigned_at IS NULL AND p.recorded_at <= b.observed_at))
          AND (NOT EXISTS (SELECT 1 FROM receipt) OR EXISTS (
            SELECT 1 FROM supplemental WHERE assignment_id = a.id AND p.recorded_at >= a.assigned_at
          ))
          AND ${freshEmployeeProgress('b.day_end', 'EXISTS (SELECT 1 FROM receipt)', reportingAvailable)}`
            : ''
        }
    )) AS "updatedTaskCount",
    (SELECT jsonb_build_object(
      'localDate', to_char(r.local_date, 'YYYY-MM-DD'), 'submittedAt', r.submitted_at,
      'eligibleTaskCount', r.eligible_task_count, 'updatedTaskCount', r.updated_task_count,
      'eligibleTaskIds', r.eligible_task_ids
    ) FROM receipt r) AS receipt,
    COALESCE((SELECT jsonb_agg(latest ORDER BY "taskId") FROM latest), '[]'::jsonb) AS "latestUpdates"
  FROM bounds b`;

export async function lockHierarchyCompany(
  manager: EntityManager,
  companyId: string,
) {
  await manager.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('task-hierarchy:' || $1::text, 0))`,
    [companyId],
  );
}

export async function lockEmployeeDay(
  manager: EntityManager,
  scope: DailyUpdateScope,
) {
  // Scope the lock across midnight as well. The current date is resolved after it is acquired.
  await manager.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('employee-daily-update:' || $1::text || ':' || $2::text, 0))`,
    [scope.companyId, scope.employeeId],
  );
}

export async function checkOpenEmployeeDay(
  manager: EntityManager,
  scope: DailyUpdateScope,
  completedAt?: string | null,
  target?: EmployeeUpdateTarget,
  reportingTarget = false,
) {
  await lockEmployeeDay(manager, scope);
  const [day]: {
    recordedAt: string;
    submitted: boolean;
    outsideCompletionDay: boolean;
    supplementalAllowed?: boolean;
  }[] = await manager.query(
    `WITH work_time AS (SELECT clock_timestamp() AS recorded_at), receipt AS (
       SELECT submitted_at FROM public.employee_daily_task_submissions CROSS JOIN work_time
       WHERE company_id = $1 AND employee_id = $2
         AND local_date = (recorded_at AT TIME ZONE 'Asia/Kolkata')::date
     )
     SELECT recorded_at::text AS "recordedAt", EXISTS (SELECT 1 FROM receipt) AS submitted,
     ($3::timestamptz IS NOT NULL AND
       ($3::timestamptz AT TIME ZONE 'Asia/Kolkata')::date <> (recorded_at AT TIME ZONE 'Asia/Kolkata')::date
       ${
         target && reportingTarget
           ? `AND EXISTS (SELECT 1 FROM public.temporary_reporting_submissions submitted
         WHERE submitted.company_id = $1 AND submitted.task_id = $4 AND submitted.assignment_id = $5)`
           : ''
       }
     ) AS "outsideCompletionDay"${
       target
         ? reportingTarget
           ? `, EXISTS (
       SELECT 1 ${reportingJoin} CROSS JOIN receipt r
       WHERE a.company_id = $1 AND responsibility.collector_employee_id = $2 AND a.task_id = $4 AND a.id = $5
         AND ${reportingInScope} AND ${reportingSupplemental('$6', 'r.submitted_at', 'work_time.recorded_at')}
     ) AS "supplementalAllowed"`
           : `, EXISTS (
       SELECT 1 FROM public.task_assignments a
       JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
       CROSS JOIN receipt r
       WHERE a.company_id = $1 AND a.employee_id = $2 AND a.task_id = $4 AND a.id = $5
         AND a.unassigned_at IS NULL AND a.started_at <= work_time.recorded_at
         AND ${employeeTaskDepartmentAccess('t', 'a.employee_id')}
         AND (${hasUnresolvedSupervisorRework('$6', 'r.submitted_at', 'work_time.recorded_at')}
           OR ${hasUnpublishedLateForward('r.submitted_at', 'work_time.recorded_at')})
     ) AS "supplementalAllowed"`
         : ''
     }
     FROM work_time`,
    [
      scope.companyId,
      scope.employeeId,
      completedAt ?? null,
      ...(target ? [target.taskId, target.assignmentId, target.actorId] : []),
    ],
  );
  if (day.submitted && !day.supplementalAllowed)
    throw new ConflictException(
      'Today’s task updates have already been submitted.',
    );
  if (day.outsideCompletionDay)
    throw new ConflictException('This assignment is already completed.');
  return day.recordedAt;
}

async function readDay(
  manager: EntityManager,
  scope: DailyUpdateScope,
  actorId: string,
  date: string | null,
  hierarchyAvailable: boolean,
  reportingAvailable: boolean,
  reschedules: boolean,
) {
  const [row]: DailyUpdateRow[] = await manager.query(
    readDailyUpdate(
      hierarchyAvailable,
      hierarchyAvailable && reportingAvailable,
      reschedules,
    ),
    [scope.companyId, date, scope.employeeId, actorId],
  );
  if (row.localDate > row.currentDate)
    throw new BadRequestException('Choose today or a past date.');
  return row;
}

function summaryOf(row: DailyUpdateRow) {
  const { receipt } = row;
  const hasSupplemental = Boolean(
    row.reworkTaskIds?.length ||
    row.lateForwardedTaskIds?.length ||
    (receipt && row.reportingWork?.length),
  );
  const eligibleTaskCount =
    receipt && !hasSupplemental
      ? receipt.eligibleTaskCount
      : row.eligibleTaskIds.length + (row.reportingWork?.length ?? 0);
  const updatedTaskCount =
    receipt && !hasSupplemental
      ? receipt.updatedTaskCount
      : row.updatedTaskCount +
        (row.reportingWork?.filter(({ updateId }) => updateId !== null)
          .length ?? 0);
  const pendingTaskCount = eligibleTaskCount - updatedTaskCount;
  return {
    localDate: row.localDate,
    nextRolloverAt: row.nextRolloverAt.toISOString(),
    status: receipt ? ('SUBMITTED' as const) : ('NOT_SUBMITTED' as const),
    eligibleTaskCount,
    updatedTaskCount,
    pendingTaskCount,
    canSubmit:
      (!receipt || hasSupplemental) &&
      row.localDate === row.currentDate &&
      eligibleTaskCount > 0 &&
      pendingTaskCount === 0,
    receipt: receipt
      ? { ...receipt, submittedAt: new Date(receipt.submittedAt).toISOString() }
      : null,
    latestUpdates: row.latestUpdates,
    ...(row.latestReportingUpdates?.length
      ? { latestReportingUpdates: row.latestReportingUpdates }
      : {}),
    ...(receipt && row.reportingWork?.length
      ? {
          editableReportingAssignmentIds: row.reportingWork.map(
            ({ assignmentId }) => assignmentId,
          ),
        }
      : {}),
    ...(row.reworkTaskIds?.length ? { reworkTaskIds: row.reworkTaskIds } : {}),
    ...(row.lateForwardedTaskIds?.length
      ? { lateForwardedTaskIds: row.lateForwardedTaskIds }
      : {}),
  };
}

export async function employeeDailySummary(
  manager: EntityManager,
  scope: DailyUpdateScope,
  actorId: string,
  date: string | null,
  hierarchyAvailable = false,
  reportingAvailable = false,
  reschedules = false,
) {
  return summaryOf(
    await readDay(
      manager,
      scope,
      actorId,
      date,
      hierarchyAvailable,
      reportingAvailable,
      reschedules,
    ),
  );
}

async function lockEmployeeTasks(
  manager: EntityManager,
  scope: DailyUpdateScope,
  actorId: string,
  date: string | null,
  reportingAvailable: boolean,
  reschedules: boolean,
) {
  const rows: { id: string }[] = await manager.query(
    `WITH ${dailyBounds}, ${dailyReceipt}, ${sameDaySupplementalUpdates(reschedules)}
     SELECT t.id FROM public.tasks t CROSS JOIN bounds b
     WHERE t.company_id = $1 AND b.local_date = b.kolkata_date
       AND ((NOT EXISTS (SELECT 1 FROM receipt) OR EXISTS (SELECT 1 FROM supplemental WHERE task_id = t.id))
       AND EXISTS (
         SELECT 1 FROM public.task_assignments a
         WHERE a.company_id = t.company_id AND a.task_id = t.id AND a.employee_id = $3
           AND a.unassigned_at IS NULL AND (a.completed_at IS NULL OR a.completed_at >= b.day_start)
           ${freezeFilter(reschedules)}
       )${
         reportingAvailable
           ? ` OR EXISTS (
         SELECT 1 FROM public.temporary_reporting_responsibilities responsibility
         JOIN public.task_assignments a ON a.company_id = responsibility.company_id AND a.id = responsibility.assignment_id
         WHERE responsibility.company_id = t.company_id AND responsibility.task_id = t.id
           AND responsibility.collector_employee_id = $3 AND ${reportingInScope} ${freezeFilter(reschedules)}
       )`
           : ''
       })
     ORDER BY t.id FOR UPDATE OF t`,
    [scope.companyId, date, scope.employeeId, actorId],
  );
  return new Set(rows.map(({ id }) => id));
}

async function publishEmployeeHierarchyUpdates(
  manager: EntityManager,
  scope: DailyUpdateScope,
  actorId: string,
  row: DailyUpdateRow,
  reportingAvailable: boolean,
  reschedules: boolean,
) {
  const reporting = row.reportingWork ?? [];
  const published: { taskId: string; assignmentId?: string }[] =
    await manager.query(
      `WITH day AS (
       SELECT $2::date AS local_date,
         $2::date::timestamp AT TIME ZONE 'Asia/Kolkata' AS day_start,
         $4::timestamptz AS submitted_at
     ), created AS (
       INSERT INTO public.task_hierarchy_items (
         company_id, task_id, assignment_id, employee_user_id, local_date,
         progress_update_id, supervisor_user_id, admin_user_id, stage
       )
       SELECT a.company_id, a.task_id, a.id, member.user_id, b.local_date,
         evidence.id, CASE WHEN assigner.role = 'SUPERVISOR' THEN assigner.user_id END,
         CASE WHEN assigner.role = 'ADMIN' THEN assigner.user_id ELSE provenance.admin_user_id END,
         CASE WHEN assigner.role = 'ADMIN' THEN 'ADMIN_REVIEW' ELSE 'SUPERVISOR_REVIEW' END
       FROM public.task_assignments a
       JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
       JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id AND e.is_active
       JOIN public.company_memberships member ON member.company_id = a.company_id AND member.employee_id = a.employee_id
         AND member.user_id = $6 AND member.role = 'EMPLOYEE' AND member.is_active
       JOIN public.users u ON u.id = member.user_id AND u.role = member.role AND u.is_active
       JOIN public.company_memberships assigner ON assigner.company_id = a.company_id
         AND assigner.user_id = a.assigned_by_user_id AND assigner.role IN ('ADMIN', 'SUPERVISOR')
       CROSS JOIN day b
       JOIN LATERAL (
         SELECT p.id FROM public.task_progress_updates p
         WHERE p.company_id = a.company_id AND p.assignment_id = a.id
           AND p.source = 'WEB' AND p.recorded_by_user_id = member.user_id
           AND p.kind IN ('PROGRESS', 'COMPLETED')
           AND p.recorded_at >= b.day_start AND p.recorded_at <= b.submitted_at
           ${row.receipt ? 'AND p.recorded_at >= a.assigned_at' : ''}
           AND ${freshEmployeeProgress('b.submitted_at', row.receipt ? 'true' : undefined, reportingAvailable)}
         ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1
       ) evidence ON true
       LEFT JOIN LATERAL (
         SELECT source.assigned_by_user_id AS admin_user_id
         ${forwardingHistoryFrom('a.company_id', 'a.task_id')}
           AND recipient.id = a.id
         ORDER BY h.occurred_at DESC, h.id DESC LIMIT 1
       ) provenance ON assigner.role = 'SUPERVISOR'
       WHERE a.company_id = $1 AND a.task_id = ANY($3::uuid[]) AND a.employee_id = $5
         AND a.started_at <= b.submitted_at AND a.unassigned_at IS NULL ${freezeFilter(reschedules, 'b.submitted_at')}
         AND (a.completed_at IS NULL OR a.completed_at >= b.day_start)
         AND ${employeeTaskDepartmentAccess('t', 'a.employee_id')}
       ${
         reportingAvailable
           ? `UNION ALL
       SELECT a.company_id, a.task_id, a.id, $6::uuid, b.local_date, p.id,
         responsibility.supervisor_user_id, responsibility.admin_user_id, 'SUPERVISOR_REVIEW'
       ${reportingJoin}
       JOIN unnest($7::uuid[], $8::uuid[]) selected(assignment_id, update_id) ON selected.assignment_id = a.id
       JOIN public.task_progress_updates p ON p.company_id = a.company_id AND p.assignment_id = a.id
         AND p.id = selected.update_id AND p.recorded_by_user_id = $6 AND p.source = 'WEB'
         AND p.kind IN ('PROGRESS', 'COMPLETED') AND p.recorded_at >= responsibility.changed_at
       CROSS JOIN day b
       WHERE a.company_id = $1 AND responsibility.collector_employee_id = $5 AND ${reportingInScope}
         ${freezeFilter(reschedules, 'b.submitted_at')}
         AND p.recorded_at >= b.day_start AND p.recorded_at <= b.submitted_at
         AND ${freshEmployeeProgress('b.submitted_at', 'true')}`
           : ''
       }
       ON CONFLICT (company_id, progress_update_id) DO NOTHING
       RETURNING *
     ${
       reportingAvailable
         ? `), recorded AS (
       INSERT INTO public.temporary_reporting_submissions (
         company_id, task_id, assignment_id, progress_update_id, submitted_by_user_id, hierarchy_item_id, submitted_at
       )
       SELECT company_id, task_id, assignment_id, progress_update_id, employee_user_id, id, $4::timestamptz
       FROM created WHERE assignment_id = ANY($7::uuid[])
       RETURNING assignment_id`
         : ''
     }
     ), superseded AS (
       UPDATE public.task_hierarchy_items previous
       SET stage = 'SUPERSEDED', revision = previous.revision + 1, updated_at = clock_timestamp()
       FROM created
       WHERE previous.company_id = created.company_id AND previous.assignment_id = created.assignment_id
         AND previous.employee_user_id = created.employee_user_id AND previous.local_date < created.local_date
         AND (previous.stage IN ('WAITING', 'SUPERVISOR_REVIEW') OR (
           previous.stage = 'ADMIN_REVIEW' AND previous.supervisor_user_id IS NULL
           AND previous.supervisor_report_id IS NULL
         ))
       RETURNING previous.*
     ), review_events AS (
       SELECT company_id, task_id, assignment_id, id, employee_user_id, stage, revision, local_date,
         'EMPLOYEE_UPDATE_RECEIVED' AS event_type,
         COALESCE(supervisor_user_id, admin_user_id) AS recipient_user_id FROM created
       UNION ALL
       SELECT company_id, task_id, assignment_id, id, employee_user_id, stage, revision, local_date,
         'REVIEW_SUPERSEDED', COALESCE(supervisor_user_id, admin_user_id) FROM superseded
     ), inserted_events AS (
       INSERT INTO public.task_hierarchy_events (
         company_id, task_id, assignment_id, item_id, actor_user_id, actor_role, event_type,
         stage, recipient_user_id, item_revision, local_date
       )
       SELECT company_id, task_id, assignment_id, id, employee_user_id, 'EMPLOYEE',
         event_type, stage, recipient_user_id, revision, local_date FROM review_events
       RETURNING task_id, assignment_id, event_type
     )
     SELECT task_id AS "taskId", assignment_id AS "assignmentId" FROM inserted_events WHERE event_type = 'EMPLOYEE_UPDATE_RECEIVED'`,
      [
        scope.companyId,
        row.localDate,
        row.eligibleTaskIds,
        row.observedAt,
        scope.employeeId,
        actorId,
        ...(reportingAvailable
          ? [
              reporting.map(({ assignmentId }) => assignmentId),
              reporting.map(({ updateId }) => updateId),
            ]
          : []),
      ],
    );
  if (reporting.length) {
    const submitted = new Set(
      published.map(({ assignmentId }) => assignmentId),
    );
    if (reporting.some(({ assignmentId }) => !submitted.has(assignmentId)))
      throw new ConflictException(
        'Your reports changed. Review today’s updates and submit again.',
      );
  }
  return published;
}

export async function submitEmployeeDay(
  manager: EntityManager,
  scope: DailyUpdateScope,
  actorId: string,
  date: string | null,
  hierarchyAvailable = false,
  reportingAvailable = false,
  reschedules = false,
  rollup?: (taskId: string) => Promise<void>,
) {
  let lockedTasks: Set<string> | undefined;
  if (hierarchyAvailable) {
    await lockHierarchyCompany(manager, scope.companyId);
    lockedTasks = await lockEmployeeTasks(
      manager,
      scope,
      actorId,
      date,
      reportingAvailable,
      reschedules,
    );
  }
  await lockEmployeeDay(manager, scope);
  const row = await readDay(
    manager,
    scope,
    actorId,
    date,
    hierarchyAvailable,
    reportingAvailable,
    reschedules,
  );
  const eligibleTaskIds = [
    ...row.eligibleTaskIds,
    ...(row.reportingWork ?? []).map(({ taskId }) => taskId),
  ];
  const summary = summaryOf(row);
  if (
    summary.receipt &&
    !row.reworkTaskIds?.length &&
    !row.lateForwardedTaskIds?.length &&
    !row.reportingWork?.length
  )
    return summary;
  if (row.localDate !== row.currentDate)
    throw new ConflictException({
      message: 'The daily cycle has changed. Review today’s task updates.',
      ...(await employeeDailySummary(
        manager,
        scope,
        actorId,
        null,
        hierarchyAvailable,
        reportingAvailable,
        reschedules,
      )),
    });
  if (!summary.canSubmit)
    throw new ConflictException({
      message: summary.eligibleTaskCount
        ? 'Update every eligible task before submitting.'
        : 'You have no eligible tasks to submit today.',
      ...summary,
    });
  if (lockedTasks && eligibleTaskIds.some((taskId) => !lockedTasks.has(taskId)))
    throw new ConflictException({
      message:
        'Your eligible tasks changed. Review today’s updates and submit again.',
      ...summary,
    });

  if (rollup) {
    // Release the submitted assignment's history together. Only its last update
    // determines the shared status and the evidence sent for review.
    const reporting = row.reportingWork ?? [];
    const changed: { taskId: string }[] = await manager.query(
      `WITH selected AS (
         SELECT DISTINCT ON (a.id) a.id AS assignment_id, p.id, p.kind, p.recorded_at,
           CASE WHEN a.employee_id = $5 THEN a.assigned_at ELSE responsibility.changed_at END AS since
         FROM public.task_assignments a
         LEFT JOIN public.temporary_reporting_responsibilities responsibility
           ON responsibility.company_id = a.company_id AND responsibility.assignment_id = a.id
         JOIN public.task_progress_updates p ON p.company_id = a.company_id AND p.assignment_id = a.id
         WHERE a.company_id = $1 AND a.unassigned_at IS NULL AND p.recorded_by_user_id = $2
           AND p.source = 'WEB' AND p.kind IN ('PROGRESS','COMPLETED')
           AND p.recorded_at >= $3::date::timestamp AT TIME ZONE 'Asia/Kolkata' AND p.recorded_at <= $4
           AND ((a.employee_id = $5 AND a.task_id = ANY($6::uuid[])) OR p.id = ANY($7::uuid[]))
         ORDER BY a.id, p.recorded_at DESC, p.id DESC
       ), published AS (
         UPDATE public.task_progress_updates p SET daily_draft = false
         FROM selected s WHERE p.company_id = $1 AND p.assignment_id = s.assignment_id
           AND p.daily_draft AND p.recorded_by_user_id = $2 AND p.recorded_at >= s.since
           AND p.recorded_at >= $3::date::timestamp AT TIME ZONE 'Asia/Kolkata'
           AND (p.recorded_at,p.id) <= (s.recorded_at,s.id)
         RETURNING p.id
       ), updated AS (
         UPDATE public.task_assignments a SET
           status = CASE WHEN p.kind = 'COMPLETED' THEN 'COMPLETED' ELSE 'IN_PROGRESS' END::public.work_status,
           completed_at = CASE WHEN p.kind = 'COMPLETED' THEN p.recorded_at END,
           updated_at = clock_timestamp()
         FROM selected p JOIN published ON published.id = p.id
         WHERE a.company_id = $1 AND a.id = p.assignment_id AND (a.status = 'COMPLETED' OR p.kind = 'COMPLETED')
         RETURNING a.task_id
       ) SELECT DISTINCT task_id AS "taskId" FROM updated`,
      [
        scope.companyId,
        actorId,
        row.localDate,
        row.observedAt,
        scope.employeeId,
        row.eligibleTaskIds,
        reporting.map(({ updateId }) => updateId),
      ],
    );
    for (const { taskId } of changed) await rollup(taskId);
  }

  if (summary.receipt) {
    const published = await publishEmployeeHierarchyUpdates(
      manager,
      scope,
      actorId,
      row,
      reportingAvailable,
      reschedules,
    );
    const reportingIds = new Set(
      row.reportingWork?.map(({ assignmentId }) => assignmentId),
    );
    const publishedTaskIds = new Set(
      published
        .filter(({ assignmentId }) => !reportingIds.has(assignmentId))
        .map(({ taskId }) => taskId),
    );
    if (row.eligibleTaskIds.some((taskId) => !publishedTaskIds.has(taskId)))
      throw new ConflictException({
        message:
          'Your eligible tasks changed. Review today’s updates and submit again.',
        ...summary,
      });
    return summaryOf({
      ...row,
      reworkTaskIds: [],
      lateForwardedTaskIds: [],
      reportingWork: [],
    });
  }

  const [receipt]: DailyReceipt[] = await manager.query(
    `INSERT INTO public.employee_daily_task_submissions (
       company_id, employee_id, local_date, submitted_at, eligible_task_count, updated_task_count, eligible_task_ids
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING to_char(local_date, 'YYYY-MM-DD') AS "localDate", submitted_at AS "submittedAt",
       eligible_task_count AS "eligibleTaskCount", updated_task_count AS "updatedTaskCount", eligible_task_ids AS "eligibleTaskIds"`,
    [
      scope.companyId,
      scope.employeeId,
      row.localDate,
      row.observedAt,
      summary.eligibleTaskCount,
      summary.updatedTaskCount,
      eligibleTaskIds,
    ],
  );
  if (hierarchyAvailable)
    await publishEmployeeHierarchyUpdates(
      manager,
      scope,
      actorId,
      row,
      reportingAvailable,
      reschedules,
    );
  return summaryOf({ ...row, receipt, reportingWork: [] });
}

type DailySubmissionReportRow = {
  localDate: string;
  currentDate: string;
  employees: {
    employeeId: string;
    employeeName: string;
    status: 'SUBMITTED' | 'NOT_SUBMITTED';
    eligibleTaskCount: number;
    submittedAt: string | null;
  }[];
};

export async function readDailySubmissionReport(
  manager: EntityManager,
  companyId: string,
  date: string,
) {
  const [schema]: { reporting: boolean; reschedules: boolean }[] =
    await manager.query(
      `SELECT to_regclass('public.temporary_reporting_responsibilities') IS NOT NULL AS reporting,
       to_regclass('public.task_reschedule_requests') IS NOT NULL AS reschedules`,
    );
  const [report]: DailySubmissionReportRow[] = await manager.query(
    `WITH ${dailyBounds}, required_counts AS (
       SELECT a.employee_id, count(DISTINCT a.task_id)::int AS eligible_task_count
       FROM public.task_assignments a
       JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
       CROSS JOIN bounds b
       WHERE a.company_id = $1 AND ${eligibleAssignment} ${freezeFilter(schema.reschedules)} AND EXISTS (
         SELECT 1 FROM public.company_memberships m
         WHERE m.company_id = a.company_id AND m.employee_id = a.employee_id AND m.role = 'EMPLOYEE'
       )
       GROUP BY a.employee_id
       ${
         schema.reporting
           ? `UNION ALL
       SELECT tenure.employee_id, count(*)::int
       ${reportingJoin} ${reportingDayTenure}
       WHERE a.company_id = $1 AND tenure.employee_id IS NOT NULL AND ${reportingEligibleDay} ${freezeFilter(schema.reschedules)}
       GROUP BY tenure.employee_id`
           : ''
       }
     ), required AS (
       SELECT employee_id, sum(eligible_task_count)::int AS eligible_task_count
       FROM required_counts GROUP BY employee_id
     ), submission_status AS (
       SELECT e.id AS "employeeId", e.name AS "employeeName",
         CASE WHEN r.submitted_at IS NULL THEN 'NOT_SUBMITTED' ELSE 'SUBMITTED' END AS status,
         COALESCE(r.eligible_task_count, required.eligible_task_count) AS "eligibleTaskCount",
         r.submitted_at AS "submittedAt"
       FROM public.employees e CROSS JOIN bounds b
       LEFT JOIN required ON required.employee_id = e.id
       LEFT JOIN public.employee_daily_task_submissions r
         ON r.company_id = e.company_id AND r.employee_id = e.id AND r.local_date = b.local_date
       WHERE e.company_id = $1 AND (required.employee_id IS NOT NULL OR r.employee_id IS NOT NULL)
     )
     SELECT to_char(b.local_date, 'YYYY-MM-DD') AS "localDate",
       to_char(b.kolkata_date, 'YYYY-MM-DD') AS "currentDate",
       COALESCE((SELECT jsonb_agg(s ORDER BY lower(s."employeeName"), s."employeeId") FROM submission_status s), '[]'::jsonb) AS employees
     FROM bounds b`,
    [companyId, date],
  );
  if (report.localDate > report.currentDate)
    throw new BadRequestException('Choose today or a past date.');
  return { localDate: report.localDate, employees: report.employees };
}
