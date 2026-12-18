import { Injectable, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CoreService, id } from '../core/core.service';
import { formatNotificationMessage } from '../core/notification-message';

/** Write both recipients' notices in the same transaction as the collector change. */
export async function notifyReportingChange(
  manager: EntityManager,
  companyId: string,
  taskId: string,
  assignmentId: string,
  revision: number,
  previousEmployeeId: string | null,
  newEmployeeId: string | null,
) {
  if (previousEmployeeId === newEmployeeId) return;
  await manager.query(
    `INSERT INTO public.task_reporting_notifications
       (company_id, task_id, assignment_id, revision, recipient_user_id, kind, task_title, created_at)
     SELECT t.company_id, t.id, r.assignment_id, r.revision, m.user_id, change.kind, t.title, r.changed_at
     FROM public.tasks t
     JOIN public.temporary_reporting_responsibilities r ON r.company_id = t.company_id AND r.task_id = t.id
       AND r.assignment_id = $3 AND r.revision = $4
     CROSS JOIN (VALUES ($5::uuid, 'REMOVED'), ($6::uuid, 'ADDED')) change(employee_id, kind)
     JOIN public.company_memberships m ON m.company_id = $1
       AND m.employee_id = change.employee_id AND m.role = 'EMPLOYEE'
     WHERE t.company_id = $1 AND t.id = $2
     ON CONFLICT (company_id, assignment_id, revision, recipient_user_id) DO NOTHING`,
    [
      companyId,
      taskId,
      assignmentId,
      revision,
      previousEmployeeId,
      newEmployeeId,
    ],
  );
}

type ReportingNotice = {
  id: string;
  companyId: string;
  taskId: string;
  assignmentId: string;
  taskTitle: string;
  kind: 'ADDED' | 'REMOVED';
  createdAt: string;
};

export type ReportingInbox = {
  unread: number;
  latestChangeId: string | null;
  previews: (ReportingNotice & { message: string })[];
};

async function inboxAvailable(manager: EntityManager) {
  const [schema]: { available: boolean }[] = await manager.query(
    `SELECT to_regclass('public.task_reporting_notifications') IS NOT NULL AS available`,
  );
  return schema?.available === true;
}

@Injectable()
export class TaskReportingNotifications {
  constructor(private readonly core: CoreService) {}

  async list(authorization: string): Promise<ReportingInbox> {
    const actor = await this.core.actor(authorization);
    const empty = { unread: 0, latestChangeId: null, previews: [] };
    if (actor.role !== 'EMPLOYEE') return empty;
    const db = await this.core.db();
    return db.transaction(async (manager) => {
      if (!(await inboxAvailable(manager))) return empty;
      const companies = await this.core.membershipIds(manager, actor);
      const [inbox]: (Omit<ReportingInbox, 'previews'> & {
        previews: ReportingNotice[];
      })[] = await manager.query(
        `WITH visible AS (
           SELECT n.id, n.company_id AS "companyId", n.task_id AS "taskId", n.assignment_id AS "assignmentId",
             n.kind, n.task_title AS "taskTitle", n.created_at AS "createdAt", n.read_at
           FROM public.task_reporting_notifications n
           JOIN public.companies c ON c.id = n.company_id AND c.is_active
           JOIN public.company_memberships m ON m.company_id = n.company_id
             AND m.user_id = n.recipient_user_id AND m.role = 'EMPLOYEE' AND m.is_active
           JOIN public.employees e ON e.company_id = m.company_id AND e.id = m.employee_id AND e.is_active
           WHERE n.recipient_user_id = $1 AND n.company_id = ANY($2::uuid[])
         ), previews AS (
           SELECT id, "companyId", "taskId", "assignmentId", kind, "taskTitle", "createdAt"
           FROM visible WHERE read_at IS NULL ORDER BY "createdAt" DESC, id DESC LIMIT 5
         )
         SELECT (SELECT count(*)::int FROM visible WHERE read_at IS NULL) AS unread,
           (SELECT id FROM visible ORDER BY "createdAt" DESC, id DESC LIMIT 1) AS "latestChangeId",
           COALESCE((SELECT jsonb_agg(previews ORDER BY "createdAt" DESC, id DESC) FROM previews), '[]'::jsonb) AS previews`,
        [actor.id, companies],
      );
      return {
        ...inbox,
        previews: inbox.previews.map((notice) => ({
          ...notice,
          message: formatNotificationMessage(notice.kind, notice.taskTitle),
        })),
      };
    });
  }

  async markRead(
    authorization: string,
    companyId: string,
    notificationId: string,
  ) {
    const actor = await this.core.actor(authorization);
    const noticeId = id(notificationId);
    if (actor.role !== 'EMPLOYEE')
      throw new NotFoundException('Notification not found.');
    return this.core.scoped(
      actor,
      id(companyId),
      false,
      async (manager, scope) => {
        if (await inboxAvailable(manager)) {
          const [notice]: { id: string }[] = await manager.query(
            `WITH changed AS (
             UPDATE public.task_reporting_notifications SET read_at = COALESCE(read_at, clock_timestamp())
             WHERE company_id = $1 AND recipient_user_id = $2 AND id = $3 RETURNING id
           ) SELECT id FROM changed`,
            [scope.companyId, actor.id, noticeId],
          );
          if (notice) return notice;
        }
        throw new NotFoundException('Notification not found.');
      },
    );
  }
}
