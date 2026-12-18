import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { formatNotificationMessage } from '../core/notification-message';
import {
  CoreService,
  id,
  text,
  type Actor,
  type Role,
  type WorkScope,
} from '../core/core.service';
import {
  databasePage,
  readPagination,
  type PageQuery,
} from '../core/database-page';
import { employeeTaskDepartmentAccess } from '../task/task-visibility';

type Recipient = { id: string; name: string; role: Role };
type Conversation = {
  id: string;
  companyId: string;
  taskId: string;
  taskReferenceId: string;
  taskTitle: string;
  taskDescription: string;
  companyName: string;
  departmentName: string | null;
  subcategoryName: string | null;
  requesterName: string;
  recipientName: string;
  initialMessage: string;
  sent: boolean;
  replied: boolean;
  updatedAt: Date;
};
type Message = {
  id: string;
  sender: string;
  own: boolean;
  fromRequester: boolean;
  content: string;
  createdAt: Date;
};
type Preview = {
  id: string;
  companyId: string;
  conversationId: string;
  sender: string;
  taskTitle: string;
  preview: string;
  createdAt: Date;
  count: number;
};
export type TaskAssistanceQuery = PageQuery & {
  reportingAssignmentId?: unknown;
};
export type AssistanceInput = {
  message?: unknown;
  recipientId?: unknown;
  reportingAssignmentId?: unknown;
};

const conversationQuery = `SELECT c.id, c.company_id AS "companyId", c.task_id AS "taskId",
    t.reference_id AS "taskReferenceId", t.title AS "taskTitle",
    t.description AS "taskDescription", c.updated_at AS "updatedAt",
    requester.display_name AS "requesterName", recipient.display_name AS "recipientName",
    first_message.content AS "initialMessage", company.name AS "companyName",
    dept.name AS "departmentName", site.name AS "subcategoryName",
    (c.requester_user_id = $2) AS sent, EXISTS (
      SELECT 1 FROM public.assistance_messages m
      WHERE m.company_id = c.company_id AND m.conversation_id = c.id
        AND m.sender_user_id = c.recipient_user_id
    ) AS replied
  FROM public.assistance_conversations c
  JOIN public.tasks t ON t.company_id = c.company_id AND t.id = c.task_id
  JOIN public.companies company ON company.id = c.company_id
  LEFT JOIN public.departments dept ON dept.company_id = c.company_id AND dept.id = COALESCE(t.department_id, (
    SELECT (array_agg(placement.department_id))[1]
    FROM (
      SELECT p.department_id FROM public.company_memberships membership
      JOIN public.employee_departments p ON p.company_id = membership.company_id AND p.employee_id = membership.employee_id
      WHERE membership.company_id = c.company_id AND membership.user_id = c.requester_user_id
      UNION
      SELECT sd.department_id FROM public.supervisor_departments sd
      WHERE sd.company_id = c.company_id AND sd.supervisor_user_id = c.requester_user_id
    ) placement
    HAVING count(*) = 1
  ))
  LEFT JOIN public.subcategories site ON site.company_id = dept.company_id AND site.id = dept.subcategory_id
  JOIN public.users requester ON requester.id = c.requester_user_id
  JOIN public.users recipient ON recipient.id = c.recipient_user_id
  JOIN LATERAL (
    SELECT m.content FROM public.assistance_messages m
    WHERE m.company_id = c.company_id AND m.conversation_id = c.id
    ORDER BY m.created_at, m.id LIMIT 1
  ) first_message ON true
  WHERE c.company_id = $1 AND $2 IN (c.requester_user_id, c.recipient_user_id)`;
const inboxOrder = `date_trunc('milliseconds', "updatedAt") DESC, id`;
const assistancePagination = (query: PageQuery) =>
  readPagination(query) ?? { page: 1, perPage: 25 };

function messageText(input: unknown) {
  const message = text(input, 2000);
  if (message.includes('\0'))
    throw new BadRequestException('Enter a valid assistance message.');
  return message;
}

@Injectable()
export class AssistanceService {
  constructor(private readonly core: CoreService) {}

