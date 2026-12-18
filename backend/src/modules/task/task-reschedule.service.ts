import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { formatNotificationMessage } from '../core/notification-message';
import { Actor, CoreService, id, WorkScope } from '../core/core.service';
import { databasePage, PageQuery, readPagination } from '../core/database-page';
import {
  availableRescheduleReviewer,
  currentDepartments,
  supervisorAccess,
} from './task-reschedule-routing';
import {
  lockEmployeeDay,
  lockHierarchyCompany,
  parseDailyUpdateDate,
} from './task-daily-update';
import { reschedulesAvailable } from './task-reschedule-visibility';
import { requireTaskBody, taskText } from './task-validation';
import {
  employeeTaskDepartmentAccess,
  temporaryAssignmentSupervisor,
} from './task-visibility';

const stages = [
  'PENDING_SUPERVISOR',
  'PENDING_ADMIN',
  'AWAITING_SUPERVISOR_REPLY',
  'APPROVED_FROZEN',
  'SUPERVISOR_REJECTED',
  'RETURNED_TO_EMPLOYEE',
  'REACTIVATED',
  'CANCELLED',
] as const;
export type RescheduleStage = (typeof stages)[number];
export type RescheduleAction = 'APPROVE' | 'REJECT' | 'REPLY';
type ListQuery = PageQuery & { stage?: string; scope?: string };
type RequestRow = {
  id: string;
  companyId: string;
  departmentId: string | null;
  routingDepartmentIds: string[];
  taskTitle: string;
  referenceId: string;
  employeeName: string;
  assignmentType: 'INTERNAL' | 'TEMPORARY';
  employeeId: string | null;
  temporaryEmployeeId: string | null;
  requestedDate: string;
  reason: string;
  approvedDate: string | null;
  frozenAt: Date;
  releasedAt: Date | null;
  createdAt: Date;
  supervisorDecision: 'APPROVE' | 'REJECT' | null;
  adminDecision: 'APPROVE' | 'REJECT' | null;
  supervisorDecidedAt: Date | null;
  adminDecidedAt: Date | null;
  supervisorRepliedAt: Date | null;
  adminUserId: string | null;
  supervisorMessage: string | null;
  adminMessage: string | null;
  effectiveDueAt: Date | null;
  taskId: string;
  assignmentId: string;
  requesterUserId: string;
  supervisorUserId: string | null;
  stage: RescheduleStage;
  revision: number;
  actionable: boolean;
};
const today = "(statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date";
const elapsed = `(r.stage = 'APPROVED_FROZEN' AND r.approved_date <= ${today})`;
const releaseTime =
  "GREATEST(r.admin_decided_at, r.approved_date::timestamp AT TIME ZONE 'Asia/Kolkata')";
export const requesterJoins = `
  JOIN public.tasks t ON t.company_id = r.company_id AND t.id = r.task_id
  JOIN public.task_assignments a ON a.company_id = r.company_id AND a.task_id = r.task_id AND a.id = r.assignment_id
  LEFT JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id
  LEFT JOIN public.temporary_employees te ON te.company_id = a.company_id AND te.id = a.temporary_employee_id
  LEFT JOIN public.temporary_reporting_responsibilities resp ON resp.company_id = a.company_id AND resp.assignment_id = a.id`;
