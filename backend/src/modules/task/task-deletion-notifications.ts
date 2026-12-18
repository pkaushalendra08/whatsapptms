import { Injectable, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CoreService, id, type Actor } from '../core/core.service';
import { formatNotificationMessage } from '../core/notification-message';
import {
  forwardingHistoryFrom,
  temporaryForwardingHistoryFrom,
  taskDeletionAvailable,
} from './task-visibility';

export async function notifyTaskDeletion(
  manager: EntityManager,
  companyId: string,
  taskId: string,
  actor: Actor,
) {
  await manager.query(
    `WITH recipients AS (
       SELECT member.user_id
       FROM public.task_assignments a
       JOIN public.company_memberships member ON member.company_id = a.company_id
         AND member.employee_id = a.employee_id
       WHERE a.company_id = $1 AND a.task_id = $2 AND a.unassigned_at IS NULL
         AND (($3::public.application_role = 'ADMIN' AND member.role IN ('EMPLOYEE', 'SUPERVISOR')) OR
           ($3::public.application_role = 'SUPERVISOR' AND member.role = 'EMPLOYEE' AND a.assigned_by_user_id = $4))
       UNION
       SELECT supervisor.user_id ${forwardingHistoryFrom('$1', '$2')}
         AND $3::public.application_role = 'ADMIN' AND supervisor.role = 'SUPERVISOR' AND recipient.unassigned_at IS NULL
       UNION
       SELECT supervisor.user_id ${temporaryForwardingHistoryFrom('$1', '$2')}
         AND $3::public.application_role = 'ADMIN' AND supervisor.role = 'SUPERVISOR' AND recipient.unassigned_at IS NULL
     )
     INSERT INTO public.task_deletion_notifications
       (company_id, task_id, recipient_user_id, actor_role, task_title)
     SELECT t.company_id, t.id, member.user_id, $3::public.application_role, t.title
     FROM public.tasks t CROSS JOIN recipients
     JOIN public.company_memberships member ON member.company_id = $1
       AND member.user_id = recipients.user_id AND member.is_active
     JOIN public.users u ON u.id = member.user_id AND u.role = member.role AND u.is_active
     JOIN public.employees e ON e.company_id = member.company_id AND e.id = member.employee_id AND e.is_active
     WHERE t.company_id = $1 AND t.id = $2 AND member.user_id <> $4
     ON CONFLICT (company_id, task_id, recipient_user_id) DO NOTHING`,
    [companyId, taskId, actor.role, actor.id],
  );
}

type TaskDeletionNotice = {
  id: string;
  companyId: string;
  taskTitle: string;
  actorRole: 'ADMIN' | 'SUPERVISOR';
  createdAt: Date;
};

@Injectable()
export class TaskDeletionNotifications {
  constructor(private readonly core: CoreService) {}

  async list(authorization: string) {
    const actor = await this.core.actor(authorization);
    const db = await this.core.db();
    return db.transaction(async (manager) => {
      if (!(await taskDeletionAvailable(manager)))
        return { unread: 0, previews: [] };
      const companies = await this.core.membershipIds(manager, actor);
      const rows: (TaskDeletionNotice & { unread: number })[] =
        await manager.query(
          `SELECT n.id, n.company_id AS "companyId", n.task_title AS "taskTitle",
             n.actor_role AS "actorRole", n.created_at AS "createdAt", count(*) OVER ()::int AS unread
           FROM public.task_deletion_notifications n
           JOIN public.companies c ON c.id = n.company_id AND c.is_active
           JOIN public.company_memberships member ON member.company_id = n.company_id
             AND member.user_id = n.recipient_user_id AND member.is_active AND member.role = $3
           JOIN public.employees e ON e.company_id = member.company_id AND e.id = member.employee_id AND e.is_active
           WHERE n.recipient_user_id = $1 AND n.company_id = ANY($2::uuid[]) AND n.read_at IS NULL
           ORDER BY n.created_at DESC, n.id LIMIT 5`,
          [actor.id, companies, actor.role],
        );
      return {
        unread: rows[0]?.unread ?? 0,
        previews: rows.map(
          ({ id, companyId, taskTitle, actorRole, createdAt }) => ({
            id,
            companyId,
            taskTitle,
            actorRole,
            createdAt,
            message: formatNotificationMessage('DELETED', taskTitle),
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
    const notice = id(notificationId);
    return this.core.scoped(
      actor,
      id(companyId),
      false,
      async (manager, scope) => {
        if (!(await taskDeletionAvailable(manager)))
          throw new NotFoundException('Notification not found.');
        const [updated]: { id: string }[] = await manager.query(
          `WITH changed AS (
             UPDATE public.task_deletion_notifications SET read_at = COALESCE(read_at, clock_timestamp())
             WHERE company_id = $1 AND recipient_user_id = $2 AND id = $3 RETURNING id
           ) SELECT id FROM changed`,
          [scope.companyId, actor.id, notice],
        );
        if (!updated) throw new NotFoundException('Notification not found.');
        return updated;
      },
      { includeSupervisorDepartments: false },
    );
  }
}