  private async reportingAssignmentId(
    manager: EntityManager,
    actor: Actor,
    value: unknown,
  ) {
    if (value === undefined) return undefined;
    const assignment = id(value);
    if (actor.role !== 'EMPLOYEE')
      throw new NotFoundException('Task not found.');
    const [schema]: { available: boolean }[] = await manager.query(
      `SELECT to_regclass('public.temporary_reporting_responsibilities') IS NOT NULL AS available`,
    );
    if (!schema?.available) throw new NotFoundException('Task not found.');
    return assignment;
  }

  private async assignment(
    manager: EntityManager,
    scope: WorkScope,
    taskId: string,
    reportId?: string,
    lockTask = false,
  ) {
    const reporting = reportId
      ? `JOIN public.temporary_reporting_responsibilities r ON r.company_id = a.company_id
           AND r.task_id = a.task_id AND r.assignment_id = a.id AND r.collector_employee_id = $3
         JOIN public.temporary_employees te ON te.company_id = a.company_id
           AND te.id = a.temporary_employee_id AND te.department_id = t.department_id`
      : '';
    const eligible = reportId
      ? `a.id = $4 AND a.assignment_type = 'TEMPORARY' AND t.deleted_at IS NULL
         AND ${employeeTaskDepartmentAccess('t', '$3')}`
      : 'a.employee_id = $3';
    const [row]: {
      id: string | null;
      name: string | null;
      role: Role | null;
    }[] = await manager.query(
      `SELECT u.id, u.display_name AS name, u.role
       FROM public.tasks t
       JOIN public.task_assignments a ON a.company_id = t.company_id AND a.task_id = t.id
       ${reporting}
       LEFT JOIN public.company_memberships m ON m.company_id = a.company_id
         AND m.user_id = ${reportId ? "r.supervisor_user_id AND m.role = 'SUPERVISOR'" : 'a.assigned_by_user_id'}
         AND m.is_active
       LEFT JOIN public.users u ON u.id = m.user_id AND u.role = m.role AND u.is_active
       WHERE t.company_id = $1 AND t.id = $2 AND a.unassigned_at IS NULL AND ${eligible}
       ${lockTask ? 'FOR NO KEY UPDATE OF t' : ''}`,
      [
        scope.companyId,
        taskId,
        scope.employeeId,
        ...(reportId ? [reportId] : []),
      ],
    );
    if (!row) return undefined;
    const { id, name, role } = row;
    const recipient: Recipient | undefined =
      id && name && role ? { id, name, role } : undefined;
    return { recipient };
  }

  private async hasRequest(
    manager: EntityManager,
    companyId: string,
    taskId: string,
    requesterId: string,
  ) {
    const [row] = await manager.query(
      `SELECT 1 FROM public.assistance_conversations
       WHERE company_id = $1 AND task_id = $2 AND requester_user_id = $3 LIMIT 1`,
      [companyId, taskId, requesterId],
    );
    return Boolean(row);
  }

  async task(
    auth: string,
    company: string | undefined,
    taskId: string,
    query: TaskAssistanceQuery = {},
  ) {
    const actor = await this.core.actor(auth);
    const task = id(taskId);
    return this.core.scoped(
      actor,
      company,
      false,
      async (manager, scope) => {
        const report = await this.reportingAssignmentId(
          manager,
          actor,
          query.reportingAssignmentId,
        );
        const assignment = await this.assignment(manager, scope, task, report);
        if (report && !assignment)
          throw new NotFoundException('Task not found.');
        const { items: conversations, ...pagination } =
          await databasePage<Conversation>(
            manager,
            `${conversationQuery} AND c.task_id = $3`,
            [scope.companyId, actor.id, task],
            inboxOrder,
            assistancePagination(query),
          );
        if (!assignment && !conversations.length)
          throw new NotFoundException('Task not found.');
        const recipient = assignment?.recipient;
        const recipients =
          recipient &&
          recipient.id !== actor.id &&
          !(await this.hasRequest(manager, scope.companyId, task, actor.id))
            ? [recipient]
            : [];
        return { recipients, conversations, ...pagination };
      },
      { includeSupervisorDepartments: false },
    );
  }