export function requestAccess(
  user: string,
  role: string,
  employee: string,
  departments: string,
) {
  return `CASE ${role}::text WHEN 'ADMIN' THEN true WHEN 'SUPERVISOR' THEN (${supervisorAccess(employee, departments)})
  WHEN 'EMPLOYEE' THEN r.requester_user_id = ${user} AND ${employeeTaskDepartmentAccess('t', employee)}
    AND (a.employee_id = ${employee} OR resp.collector_employee_id = ${employee}) ELSE false END`;
}
const projection = `SELECT r.id, r.company_id AS "companyId", r.task_id AS "taskId",
  r.assignment_id AS "assignmentId", r.requester_user_id AS "requesterUserId", r.department_id AS "departmentId",
  r.routing_department_ids AS "routingDepartmentIds", t.title AS "taskTitle", t.reference_id AS "referenceId",
  COALESCE(e.name, te.name) AS "employeeName", a.assignment_type AS "assignmentType",
  a.employee_id AS "employeeId", a.temporary_employee_id AS "temporaryEmployeeId",
  to_char(r.requested_date, 'YYYY-MM-DD') AS "requestedDate", r.reason,
  to_char(r.approved_date, 'YYYY-MM-DD') AS "approvedDate", r.frozen_at AS "frozenAt",
  CASE WHEN ${elapsed} THEN ${releaseTime} ELSE r.released_at END AS "releasedAt",
  CASE WHEN ${elapsed} THEN 'REACTIVATED' ELSE r.stage END AS stage,
  r.created_at AS "createdAt", CASE WHEN $3 IN ('SUPERVISOR','ADMIN') THEN r.admin_user_id END AS "adminUserId",
  r.revision, r.supervisor_user_id AS "supervisorUserId", r.supervisor_decision AS "supervisorDecision",
  r.supervisor_decided_at AS "supervisorDecidedAt", r.admin_decision AS "adminDecision", r.admin_decided_at AS "adminDecidedAt",
  CASE WHEN $3 IN ('SUPERVISOR','ADMIN') THEN r.admin_message END AS "adminMessage",
  r.supervisor_message AS "supervisorMessage", r.supervisor_replied_at AS "supervisorRepliedAt",
  COALESCE(a.rescheduled_due_at,t.due_at) AS "effectiveDueAt",
  (a.unassigned_at IS NULL AND t.deleted_at IS NULL AND a.status = 'IN_PROGRESS') AS actionable
  FROM public.task_reschedule_requests r ${requesterJoins}
  WHERE r.company_id = $1 AND ${requestAccess('$2', '$3', '$4', '$5')}`;

function viewParams(actor: Actor, scope: WorkScope) {
  return [
    scope.companyId,
    actor.id,
    actor.role,
    scope.employeeId,
    scope.supervisorDepartmentIds ?? [],
  ];
}
function actions(
  row: Pick<RequestRow, 'stage' | 'supervisorUserId'>,
  actor: Actor,
): RescheduleAction[] {
  if (row.stage === 'PENDING_ADMIN' && actor.role === 'ADMIN')
    return ['APPROVE', 'REJECT'];
  if (actor.role !== 'SUPERVISOR') return [];
  if (row.stage === 'PENDING_SUPERVISOR') return ['APPROVE', 'REJECT'];
  if (
    row.stage === 'AWAITING_SUPERVISOR_REPLY' &&
    row.supervisorUserId === actor.id
  )
    return ['REPLY'];
  return [];
}
function present(row: RequestRow, actor: Actor) {
  const { actionable, ...fields } = row;
  return { ...fields, allowedActions: actionable ? actions(row, actor) : [] };
}
function input(value: unknown, fields: string[]) {
  requireTaskBody(value);
  if (Object.keys(value as object).some((k) => !fields.includes(k)))
    throw new BadRequestException('Unexpected reschedule field.');
  return value as Record<string, unknown>;
}
async function requireStorage(manager: EntityManager) {
  if (!(await reschedulesAvailable(manager)))
    throw new ServiceUnavailableException(
      'Reschedule requests are unavailable until the database is updated.',
    );
}
async function lockTask(manager: EntityManager, company: string, task: string) {
  const [current] = await manager.query(
    'SELECT id FROM public.tasks WHERE company_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE',
    [company, task],
  );
  if (!current) throw new NotFoundException('Task not found.');
}
async function getRequest(
  manager: EntityManager,
  actor: Actor,
  scope: WorkScope,
  request: string,
) {
  const [row]: RequestRow[] = await manager.query(
    `${projection} AND r.id = $6`,
    [...viewParams(actor, scope), request],
  );
  if (!row) throw new NotFoundException('Reschedule request not found.');
  return row;
}
async function releaseDue(
  manager: EntityManager,
  company: string,
  task: string,
  assignment?: string,
) {
  const rows: { id: string }[] = await manager.query(
    `WITH released AS (UPDATE public.task_reschedule_requests r
     SET stage = 'REACTIVATED', released_at = ${releaseTime}, revision = r.revision + 1
     FROM public.task_assignments a JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
     WHERE r.company_id = $1 AND r.task_id = $2 AND ($3::uuid IS NULL OR r.assignment_id = $3)
       AND a.company_id = r.company_id AND a.task_id = r.task_id AND a.id = r.assignment_id
       AND a.unassigned_at IS NULL AND t.deleted_at IS NULL AND ${elapsed}
     RETURNING r.id, r.company_id, r.assignment_id, r.approved_date
     ), deadlines AS (UPDATE public.task_assignments a SET rescheduled_due_at =
       (released.approved_date + TIME '23:59:59') AT TIME ZONE 'Asia/Kolkata'
     FROM released WHERE a.company_id = released.company_id AND a.id = released.assignment_id RETURNING released.id) SELECT id FROM deadlines`,
    [company, task, assignment ?? null],
  );
  return rows.length;
}

