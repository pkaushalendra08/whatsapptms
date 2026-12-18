import type { DataSource, EntityManager } from 'typeorm';
import { CoreService, type Actor } from '../core/core.service';
import {
  notifyTaskAssignments,
  TaskAssignmentNotifications,
} from './task-assignment-notifications';

jest.mock('../../database/data-source', () => ({
  ensureDataSourceInitialized: jest.fn(() => {
    throw new Error('Unexpected database connection');
  }),
}));

const actor: Actor = {
  id: '00000000-0000-4000-8000-000000000001',
  role: 'EMPLOYEE',
  display_name: 'Recipient',
  email: 'recipient@example.test',
  auth_version: 1,
};
const companyId = '00000000-0000-4000-8000-000000000002';
const noticeId = '00000000-0000-4000-8000-000000000003';
const assignmentId = '00000000-0000-4000-8000-000000000004';
const preview = {
  id: noticeId,
  companyId,
  taskId: '00000000-0000-4000-8000-000000000005',
  taskTitle: 'Check stock',
  referenceId: 'TSK-ABC123',
  actorName: 'Supervisor',
  kind: 'FORWARDED',
};

function fixture() {
  const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>();
  const manager = { query } as unknown as EntityManager;
  const core = new CoreService();
  jest.spyOn(core, 'actor').mockResolvedValue(actor);
  jest.spyOn(core, 'db').mockResolvedValue({
    transaction: async (operation: (manager: EntityManager) => unknown) =>
      operation(manager),
  } as DataSource);
  jest
    .spyOn(core, 'scoped')
    .mockImplementation(async (_actor, company, _ownerOnly, operation) =>
      operation(manager, {
        companyId: company,
        companyName: 'Fixture',
        employeeId: null,
      }),
    );
  return { query, manager, notices: new TaskAssignmentNotifications(core) };
}

test('derives the recipient from the new assignment and deduplicates by assignment and recipient', async () => {
  const { query, manager } = fixture();
  query.mockResolvedValueOnce([{ available: true }]);
  await notifyTaskAssignments(manager, companyId, actor, 'FORWARDED', [
    { id: assignmentId },
  ]);
  const [sql, params] = query.mock.calls[1];
  expect(sql).toContain('m.employee_id = a.employee_id AND m.is_active');
  expect(sql).toContain('u.id = m.user_id AND u.role = m.role AND u.is_active');
  expect(sql).toContain(
    "m.role = 'EMPLOYEE' OR ($3 = 'ASSIGNED' AND m.role = 'SUPERVISOR')",
  );
  expect(sql).toContain(
    'ON CONFLICT (company_id, assignment_id, recipient_user_id) DO NOTHING',
  );
  expect(params).toEqual([
    companyId,
    [assignmentId],
    'FORWARDED',
    actor.display_name,
    actor.id,
  ]);
});

test('lists only unread notices for the current recipient and acknowledges reads idempotently', async () => {
  const { query, notices } = fixture();
  query
    .mockResolvedValueOnce([{ available: true }])
    .mockResolvedValueOnce([{ ...preview, unread: 1 }])
    .mockResolvedValueOnce([{ available: true }])
    .mockResolvedValueOnce([{ id: noticeId }])
    .mockResolvedValueOnce([{ available: true }])
    .mockResolvedValueOnce([]);
  await expect(notices.list('session')).resolves.toEqual({
    unread: 1,
    previews: [{ ...preview, message: 'Task forwarded: Check stock' }],
  });
  expect(query.mock.calls[1][0]).toContain(
    'n.recipient_user_id = $1 AND u.id = n.recipient_user_id AND m.role = $2 AND n.read_at IS NULL',
  );
  expect(query.mock.calls[1][1]).toEqual([actor.id, actor.role]);
  await expect(
    notices.markRead('session', companyId, noticeId),
  ).resolves.toEqual({ id: noticeId });
  expect(query.mock.calls[3][0]).toContain(
    'COALESCE(target.read_at, clock_timestamp())',
  );
  expect(query.mock.calls[3][1]).toEqual([
    actor.id,
    actor.role,
    companyId,
    noticeId,
  ]);
  await expect(notices.list('session')).resolves.toEqual({
    unread: 0,
    previews: [],
  });
});

test('cannot acknowledge a notice outside the current recipient and company scope', async () => {
  const { query, notices } = fixture();
  query.mockResolvedValueOnce([{ available: true }]).mockResolvedValueOnce([]);
  await expect(
    notices.markRead('session', companyId, noticeId),
  ).rejects.toThrow('Notification not found.');
});
