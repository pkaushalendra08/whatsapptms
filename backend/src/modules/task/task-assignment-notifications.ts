import { Injectable, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CoreService, id, type Actor } from '../core/core.service';
import { formatNotificationMessage } from '../core/notification-message';

type AssignmentNoticeKind = 'ASSIGNED' | 'FORWARDED';

const eligibleAssignment = `
  JOIN public.company_memberships m ON m.company_id = a.company_id
    AND m.employee_id = a.employee_id AND m.is_active
  JOIN public.users u ON u.id = m.user_id AND u.role = m.role AND u.is_active
  JOIN public.employees e ON e.company_id = a.company_id
    AND e.id = a.employee_id AND e.is_active`;

const visibleNotice = `
  FROM public.task_assignment_notifications n
  JOIN public.task_assignments a ON a.company_id = n.company_id
    AND a.id = n.assignment_id AND a.unassigned_at IS NULL
  ${eligibleAssignment}
  JOIN public.companies c ON c.id = a.company_id AND c.is_active
  JOIN public.tasks t ON t.company_id = a.company_id
    AND t.id = a.task_id AND t.deleted_at IS NULL
  WHERE n.recipient_user_id = $1 AND u.id = n.recipient_user_id AND m.role = $2`;

// Older installations can serve the inbox while the title snapshot migration rolls out.
export const assignmentNoticeTitle =
  "COALESCE(to_jsonb(n)->>'task_title', t.title)";

export async function assignmentInboxAvailable(
  manager: Pick<EntityManager, 'query'>,
) {
  const [result] = await manager.query<{ available: boolean }[]>(
    "SELECT to_regclass('public.task_assignment_notifications') IS NOT NULL AS available",
  );
  return result?.available === true;
}

export async function notifyTaskAssignments(
  manager: EntityManager,
  companyId: string,
  actor: Actor,
  kind: AssignmentNoticeKind,
  assignments: { id: string }[],
) {
  if (!assignments.length || !(await assignmentInboxAvailable(manager))) return;
  await manager.query(
    `INSERT INTO public.task_assignment_notifications
       (company_id, assignment_id, recipient_user_id, kind, actor_name)
     SELECT a.company_id, a.id, u.id, $3, $4
     FROM public.task_assignments a
     ${eligibleAssignment}
     WHERE a.company_id = $1 AND a.id = ANY($2::uuid[])
       AND a.assigned_by_user_id = $5 AND a.unassigned_at IS NULL
       AND (m.role = 'EMPLOYEE' OR ($3 = 'ASSIGNED' AND m.role = 'SUPERVISOR'))
     ON CONFLICT (company_id, assignment_id, recipient_user_id) DO NOTHING`,
    [
      companyId,
      assignments.map(({ id }) => id),
      kind,
      actor.display_name,
      actor.id,
    ],
  );
}

type AssignmentNotice = {
  id: string;
  companyId: string;
  taskId: string;
  taskTitle: string;
  referenceId: string;
  actorName: string;
  kind: AssignmentNoticeKind;
};

@Injectable()
export class TaskAssignmentNotifications {
  constructor(private readonly core: CoreService) {}

  async list(authorization: string) {
    const actor = await this.core.actor(authorization);
    const db = await this.core.db();
    return db.transaction(async (manager) => {
      if (!(await assignmentInboxAvailable(manager)))
        return { unread: 0, previews: [] };
      const rows = await manager.query<
        (AssignmentNotice & { unread: number })[]
      >(
        `SELECT n.id, n.company_id AS "companyId", t.id AS "taskId", ${assignmentNoticeTitle} AS "taskTitle",
           t.reference_id AS "referenceId", n.actor_name AS "actorName", n.kind,
           count(*) OVER ()::int AS unread
         ${visibleNotice} AND n.read_at IS NULL
         ORDER BY n.created_at DESC, n.id DESC LIMIT 5`,
        [actor.id, actor.role],
      );
      return {
        unread: rows[0]?.unread ?? 0,
        previews: rows.map(
          ({
            id,
            companyId,
            taskId,
            taskTitle,
            referenceId,
            actorName,
            kind,
          }) => ({
            id,
            companyId,
            taskId,
            taskTitle,
            referenceId,
            actorName,
            kind,
            message: formatNotificationMessage(kind, taskTitle),
          }),
        ),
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
    return this.core.scoped(
      actor,
      id(companyId),
      false,
      async (manager, scope) => {
        if (!(await assignmentInboxAvailable(manager)))
          throw new NotFoundException('Notification not found.');
        const [marked] = await manager.query<{ id: string }[]>(
          `WITH changed AS (
           UPDATE public.task_assignment_notifications target
           SET read_at = COALESCE(target.read_at, clock_timestamp())
           WHERE target.id IN (
             SELECT n.id ${visibleNotice} AND n.company_id = $3 AND n.id = $4
           )
           RETURNING target.id
         ) SELECT id FROM changed`,
          [actor.id, actor.role, scope.companyId, noticeId],
        );
        if (!marked) throw new NotFoundException('Notification not found.');
        return marked;
      },
      { includeSupervisorDepartments: false },
    );
  }
}