@Injectable()
export class TaskRescheduleService {
  constructor(private readonly core: CoreService) {}

  async create(
    auth: string,
    company: string,
    taskId: string,
    assignmentId: string,
    value: unknown,
  ) {
    const actor = await this.core.actor(auth);
    if (actor.role !== 'EMPLOYEE' && actor.role !== 'SUPERVISOR')
      throw new ForbiddenException();
    const body = input(value, ['requestedDate', 'reason', 'idempotencyKey']);
    const date = parseDailyUpdateDate(body.requestedDate);
    if (!date) throw new BadRequestException('Enter the requested date.');
    const reason = taskText(body.reason, 2000);
    const key = id(body.idempotencyKey);
    const task = id(taskId),
      assignment = id(assignmentId);
    return this.core.scoped(actor, company, false, async (manager, scope) => {
      await requireStorage(manager);
      await manager.query(
        'SELECT id FROM public.companies WHERE id = $1 FOR SHARE',
        [scope.companyId],
      );
      await lockHierarchyCompany(manager, scope.companyId);
      await lockTask(manager, scope.companyId, task);
      const [target]: {
        departments: string[];
        status: string;
        future: boolean;
        reviewable: boolean;
      }[] = await manager.query(
        `SELECT a.status, ($8::date > ${today}) AS future,
          ${availableRescheduleReviewer('a', 't')} AS reviewable,
          ARRAY(SELECT d.id FROM public.departments d WHERE d.company_id = t.company_id AND d.is_active AND
            (d.id = t.department_id OR (t.department_id IS NULL AND EXISTS (
              SELECT 1 FROM public.employee_departments p WHERE p.company_id = d.company_id
                AND p.employee_id = a.employee_id AND p.department_id = d.id))) ORDER BY d.id) AS departments
         FROM public.task_assignments a JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
         LEFT JOIN public.temporary_employees te ON te.company_id = a.company_id AND te.id = a.temporary_employee_id
         LEFT JOIN public.temporary_reporting_responsibilities resp ON resp.company_id = a.company_id AND resp.assignment_id = a.id
         WHERE a.company_id = $1 AND a.task_id = $2 AND a.id = $3 AND a.unassigned_at IS NULL AND t.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM public.company_memberships m JOIN public.users u ON u.id = m.user_id AND u.role = m.role
             JOIN public.employees member ON member.company_id = m.company_id AND member.id = m.employee_id AND member.is_active
             WHERE m.company_id = a.company_id AND m.user_id = $4 AND m.role::text = $5 AND m.employee_id = $6
               AND m.is_active AND u.is_active AND u.auth_version = $9)
           AND (($5::text = 'EMPLOYEE' AND ${employeeTaskDepartmentAccess('t', '$6')}
             AND (a.employee_id = $6 OR (te.is_active AND te.department_id = t.department_id AND resp.collector_employee_id = $6)))
           OR ($5::text = 'SUPERVISOR' AND te.is_active AND te.department_id = t.department_id AND t.department_id = ANY($7::uuid[])
             AND resp.collector_employee_id IS NULL AND ${temporaryAssignmentSupervisor('a', 't', { includeTemporaryHandoff: true })} = $4))
         FOR UPDATE OF a`,
        [
          scope.companyId,
          task,
          assignment,
          actor.id,
          actor.role,
          scope.employeeId,
          scope.supervisorDepartmentIds ?? [],
          date,
          actor.auth_version,
        ],
      );
      if (!target)
        throw new NotFoundException('Eligible assignment not found.');
      const [prior] = await manager.query(
        `SELECT id, (task_id = $4 AND assignment_id = $5 AND requested_date = $6::date AND reason = $7) AS matches
         FROM public.task_reschedule_requests WHERE company_id = $1 AND requester_user_id = $2 AND create_key = $3`,
        [scope.companyId, actor.id, key, task, assignment, date, reason],
      );
      if (prior) {
        if (!prior.matches)
          throw new ConflictException(
            'Idempotency key already used with different details.',
          );
        return present(
          await getRequest(manager, actor, scope, prior.id),
          actor,
        );
      }
      if (!target.future)
        throw new BadRequestException('Choose a future Kolkata date.');
      if (target.status !== 'IN_PROGRESS')
        throw new ConflictException(
          'Only in-progress assignments can be rescheduled.',
        );
      if (!target.departments.length)
        throw new ConflictException(
          'A department is required to route this request.',
        );
      if (!target.reviewable)
        throw new ConflictException(
          'No active Supervisor can review this assignment.',
        );
      if (actor.role === 'EMPLOYEE')
        await lockEmployeeDay(manager, {
          companyId: scope.companyId,
          employeeId: scope.employeeId!,
        });
      await releaseDue(manager, scope.companyId, task, assignment);
      const [created] = await manager.query(
        `INSERT INTO public.task_reschedule_requests
         (company_id, task_id, assignment_id, requester_user_id, department_id, routing_department_ids, requested_date, reason, create_key)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE $7::date > (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date
         ON CONFLICT (company_id, assignment_id) WHERE released_at IS NULL DO NOTHING RETURNING id`,
        [
          scope.companyId,
          task,
          assignment,
          actor.id,
          target.departments.length === 1 ? target.departments[0] : null,
          target.departments,
          date,
          reason,
          key,
        ],
      );
      if (!created)
        throw new ConflictException(
          'An open request exists or the requested date is no longer in the future.',
        );
      return present(
        await getRequest(manager, actor, scope, created.id),
        actor,
      );
    });
  }