  async create(
    auth: string,
    company: string | undefined,
    taskId: string,
    body?: AssistanceInput,
  ) {
    const actor = await this.core.actor(auth);
    const task = id(taskId);
    const content = messageText(body?.message);
    return this.core.scoped(
      actor,
      company,
      false,
      async (manager, scope) => {
        const report = await this.reportingAssignmentId(
          manager,
          actor,
          body?.reportingAssignmentId,
        );
        // Collector changes and other task edits take the same task lock.
        // Re-read the assignment in a fresh statement after any lock wait.
        const locked = await this.assignment(
          manager,
          scope,
          task,
          report,
          true,
        );
        const assignment =
          locked && (await this.assignment(manager, scope, task, report));
        if (!assignment) throw new NotFoundException('Task not found.');
        const recipient = assignment.recipient;
        if (!recipient || recipient.id === actor.id)
          throw new ConflictException(
            'Assistance is unavailable for this task.',
          );
        if (
          body?.recipientId !== undefined &&
          id(body.recipientId) !== recipient.id
        )
          throw new ForbiddenException(
            report
              ? 'Only the supervisor who assigned this report can receive the request.'
              : 'Only the person who assigned this task can receive the request.',
          );
        if (await this.hasRequest(manager, scope.companyId, task, actor.id))
          throw new ConflictException(
            'You already sent an assistance request for this task.',
          );
        const [conversation]: { id: string }[] = await manager.query(
          `INSERT INTO public.assistance_conversations (company_id, task_id, requester_user_id, recipient_user_id)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [scope.companyId, task, actor.id, recipient.id],
        );
        await this.addMessage(
          manager,
          scope.companyId,
          conversation.id,
          actor.id,
          content,
          recipient.id,
        );
        return { id: conversation.id, companyId: scope.companyId };
      },
      { includeSupervisorDepartments: false },
    );
  }

  private async acrossCompanies<T>(
    actor: Actor,
    read: (manager: EntityManager, company: string) => Promise<T[]>,
  ): Promise<T[]> {
    const db = await this.core.db();
    return db.transaction(async (manager) => {
      const output: T[] = [];
      for (const company of await this.core.membershipIds(manager, actor)) {
        if (await this.selectActiveCompany(manager, company))
          output.push(...(await read(manager, company)));
      }
      return output;
    });
  }

  private async selectActiveCompany(manager: EntityManager, company: string) {
    const [active] = await manager.query(
      'SELECT id FROM public.companies WHERE id = $1 AND is_active',
      [company],
    );
    return Boolean(active);
  }

  async list(auth: string, query: PageQuery = {}) {
    const actor = await this.core.actor(auth);
    const pagination = assistancePagination(query);
    const read = (manager: EntityManager, company: string) =>
      databasePage<Conversation>(
        manager,
        conversationQuery,
        [company, actor.id],
        inboxOrder,
        pagination,
      );
    const db = await this.core.db();
    return db.transaction('REPEATABLE READ', async (manager) => {
      const companies = await this.core.membershipIds(manager, actor);
      if (companies.length < 2) {
        const [company] = companies;
        return company && (await this.selectActiveCompany(manager, company))
          ? read(manager, company)
          : { items: [], total: 0, page: 1, perPage: pagination.perPage };
      }

      // Stage visible ordering keys before paginating across authorized companies.
      await manager.query(`CREATE TEMP TABLE tms_assistance_page (
        id uuid NOT NULL, company_id uuid NOT NULL, updated_at timestamptz NOT NULL
      ) ON COMMIT DROP`);
      for (const company of companies) {
        if (!(await this.selectActiveCompany(manager, company))) continue;
        await manager.query(
          `INSERT INTO pg_temp.tms_assistance_page (id, company_id, updated_at)
           SELECT c.id, c.company_id, c.updated_at FROM public.assistance_conversations c
           WHERE c.company_id = $1 AND $2 IN (c.requester_user_id, c.recipient_user_id)
             AND EXISTS (SELECT 1 FROM public.assistance_messages m WHERE m.company_id = c.company_id AND m.conversation_id = c.id)`,
          [company, actor.id],
        );
      }
      const { items: keys, ...metadata } = await databasePage<{
        id: string;
        companyId: string;
      }>(
        manager,
        `SELECT id, company_id AS "companyId", updated_at AS "updatedAt" FROM pg_temp.tms_assistance_page`,
        [],
        inboxOrder,
        pagination,
      );
      const groups = new Map<string, string[]>();
      for (const key of keys) {
        const group = groups.get(key.companyId);
        if (group) group.push(key.id);
        else groups.set(key.companyId, [key.id]);
      }
      const conversations = new Map<string, Conversation>();
      for (const [company, ids] of groups) {
        const rows: Conversation[] = await manager.query(
          `${conversationQuery} AND c.id = ANY($3::uuid[])`,
          [company, actor.id, ids],
        );
        for (const row of rows) conversations.set(row.id, row);
      }
      return {
        ...metadata,
        items: keys.flatMap(({ id }) => {
          const conversation = conversations.get(id);
          return conversation ? [conversation] : [];
        }),
      };
    });
  }

  private async conversation(
    manager: EntityManager,
    company: string,
    userId: string,
    conversationId: string,
  ) {
    const [conversation]: Conversation[] = await manager.query(
      `${conversationQuery} AND c.id = $3`,
      [company, userId, conversationId],
    );
    if (!conversation)
      throw new NotFoundException('Assistance conversation not found.');
    return conversation;
  }

  async detail(
    auth: string,
    company: string | undefined,
    conversationId: string,
    query: PageQuery = {},
  ) {
    const actor = await this.core.actor(auth);
    const thread = id(conversationId);
    return this.core.scoped(
      actor,
      company,
      false,
      async (manager, scope) => {
        const conversation = await this.conversation(
          manager,
          scope.companyId,
          actor.id,
          thread,
        );
        const { items: messages, ...pagination } = await databasePage<Message>(
          manager,
          `SELECT m.id, u.display_name AS sender, (m.sender_user_id = $2) AS own,
           (m.sender_user_id = c.requester_user_id) AS "fromRequester", m.content, m.created_at AS "createdAt"
         FROM public.assistance_messages m JOIN public.users u ON u.id = m.sender_user_id
         JOIN public.assistance_conversations c ON c.company_id = m.company_id AND c.id = m.conversation_id
         WHERE m.company_id = $1 AND m.conversation_id = $3`,
          [scope.companyId, actor.id, thread],
          '"createdAt", id',
          assistancePagination(query),
        );
        return { ...conversation, messages, ...pagination };
      },
      { includeSupervisorDepartments: false },
    );
  }

  async reply(
    auth: string,
    company: string | undefined,
    conversationId: string,
    body?: AssistanceInput,
  ) {
    const actor = await this.core.actor(auth);
    const thread = id(conversationId);
    const content = messageText(body?.message);
    return this.core.scoped(
      actor,
      company,
      false,
      async (manager, scope) => {
        const [participants]: {
          requester: string;
          recipient: string;
        }[] = await manager.query(
          `SELECT c.requester_user_id AS requester, c.recipient_user_id AS recipient
         FROM public.assistance_conversations c
         WHERE c.company_id = $1 AND c.id = $2 AND $3 IN (c.requester_user_id, c.recipient_user_id)
         FOR UPDATE OF c`,
          [scope.companyId, thread, actor.id],
        );
        if (!participants)
          throw new NotFoundException('Assistance conversation not found.');
        if (actor.id !== participants.recipient)
          throw new ForbiddenException(
            'Only the recipient can reply to this request.',
          );
        const [previousReply] = await manager.query(
          `SELECT 1 FROM public.assistance_messages
           WHERE company_id = $1 AND conversation_id = $2 AND sender_user_id = $3 LIMIT 1`,
          [scope.companyId, thread, actor.id],
        );
        if (previousReply)
          throw new ConflictException('You already replied to this request.');
        await this.addMessage(
          manager,
          scope.companyId,
          thread,
          actor.id,
          content,
          participants.requester,
        );
        return { id: thread };
      },
      { includeSupervisorDepartments: false },
    );
  }

  private async addMessage(
    manager: EntityManager,
    company: string,
    conversation: string,
    sender: string,
    content: string,
    recipient: string,
  ) {
    const [message]: { id: string; createdAt: Date }[] = await manager.query(
      `INSERT INTO public.assistance_messages (company_id, conversation_id, sender_user_id, content)
       VALUES ($1, $2, $3, $4) RETURNING id, created_at AS "createdAt"`,
      [company, conversation, sender, content],
    );
    await manager.query(
      `UPDATE public.assistance_conversations SET updated_at = $3
      WHERE company_id = $1 AND id = $2`,
      [company, conversation, message.createdAt],
    );
    await manager.query(
      `INSERT INTO public.assistance_notifications (company_id, conversation_id, message_id, recipient_user_id)
       VALUES ($1, $2, $3, $4)`,
      [company, conversation, message.id, recipient],
    );
  }

  async notifications(auth: string) {
    const actor = await this.core.actor(auth);
    let unread = 0;
    const rows = await this.acrossCompanies<Preview>(
      actor,
      async (manager, company) => {
        const previews: Preview[] = await manager.query(
          `SELECT n.id, n.company_id AS "companyId", n.conversation_id AS "conversationId",
           sender.display_name AS sender, t.title AS "taskTitle", m.content AS preview,
           n.created_at AS "createdAt", count(*) OVER ()::int AS count
         FROM public.assistance_notifications n
         JOIN public.assistance_messages m ON m.company_id = n.company_id AND m.id = n.message_id
         JOIN public.assistance_conversations c ON c.company_id = n.company_id AND c.id = n.conversation_id
         JOIN public.tasks t ON t.company_id = c.company_id AND t.id = c.task_id
         JOIN public.users sender ON sender.id = m.sender_user_id
         WHERE n.company_id = $1 AND n.recipient_user_id = $2 AND n.read_at IS NULL
           AND $2 IN (c.requester_user_id, c.recipient_user_id)
         ORDER BY n.created_at DESC, n.id LIMIT 5`,
          [company, actor.id],
        );
        unread += previews[0]?.count ?? 0;
        return previews;
      },
    );
    rows.sort(
      (left, right) =>
        right.createdAt.getTime() - left.createdAt.getTime() ||
        left.id.localeCompare(right.id),
    );
    const previews = rows
      .slice(0, 5)
      .map(({ id, companyId, conversationId, sender, taskTitle, preview }) => {
        const message = formatNotificationMessage('ASSISTANCE', preview);
        return {
          id,
          companyId,
          conversationId,
          sender,
          taskTitle,
          preview: message,
          message,
        };
      });
    return { unread, previews };
  }

  async markRead(
    auth: string,
    company: string | undefined,
    conversationId: string,
    messageId: unknown,
  ) {
    const actor = await this.core.actor(auth);
    const thread = id(conversationId);
    const message = id(messageId);
    return this.core.scoped(
      actor,
      company,
      false,
      async (manager, scope) => {
        await this.conversation(manager, scope.companyId, actor.id, thread);
        await manager.query(
          `UPDATE public.assistance_notifications n SET read_at = clock_timestamp()
         FROM public.assistance_messages seen, public.assistance_messages source
         WHERE n.company_id = $1 AND n.recipient_user_id = $2 AND n.conversation_id = $3 AND n.read_at IS NULL
           AND seen.company_id = n.company_id AND seen.conversation_id = n.conversation_id AND seen.id = $4
           AND source.company_id = n.company_id AND source.conversation_id = n.conversation_id AND source.id = n.message_id
           AND (source.created_at, source.id) <= (seen.created_at, seen.id)`,
          [scope.companyId, actor.id, thread, message],
        );
      },
      { includeSupervisorDepartments: false },
    );
  }
}