  async list(auth: string, company: string, query: ListQuery = {}) {
    const actor = await this.core.actor(auth);
    const page = readPagination(query) ?? { page: 1, perPage: 25 };
    const kind = query.scope ?? (query.stage ? 'all' : 'open');
    if (
      !['open', 'history', 'all'].includes(kind) ||
      (query.stage !== undefined &&
        !stages.includes(query.stage as RescheduleStage))
    )
      throw new BadRequestException('Choose a valid reschedule filter.');
    return this.core.scoped(actor, company, false, async (manager, scope) => {
      await requireStorage(manager);
      const result = await databasePage<RequestRow>(
        manager,
        `SELECT v.* FROM (${projection}) v
        WHERE ($6::text IS NULL OR v.stage = $6)
          AND ($7 = 'all' OR ($7 = 'open' AND v."releasedAt" IS NULL AND v.actionable)
            OR ($7 = 'history' AND v."releasedAt" IS NOT NULL))`,
        [...viewParams(actor, scope), query.stage ?? null, kind],
        '"frozenAt" DESC, id',
        page,
      );
      return {
        ...result,
        items: result.items.map((row) => present(row, actor)),
      };
    });
  }

  async decide(
    auth: string,
    company: string,
    requestId: string,
    value: unknown,
  ) {
    const actor = await this.core.actor(auth);
    if (actor.role === 'EMPLOYEE') throw new ForbiddenException();
    const request = id(requestId);
    const body = input(value, [
      'action',
      'message',
      'revision',
      'idempotencyKey',
    ]);
    const action = body.action as RescheduleAction;
    if (!['APPROVE', 'REJECT', 'REPLY'].includes(action))
      throw new BadRequestException('Choose a valid decision.');
    if (action === 'APPROVE' && body.message !== undefined)
      throw new BadRequestException('Approval does not take a message.');
    const message = action === 'APPROVE' ? null : taskText(body.message, 2000);
    if (!Number.isSafeInteger(body.revision) || Number(body.revision) < 1)
      throw new BadRequestException('Supply the current revision.');
    const revision = Number(body.revision);
    const key = id(body.idempotencyKey);
    return this.core.scoped(actor, company, false, async (manager, scope) => {
      await requireStorage(manager);
      await manager.query(
        'SELECT id FROM public.companies WHERE id = $1 FOR SHARE',
        [scope.companyId],
      );
      await lockHierarchyCompany(manager, scope.companyId);
      const candidate = await getRequest(manager, actor, scope, request);
      await lockTask(manager, scope.companyId, candidate.taskId);
      const current = await getRequest(manager, actor, scope, request);
      const [prior] = await manager.query(
        `SELECT request_id = $4 AND prior_revision = $5 AND action = $6
          AND message IS NOT DISTINCT FROM $7::text AS matches FROM public.task_reschedule_decisions
         WHERE company_id = $1 AND actor_user_id = $2 AND decision_key = $3`,
        [scope.companyId, actor.id, key, request, revision, action, message],
      );
      if (prior) {
        if (!prior.matches)
          throw new ConflictException(
            'Idempotency key already used with different details.',
          );
        return present(current, actor);
      }
      if (current.revision !== revision || !current.actionable)
        throw new ConflictException('The request changed. Refresh it.');
      if (!actions(current, actor).includes(action))
        throw new ConflictException(
          'This decision is unavailable at the current stage.',
        );
      const admin = actor.role === 'ADMIN';
      const next: RescheduleStage = admin
        ? action === 'APPROVE'
          ? 'APPROVED_FROZEN'
          : 'AWAITING_SUPERVISOR_REPLY'
        : action === 'APPROVE'
          ? 'PENDING_ADMIN'
          : action === 'REPLY'
            ? 'RETURNED_TO_EMPLOYEE'
            : 'SUPERVISOR_REJECTED';
      const notice =
        message === null ? null : admin ? 'ADMIN_RETURN' : 'SUPERVISOR_MESSAGE';
      const recipient =
        notice === null
          ? null
          : admin
            ? current.supervisorUserId
            : current.requesterUserId;
      if (notice && !recipient)
        throw new ConflictException('The notice recipient is unavailable.');
      if (notice) {
        const [deliverable] = await manager.query(
          `SELECT m.user_id AS recipient FROM public.task_reschedule_requests r ${requesterJoins}
           JOIN public.company_memberships m ON m.company_id = r.company_id AND m.user_id = $3 AND m.is_active
           JOIN public.users u ON u.id = m.user_id AND u.role = m.role AND u.is_active
           JOIN public.employees member ON member.company_id = m.company_id AND member.id = m.employee_id AND member.is_active
           JOIN public.companies c ON c.id = m.company_id AND c.is_active
           WHERE r.company_id = $1 AND r.id = $2 AND (
             CASE WHEN $4 = 'ADMIN_RETURN' THEN
               m.role = 'SUPERVISOR' AND m.user_id = r.supervisor_user_id
               AND (${supervisorAccess('m.employee_id', currentDepartments('m'))})
             ELSE m.user_id = r.requester_user_id AND CASE m.role
               WHEN 'EMPLOYEE' THEN ${employeeTaskDepartmentAccess('t', 'm.employee_id')} AND
                 (a.employee_id = m.employee_id OR (te.is_active AND te.department_id = t.department_id AND resp.collector_employee_id = m.employee_id))
               WHEN 'SUPERVISOR' THEN te.is_active AND te.department_id = t.department_id AND resp.collector_employee_id IS NULL AND
                 (${supervisorAccess('m.employee_id', currentDepartments('m'))}) AND
                 ${temporaryAssignmentSupervisor('a', 't', { includeTemporaryHandoff: true })} = m.user_id ELSE false END END
           ) FOR SHARE OF m,u,member`,
          [scope.companyId, request, recipient, notice],
        );
        if (!deliverable)
          throw new ConflictException(
            'The notice recipient is no longer authorized for this assignment.',
          );
      }
      // Persist the addressed message before making the assignment actionable in this transaction.
      await manager.query(
        `INSERT INTO public.task_reschedule_decisions
        (company_id,request_id,actor_user_id,decision_key,prior_revision,action,message,notice_kind,recipient_user_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          scope.companyId,
          request,
          actor.id,
          key,
          revision,
          action,
          message,
          notice,
          recipient,
        ],
      );
      const roleChanges = admin
        ? `admin_user_id = $5, admin_decided_at = clock_timestamp(), admin_decision = $6,
          admin_message = $7, approved_date = CASE WHEN $6 = 'APPROVE' THEN requested_date END`
        : action === 'REPLY'
          ? `supervisor_message = $7, supervisor_replied_at = clock_timestamp()`
          : `supervisor_user_id = $5, supervisor_decided_at = clock_timestamp(), supervisor_decision = $6, supervisor_message = $7`;
      const [updated] = await manager.query(
        `WITH changed AS (UPDATE public.task_reschedule_requests r SET stage = $4, revision = revision + 1,
          released_at = CASE WHEN $4 IN ('RETURNED_TO_EMPLOYEE','SUPERVISOR_REJECTED') THEN clock_timestamp() END,
          ${roleChanges}
          WHERE company_id = $1 AND id = $2 AND revision = $3 AND stage = $8 AND released_at IS NULL
            AND $5::uuid IS NOT NULL AND $6::text IS NOT NULL RETURNING id)
         SELECT id FROM changed`,
        [
          scope.companyId,
          request,
          revision,
          next,
          actor.id,
          action,
          message,
          current.stage,
        ],
      );
      if (!updated)
        throw new ConflictException('Another reviewer decided this request.');
      if (next === 'APPROVED_FROZEN') {
        await manager.query(
          `UPDATE public.task_assignments a SET rescheduled_due_at =
            (r.approved_date + TIME '23:59:59') AT TIME ZONE 'Asia/Kolkata'
          FROM public.task_reschedule_requests r WHERE r.company_id = $1 AND r.id = $2
            AND a.company_id = r.company_id AND a.task_id = r.task_id AND a.id = r.assignment_id`,
          [scope.companyId, request],
        );
        await releaseDue(
          manager,
          scope.companyId,
          current.taskId,
          current.assignmentId,
        );
      }
      return present(await getRequest(manager, actor, scope, request), actor);
    });
  }

  async inbox(auth: string) {
    const actor = await this.core.actor(auth);
    const db = await this.core.db();
    return db.transaction(async (manager) => {
      if (!(await reschedulesAvailable(manager)))
        return { unread: 0, latestChangeId: null, previews: [] };
      const [inbox] = await manager.query<
        {
          unread: number;
          latestChangeId: string | null;
          previews: {
            id: string;
            companyId: string;
            requestId: string;
            taskId: string;
            assignmentId: string;
            taskTitle: string;
            createdAt: string;
            kind: 'ADMIN_RETURN' | 'SUPERVISOR_MESSAGE';
            message: string;
            action: RescheduleAction;
          }[];
        }[]
      >(
        `WITH visible AS (${this.notices()}), previews AS (
           SELECT id,"companyId","requestId","taskId","assignmentId","taskTitle",kind,action,message,"createdAt"
           FROM visible WHERE read_at IS NULL ORDER BY "createdAt" DESC,id DESC LIMIT 5
         ) SELECT (SELECT count(*)::int FROM visible WHERE read_at IS NULL) AS unread,
           (SELECT id FROM visible ORDER BY "createdAt" DESC,id DESC LIMIT 1) AS "latestChangeId",
           COALESCE((SELECT jsonb_agg(previews ORDER BY "createdAt" DESC,id DESC) FROM previews),'[]') AS previews`,
        [actor.id, actor.role, actor.auth_version],
      );
      return {
        ...inbox,
        previews: inbox.previews.map(({ action, ...notice }) => ({
          ...notice,
          message: formatNotificationMessage(
            notice.kind,
            notice.message,
            action,
          ),
        })),
      };
    });
  }

  private notices() {
    // Recheck the recipient's current company membership, department and reporting responsibility at read time.
    const viewerDepartments = currentDepartments('m');
    const currentAccess = requestAccess(
      'm.user_id',
      'm.role',
      'm.employee_id',
      viewerDepartments,
    );
    return `SELECT n.id,n.company_id AS "companyId",r.id AS "requestId",r.task_id AS "taskId",
       r.assignment_id AS "assignmentId",t.title AS "taskTitle",n.notice_kind AS kind,n.action,n.message,
       n.created_at AS "createdAt",n.read_at
       FROM public.task_reschedule_decisions n
       JOIN public.task_reschedule_requests r ON r.company_id = n.company_id AND r.id = n.request_id
       ${requesterJoins}
       JOIN public.company_memberships m ON m.company_id = n.company_id AND m.user_id = n.recipient_user_id
       JOIN public.users u ON u.id = m.user_id AND u.role = m.role AND u.is_active AND u.auth_version = $3
       JOIN public.companies c ON c.id = m.company_id AND c.is_active
       JOIN public.employees member ON member.company_id = m.company_id AND member.id = m.employee_id AND member.is_active
       WHERE n.recipient_user_id = $1 AND m.role = $2 AND m.is_active
         AND (n.notice_kind <> 'ADMIN_RETURN' OR (m.role = 'SUPERVISOR' AND r.supervisor_user_id = m.user_id))
         AND (${currentAccess})`;
  }

  async markRead(auth: string, company: string, noticeId: string) {
    const actor = await this.core.actor(auth);
    const notice = id(noticeId);
    return this.core.scoped(actor, company, false, async (manager, scope) => {
      await requireStorage(manager);
      const [result] = await manager.query(
        `WITH visible AS (${this.notices()} AND n.company_id = $4 AND n.id = $5),
        ack AS (UPDATE public.task_reschedule_decisions n SET read_at = COALESCE(n.read_at,clock_timestamp())
          FROM visible WHERE n.company_id = visible."companyId" AND n.id = visible.id RETURNING n.id)
        SELECT id FROM ack`,
        [actor.id, actor.role, actor.auth_version, scope.companyId, notice],
      );
      if (!result) throw new NotFoundException('Reschedule notice not found.');
      return result;
    });
  }

  async runDue() {
    const db = await this.core.db();
    let count = 0;
    // Lock tasks in the same order as interactive writes. SKIP LOCKED permits independent workers.
    for (;;) {
      const released = await db.transaction(async (manager) => {
        if (!(await reschedulesAvailable(manager))) return 0;
        const candidates: { company: string; task: string }[] =
          await manager.query(
            `SELECT t.company_id AS company,t.id AS task FROM public.tasks t
           WHERE t.deleted_at IS NULL AND EXISTS (SELECT 1 FROM public.task_reschedule_requests r
             JOIN public.task_assignments a ON a.company_id = r.company_id AND a.id = r.assignment_id AND a.unassigned_at IS NULL
             WHERE r.company_id = t.company_id AND r.task_id = t.id AND ${elapsed})
           ORDER BY t.company_id,t.id LIMIT 50 FOR UPDATE OF t SKIP LOCKED`,
          );
        let processed = 0;
        for (const { company, task } of candidates)
          processed += await releaseDue(manager, company, task);
        return processed;
      });
      if (!released) return count;
      count += released;
    }
  }
}
