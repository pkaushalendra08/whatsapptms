import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { id, type Actor, type WorkScope } from '../core/core.service';
import { supervisedEmployee } from '../core/supervisor-scope';
import type { completionPhoto } from './completion-photo';
import { dailyDraftsAvailable } from './task-daily-draft';
import {
  lockEmployeeDay,
  lockHierarchyCompany,
  parseDailyUpdateDate,
} from './task-daily-update';
import {
  validatedProgressPhoto,
  type ProgressPhoto,
} from './task-progress-photo';
import { requireTaskBody, taskText } from './task-validation';
import { unfrozenAssignment } from './task-reschedule-visibility';
import {
  employeeReworkEvent,
  employeeTaskDepartmentAccess,
  forwardingHistoryFrom,
  temporaryForwardingHistoryFrom,
} from './task-visibility';

type Context = {
  manager: EntityManager;
  actor: Actor;
  scope: WorkScope;
  reportingAvailable?: boolean;
  reschedulesAvailable?: boolean;
  dailyDraftsAvailable?: boolean;
};
type Target = { itemId: string; revision: number };
type Rejection = Target & { remark: string };
type ReviewStage =
  | 'WAITING'
  | 'SUPERVISOR_REVIEW'
  | 'ADMIN_REVIEW'
  | 'EMPLOYEE_REWORK'
  | 'SUPERVISOR_REWORK'
  | 'SUPERSEDED';

type ReviewItem = {
  id: string;
  taskId: string;
  title: string;
  assignmentId: string;
  employeeId: string;
  employeeUserId: string;
  employeeName: string;
  temporaryEmployeeId?: string | null;
  temporaryEmployeeName?: string | null;
  localDate: string;
  progressUpdateId: string;
  note: string;
  hasPhoto: boolean;
  photoWebViewLink?: string | null;
  progressKind: 'PROGRESS' | 'COMPLETED';
  recordedAt: Date;
  supervisorUserId: string | null;
  adminUserId: string | null;
  supervisorReportId: string | null;
  stage: ReviewStage;
  revision: number;
  active: boolean;
  events: ReviewEvent[];
};

type ReviewEventType =
  | 'SUPERVISOR_UPDATE'
  | 'SUPERVISOR_REJECTED'
  | 'SUPERVISOR_APPROVED'
  | 'SUPERVISOR_REPORT_SUBMITTED'
  | 'ADMIN_REJECTED'
  | 'RETURNED_TO_SUPERVISOR';

type ReviewEvent = {
  id: string;
  type: ReviewEventType | 'EMPLOYEE_UPDATE_RECEIVED' | 'REVIEW_SUPERSEDED';
  actorRole: Actor['role'];
  actorUserId: string;
  actorName?: string | null;
  hasPhoto?: boolean;
  message: string | null;
  occurredAt: string;
  taskId: string | null;
  itemId: string | null;
  stage: ReviewStage | null;
  revision: number | null;
};

type SupervisorReport = {
  id: string;
  localDate: string;
  submittedAt: Date;
  latestSubmittedAt?: Date;
  decisions: ReviewEvent[];
};

type RetainedTask = {
  taskId: string;
  assignmentId: string;
  title: string;
  message: string | null;
  hasProgressToday?: boolean;
};

type FollowUpAssignment = {
  taskId: string;
  assignmentId: string;
  retained: boolean;
  forwardedAssignmentIds: string[];
  itemId: string | null;
};

type SubmittedSupervisorUpdate = {
  id: string;
  taskId: string;
  assignmentId: string;
  message: string;
  submittedAt: Date;
  localDate: string;
  reportId: string;
  progressUpdateId?: string | null;
  temporaryEmployeeId?: string | null;
  temporaryEmployeeName?: string | null;
  hasPhoto?: boolean;
  progressKind?: 'PROGRESS' | 'COMPLETED' | 'INCOMPLETE';
};

type Reviewed = {
  taskId: string | null;
  assignmentId: string | null;
  itemId?: string;
  stage?: ReviewStage;
  recipient?: string | null;
  message?: string;
  reportId?: string;
  revision?: number;
  localDate?: string;
};

type ReviewResponse = {
  items: ReviewItem[];
  retainedTask?: RetainedTask;
  report?: SupervisorReport | null;
};

function supervisorPlacement(departments: string, employee: string) {
  return `CASE WHEN t.department_id IS NOT NULL THEN t.department_id = ANY(${departments}::uuid[])
    ELSE NOT EXISTS (
      SELECT 1 FROM public.task_assignments other
      JOIN public.employees person ON person.company_id = other.company_id AND person.id = other.employee_id
      WHERE other.company_id = t.company_id AND other.task_id = t.id AND other.unassigned_at IS NULL
        AND other.employee_id <> ${employee}::uuid
        AND NOT (${supervisedEmployee('person', departments)})
    ) END`;
}

const eventJson = `jsonb_build_object(
  'id', h.id, 'type', h.event_type, 'actorRole', h.actor_role,
  'actorUserId', h.actor_user_id, 'message', h.message, 'occurredAt', h.occurred_at,
  'stage', h.stage, 'revision', h.item_revision, 'reportId', h.supervisor_report_id,
  'taskId', h.task_id, 'assignmentId', h.assignment_id, 'itemId', h.item_id
)`;

export async function hierarchyAvailable(manager: EntityManager) {
  const [schema]: { hierarchyAvailable: boolean }[] = await manager.query(
    `SELECT to_regclass('public.task_hierarchy_items') IS NOT NULL AS "hierarchyAvailable"`,
  );
  return schema?.hierarchyAvailable === true;
}

async function temporaryReportingAvailable(context: Context) {
  if (context.reportingAvailable !== undefined)
    return context.reportingAvailable;
  const [schema]: {
    reporting: boolean;
    reschedules: boolean;
    drafts: boolean;
  }[] = await context.manager.query(
    `SELECT to_regclass('public.temporary_reporting_submissions') IS NOT NULL AS reporting,
       to_regclass('public.task_reschedule_requests') IS NOT NULL AS reschedules,
       ${dailyDraftsAvailable} AS drafts`,
  );
  context.reschedulesAvailable = schema?.reschedules === true;
  context.dailyDraftsAvailable = schema?.drafts === true;
  context.reportingAvailable = schema?.reporting === true;
  return context.reportingAvailable;
}

// Both the submitting employee and the original reviewers are frozen on this exact piece of evidence.
const delegatedReviewJoins = `LEFT JOIN public.temporary_reporting_submissions submission
  ON submission.company_id = i.company_id AND submission.task_id = i.task_id
    AND submission.assignment_id = i.assignment_id AND submission.progress_update_id = i.progress_update_id
    AND submission.hierarchy_item_id = i.id AND submission.submitted_by_user_id = i.employee_user_id
  LEFT JOIN public.temporary_reporting_responsibilities responsibility
    ON responsibility.company_id = submission.company_id AND responsibility.task_id = submission.task_id
    AND responsibility.assignment_id = submission.assignment_id
    AND responsibility.supervisor_user_id = i.supervisor_user_id AND responsibility.admin_user_id = i.admin_user_id`;

export async function supervisorUpdatePhotoAvailable(manager: EntityManager) {
  const [schema]: { photoAvailable: boolean }[] = await manager.query(
    `SELECT EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute
       WHERE attrelid = to_regclass('public.task_hierarchy_events')
         AND attname = 'photo_mime' AND attnum > 0 AND NOT attisdropped
     ) AS "photoAvailable"`,
  );
  return schema?.photoAvailable === true;
}

export function hierarchyInput(value: unknown) {
  requireTaskBody(value);
  return value as Record<string, unknown>;
}

function targetOf(body: Record<string, unknown>): Target {
  const revision = body.revision;
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision > 2147483647
  ) {
    throw new BadRequestException('Choose a valid review revision.');
  }
  return { itemId: id(body.itemId), revision };
}

export function rejectionTargets(
  body: Record<string, unknown>,
  bulk: boolean,
): Rejection[] {
  if (!bulk)
    return [{ ...targetOf(body), remark: taskText(body.remark, 2000) }];

  if (
    !Array.isArray(body.items) ||
    body.items.length === 0 ||
    body.items.length > 100
  ) {
    throw new BadRequestException('Choose between 1 and 100 review items.');
  }
  const common =
    body.commonRemark === undefined
      ? undefined
      : taskText(body.commonRemark, 2000);
  const targets = body.items.map((input) => {
    const item = hierarchyInput(input);
    if (common !== undefined && item.remark !== undefined)
      throw new BadRequestException(
        'Use a common remark or individual remarks.',
      );
    return { ...targetOf(item), remark: common ?? taskText(item.remark, 2000) };
  });
  if (new Set(targets.map(({ itemId }) => itemId)).size !== targets.length)
    throw new BadRequestException('Choose each review item only once.');
  return targets.sort((a, b) => a.itemId.localeCompare(b.itemId));
}

async function currentDate(manager: EntityManager) {
  const [row]: { localDate: string }[] = await manager.query(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS "localDate"`,
  );
  return row.localDate;
}

export async function readHierarchyItems(
  context: Context,
  itemIds?: string[],
  date?: string,
  {
    includeSuperseded = false,
    includePhotoLinks = false,
    includeSupervisorUpdates = false,
    excludeDeleted = false,
  }: {
    includeSuperseded?: boolean;
    includePhotoLinks?: boolean;
    includeSupervisorUpdates?: boolean;
    excludeDeleted?: boolean;
  } = {},
): Promise<ReviewItem[]> {
  const { manager, actor, scope } = context;
  const reporting = await temporaryReportingAvailable(context);
  const participant = reporting
    ? 'COALESCE(a.employee_id, responsibility.collector_employee_id)'
    : 'a.employee_id';
  const directAdmin = `(i.admin_user_id IS NOT NULL AND i.admin_user_id = a.assigned_by_user_id
    AND i.supervisor_user_id IS NULL AND i.supervisor_report_id IS NULL)`;
  const photoLink =
    includePhotoLinks && actor.role === 'SUPERVISOR'
      ? 'CASE WHEN p.photo_drive_file_id IS NOT NULL THEN p.photo_drive_web_view_link END AS "photoWebViewLink",'
      : '';
  const supervisorDetails =
    includeSupervisorUpdates && actor.role !== 'EMPLOYEE';
  const photoAvailable =
    supervisorDetails && (await supervisorUpdatePhotoAvailable(manager));
  const itemEventJson = supervisorDetails
    ? `${eventJson} || CASE WHEN h.event_type = 'SUPERVISOR_UPDATE' AND h.actor_role = 'SUPERVISOR' THEN jsonb_build_object(
        'actorName', (
          SELECT COALESCE(CASE WHEN author.is_shared_team_account THEN person.name END, author.display_name)
          FROM public.users author
          JOIN public.company_memberships member ON member.company_id = h.company_id AND member.user_id = author.id
          LEFT JOIN public.employees person ON person.company_id = member.company_id AND person.id = member.employee_id
          WHERE author.id = h.actor_user_id
        )${photoAvailable ? ", 'hasPhoto', h.photo_mime IS NOT NULL" : ''}
      ) ELSE '{}'::jsonb END`
    : eventJson;
  const rows: ReviewItem[] = await manager.query(
    `SELECT i.id, i.task_id AS "taskId", t.title, i.assignment_id AS "assignmentId",
       e.id AS "employeeId", i.employee_user_id AS "employeeUserId",
       ${
         reporting
           ? `a.temporary_employee_id AS "temporaryEmployeeId",
         CASE WHEN a.temporary_employee_id IS NOT NULL THEN p.employee_name END AS "temporaryEmployeeName",
         CASE WHEN a.temporary_employee_id IS NOT NULL THEN e.name ELSE COALESCE(p.employee_name, e.name) END`
           : 'COALESCE(p.employee_name, e.name)'
       } AS "employeeName",
       to_char(i.local_date, 'YYYY-MM-DD') AS "localDate",
       i.progress_update_id AS "progressUpdateId", p.note,
       (p.photo_drive_file_id IS NOT NULL OR p.photo_bytes IS NOT NULL) AS "hasPhoto",
       ${photoLink}
       p.kind::text AS "progressKind", p.recorded_at AS "recordedAt",
       i.supervisor_user_id AS "supervisorUserId", i.admin_user_id AS "adminUserId",
       i.supervisor_report_id AS "supervisorReportId",
       CASE WHEN $4 = 'EMPLOYEE' AND i.stage = 'SUPERVISOR_REWORK' THEN 'ADMIN_REVIEW' ELSE i.stage END AS stage,
       i.revision, a.unassigned_at IS NULL AS active, COALESCE(history.events, '[]'::jsonb) AS events
     FROM public.task_hierarchy_items i
     JOIN public.tasks t ON t.company_id = i.company_id AND t.id = i.task_id
     JOIN public.task_assignments a ON a.company_id = i.company_id AND a.id = i.assignment_id
     ${reporting ? delegatedReviewJoins : ''}
     JOIN public.employees e ON e.company_id = a.company_id AND e.id = ${participant}
     JOIN public.task_progress_updates p ON p.company_id = i.company_id AND p.id = i.progress_update_id
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(${itemEventJson} ORDER BY h.occurred_at, h.item_revision NULLS FIRST, h.id) AS events
       FROM public.task_hierarchy_events h WHERE h.company_id = i.company_id AND h.item_id = i.id
         AND ($4 <> 'EMPLOYEE' OR h.actor_role = 'EMPLOYEE' OR
           (${employeeReworkEvent('h')} AND h.recipient_user_id = $3))
     ) history ON true
     WHERE i.company_id = $1 AND ($6::uuid[] IS NULL OR i.id = ANY($6))
        ${excludeDeleted ? "AND to_jsonb(t)->>'deleted_at' IS NULL" : ''}
       AND ($7::date IS NULL OR i.local_date = $7)
       AND CASE $4
         WHEN 'EMPLOYEE' THEN i.employee_user_id = $3 AND e.id = $2
           AND a.unassigned_at IS NULL AND ${employeeTaskDepartmentAccess('t', '$2')}
         WHEN 'SUPERVISOR' THEN i.stage <> 'WAITING' AND ($8::boolean OR i.stage <> 'SUPERSEDED')
           AND NOT ${directAdmin}
           AND (i.supervisor_user_id = $3 OR i.supervisor_user_id IS NULL)
           AND (${supervisorPlacement('$5', '$2')})
           AND CASE WHEN p.department_id IS NOT NULL THEN p.department_id = ANY($5::uuid[])
             ELSE ${supervisedEmployee('e', '$5')} END
         WHEN 'ADMIN' THEN
           (i.stage IN ('ADMIN_REVIEW', 'SUPERVISOR_REWORK')
             AND i.supervisor_report_id IS NOT NULL AND (i.admin_user_id IS NULL OR i.admin_user_id = $3))
           OR (${directAdmin} AND i.admin_user_id = $3 AND (
             i.stage IN ('ADMIN_REVIEW', 'EMPLOYEE_REWORK') OR ($8::boolean AND i.stage = 'SUPERSEDED')
           ))
         ELSE false END
     ORDER BY i.local_date DESC, i.created_at DESC, i.id`,
    [
      scope.companyId,
      scope.employeeId,
      actor.id,
      actor.role,
      scope.supervisorDepartmentIds ?? null,
      itemIds ?? null,
      date ?? null,
      includeSuperseded,
    ],
  );
  return rows.map(({ temporaryEmployeeId, temporaryEmployeeName, ...item }) =>
    temporaryEmployeeId
      ? { ...item, temporaryEmployeeId, temporaryEmployeeName }
      : item,
  );
}

// Bound to the author's exact assignment, including a saved update carried into today.
const pendingRetainedProgress = `EXISTS (
  SELECT 1 FROM public.task_progress_updates p
  WHERE p.company_id = a.company_id AND p.assignment_id = a.id
    AND p.recorded_by_user_id = $3 AND p.daily_draft
)`;

async function readRetainedTasks(
  context: Context,
  date: string,
  {
    includeProgressToday = false,
    followUpIds,
  }: { includeProgressToday?: boolean; followUpIds?: string[] } = {},
): Promise<RetainedTask[]> {
  if (followUpIds?.length === 0) return [];
  const { manager, actor, scope } = context;
  await temporaryReportingAvailable(context);
  const drafts = context.dailyDraftsAvailable;
  // Older Supervisor Done updates could omit a note and are terminal on their assignment.
  // Their progress and completion timestamps were captured in separate statements.
  const progressToday = includeProgressToday || followUpIds;
  const progressJoin = progressToday
    ? `LEFT JOIN LATERAL (
       SELECT p.id, p.note${drafts ? ', p.daily_draft, p.recorded_at' : ''} FROM public.task_progress_updates p
       WHERE p.company_id = a.company_id AND p.assignment_id = a.id
         AND p.recorded_by_user_id = $3 AND p.source = 'WEB'
         AND p.recorded_at < ($4::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
         AND (${drafts ? 'p.daily_draft OR ' : ''}(
           p.kind IN ('PROGRESS', 'COMPLETED')
           AND p.recorded_at >= $4::date::timestamp AT TIME ZONE 'Asia/Kolkata'
           AND (p.note ~ '[^[:space:]]' OR (
             p.kind = 'COMPLETED' AND a.status = 'COMPLETED' AND p.recorded_at <= a.completed_at
             AND a.completed_at < ($4::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
           ))
         ))
       ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1
     ) progress ON true`
    : '';
  return manager.query(
    `SELECT t.id AS "taskId", a.id AS "assignmentId", t.title,
       ${followUpIds ? `COALESCE(${drafts ? 'CASE WHEN progress.daily_draft AND progress.recorded_at > note.occurred_at THEN progress.note END, ' : ''}note.message, progress.note) AS message` : 'note.message'}
       ${progressToday ? ', progress.id IS NOT NULL AS "hasProgressToday"' : ''}
     FROM public.task_assignments a
     JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
     LEFT JOIN LATERAL (
       SELECT h.message, h.occurred_at FROM public.task_hierarchy_events h
       WHERE h.company_id = a.company_id AND h.assignment_id = a.id AND h.item_id IS NULL
         AND h.actor_user_id = $3 AND h.event_type = 'SUPERVISOR_UPDATE' AND h.local_date = $4::date
       ORDER BY h.occurred_at DESC, h.id DESC LIMIT 1
     ) note ON true
     ${progressJoin}
     WHERE a.company_id = $1 AND a.employee_id = $2 AND a.unassigned_at IS NULL
       AND (t.department_id IS NULL OR t.department_id = ANY($5::uuid[])${drafts ? ` OR ${pendingRetainedProgress}` : ''})
       AND a.started_at < ($4::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
       AND (a.completed_at IS NULL OR a.completed_at >= $4::date::timestamp AT TIME ZONE 'Asia/Kolkata')
       ${followUpIds ? 'AND a.id = ANY($6::uuid[])' : ''}
     ORDER BY t.id`,
    [
      scope.companyId,
      scope.employeeId,
      actor.id,
      date,
      scope.supervisorDepartmentIds ?? [],
      ...(followUpIds ? [followUpIds] : []),
    ],
  );
}

async function readFollowUpAssignments(
  context: Context,
  reportId: string,
  assignmentIds?: string[],
): Promise<FollowUpAssignment[]> {
  const { manager, actor, scope } = context;
  const [schema]: { temporaryAvailable: boolean }[] = await manager.query(
    `SELECT to_regclass('public.temporary_employees') IS NOT NULL AS "temporaryAvailable"`,
  );
  const reporting = await temporaryReportingAvailable(context);
  const actionableRecipient = context.reschedulesAvailable
    ? `AND ${unfrozenAssignment('recipient')}`
    : '';
  const temporaryHandoff = schema?.temporaryAvailable
    ? `OR EXISTS (
       SELECT 1 ${temporaryForwardingHistoryFrom('a.company_id', 'a.task_id')}
         AND source.id = a.id AND recipient.unassigned_at IS NULL ${actionableRecipient}
     )`
    : '';
  // Compare against the original submission and account for later submissions by exact
  // assignment. A task that commits while a follow-up is submitted stays eligible.
  return manager.query(
    `SELECT a.task_id AS "taskId", a.id AS "assignmentId", a.unassigned_at IS NULL AS retained,
       COALESCE(forwarded.ids, ARRAY[]::uuid[]) AS "forwardedAssignmentIds", NULL::uuid AS "itemId"
     FROM public.supervisor_task_reports r
     JOIN public.task_assignments a ON a.company_id = r.company_id AND a.employee_id = $2
     JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
     LEFT JOIN public.company_memberships issuer ON issuer.company_id = a.company_id
       AND issuer.user_id = a.assigned_by_user_id AND issuer.role = 'ADMIN'
     LEFT JOIN LATERAL (
       SELECT array_agg(DISTINCT recipient.id) AS ids ${forwardingHistoryFrom('a.company_id', 'a.task_id')}
         AND source.id = a.id AND recipient.unassigned_at IS NULL ${actionableRecipient}
     ) forwarded ON true
     WHERE r.company_id = $1 AND r.id = $4 AND r.supervisor_user_id = $3
       AND a.assigned_at < (r.local_date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
       AND to_jsonb(t)->>'deleted_at' IS NULL
       AND ($6::uuid[] IS NULL OR a.id = ANY($6))
       AND ((issuer.user_id IS NOT NULL AND a.assigned_at > r.submitted_at AND (${supervisorPlacement('$5', '$2')})
       AND (a.unassigned_at IS NULL OR forwarded.ids IS NOT NULL ${temporaryHandoff})
       AND NOT EXISTS (
         SELECT 1 FROM public.task_hierarchy_events h
         WHERE h.company_id = a.company_id AND h.task_id = a.task_id AND h.assignment_id = a.id
           AND h.supervisor_report_id = r.id AND h.event_type = 'SUPERVISOR_REPORT_SUBMITTED' AND h.item_id IS NULL
       ))${context.dailyDraftsAvailable ? ` OR (a.unassigned_at IS NULL AND ${pendingRetainedProgress})` : ''})
     ${
       reporting
         ? `UNION ALL
       SELECT i.task_id, i.assignment_id, false, ARRAY[]::uuid[], i.id
       FROM public.supervisor_task_reports r
       JOIN public.temporary_reporting_submissions submitted ON submitted.company_id = r.company_id
         AND submitted.submitted_at > r.submitted_at
       JOIN public.task_hierarchy_items i ON i.company_id = submitted.company_id AND i.id = submitted.hierarchy_item_id
         AND i.assignment_id = submitted.assignment_id AND i.progress_update_id = submitted.progress_update_id
       JOIN public.task_assignments a ON a.company_id = i.company_id AND a.id = i.assignment_id AND a.unassigned_at IS NULL
       JOIN public.tasks t ON t.company_id = i.company_id AND t.id = i.task_id
       WHERE r.company_id = $1 AND r.id = $4 AND r.supervisor_user_id = $3
         AND i.supervisor_user_id = $3 AND i.local_date = r.local_date
         AND i.stage IN ('SUPERVISOR_REVIEW','EMPLOYEE_REWORK')
         AND ($6::uuid[] IS NULL OR a.id = ANY($6))
         AND to_jsonb(t)->>'deleted_at' IS NULL AND (${supervisorPlacement('$5', '$2')})
         AND NOT EXISTS (
           SELECT 1 FROM public.task_hierarchy_events h WHERE h.company_id = i.company_id AND h.item_id = i.id
             AND h.supervisor_report_id = r.id AND h.event_type = 'SUPERVISOR_REPORT_SUBMITTED'
         )`
         : ''
     }
     ORDER BY "taskId", "assignmentId"`,
    [
      scope.companyId,
      scope.employeeId,
      actor.id,
      reportId,
      scope.supervisorDepartmentIds ?? [],
      assignmentIds ?? null,
    ],
  );
}

function retainedFollowUpIds(assignments: FollowUpAssignment[]) {
  return assignments
    .filter(({ retained }) => retained)
    .map(({ assignmentId }) => assignmentId);
}

type SelfEvidence = {
  taskId: string;
  assignmentId: string;
  progressUpdateId: string;
  note: string | null;
};

async function readSelfEvidence(
  context: Context,
  date: string,
  assignmentIds?: string[],
): Promise<SelfEvidence[]> {
  if (
    assignmentIds?.length === 0 ||
    !(await temporaryReportingAvailable(context))
  )
    return [];
  const { manager, actor, scope } = context;
  return manager.query(
    `SELECT a.task_id AS "taskId", a.id AS "assignmentId", progress.id AS "progressUpdateId", progress.note
     FROM public.temporary_reporting_responsibilities responsibility
     JOIN public.task_assignments a ON a.company_id = responsibility.company_id AND a.task_id = responsibility.task_id
       AND a.id = responsibility.assignment_id AND a.assigned_by_user_id = responsibility.supervisor_user_id
       AND a.temporary_employee_id IS NOT NULL AND a.unassigned_at IS NULL
     JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
     JOIN public.temporary_employees worker ON worker.company_id = a.company_id AND worker.id = a.temporary_employee_id
       AND worker.department_id = t.department_id
     JOIN LATERAL (
       SELECT p.id, p.note FROM public.task_progress_updates p
       WHERE p.company_id = a.company_id AND p.assignment_id = a.id AND p.recorded_by_user_id = $2
         AND p.source = 'WEB' AND p.kind IN ('PROGRESS', 'COMPLETED', 'INCOMPLETE')
         AND p.recorded_at >= responsibility.changed_at
         AND (p.recorded_at >= $3::date::timestamp AT TIME ZONE 'Asia/Kolkata'
           OR (a.status = 'COMPLETED' AND p.kind = 'COMPLETED' AND p.recorded_at <= a.completed_at))
         AND p.recorded_at < ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
       ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1
     ) progress ON true
     WHERE responsibility.company_id = $1 AND responsibility.supervisor_user_id = $2
       ${context.reschedulesAvailable ? `AND ${unfrozenAssignment('a')}` : ''}
       AND responsibility.collector_employee_id IS NULL AND to_jsonb(t)->>'deleted_at' IS NULL
       AND t.department_id = ANY($4::uuid[]) AND ($5::uuid[] IS NULL OR a.id = ANY($5))
       AND NOT EXISTS (
         SELECT 1 FROM public.temporary_reporting_submissions submitted
         JOIN public.supervisor_task_reports r ON r.company_id = submitted.company_id AND r.id = submitted.supervisor_report_id
         WHERE submitted.company_id = a.company_id AND submitted.assignment_id = a.id
           AND (submitted.progress_update_id = progress.id OR r.local_date = $3::date)
       )
     ORDER BY a.task_id, a.id`,
    [
      scope.companyId,
      actor.id,
      date,
      scope.supervisorDepartmentIds ?? [],
      assignmentIds ?? null,
    ],
  );
}

async function readReport(
  context: Context,
  date: string,
): Promise<SupervisorReport | null> {
  const { manager, actor, scope } = context;
  const reporting = await temporaryReportingAvailable(context);
  const [report]: (Omit<SupervisorReport, 'latestSubmittedAt'> & {
    latestSubmittedAt: Date | null;
  })[] = await manager.query(
    `SELECT r.id, to_char(r.local_date, 'YYYY-MM-DD') AS "localDate", r.submitted_at AS "submittedAt",
       (SELECT CASE WHEN count(*) > 1 THEN max(h.occurred_at) END
         FROM public.task_hierarchy_events h
         WHERE h.company_id = r.company_id AND h.supervisor_report_id = r.id
           AND h.actor_user_id = r.supervisor_user_id AND h.task_id IS NULL
           AND h.event_type = 'SUPERVISOR_REPORT_SUBMITTED') AS "latestSubmittedAt",
       COALESCE((SELECT jsonb_agg(${eventJson} ORDER BY h.occurred_at, h.id)
         FROM public.task_hierarchy_events h
         WHERE h.company_id = r.company_id AND h.supervisor_report_id = r.id
           AND h.event_type IN ('SUPERVISOR_APPROVED', 'SUPERVISOR_REPORT_SUBMITTED')
           AND EXISTS (
             SELECT 1 FROM public.tasks t WHERE t.company_id = h.company_id AND t.id = h.task_id
               AND (${supervisorPlacement('$4', '$5')})
           )
           AND (h.item_id IS NULL OR EXISTS (
             SELECT 1 FROM public.task_hierarchy_items i
             JOIN public.task_progress_updates p ON p.company_id = i.company_id AND p.id = i.progress_update_id
             JOIN public.task_assignments a ON a.company_id = i.company_id AND a.id = i.assignment_id
             ${reporting ? delegatedReviewJoins : ''}
             JOIN public.employees e ON e.company_id = a.company_id AND
               e.id = ${reporting ? 'COALESCE(a.employee_id, responsibility.collector_employee_id)' : 'a.employee_id'}
             WHERE i.company_id = h.company_id AND i.id = h.item_id
               AND CASE WHEN p.department_id IS NOT NULL THEN p.department_id = ANY($4::uuid[])
                 ELSE ${supervisedEmployee('e', '$4')} END
           ))), '[]'::jsonb) AS decisions
     FROM public.supervisor_task_reports r
     WHERE r.company_id = $1 AND r.supervisor_user_id = $2 AND r.local_date = $3::date`,
    [
      scope.companyId,
      actor.id,
      date,
      scope.supervisorDepartmentIds ?? [],
      scope.employeeId,
    ],
  );
  if (!report) return null;
  const { latestSubmittedAt, ...original } = report;
  return latestSubmittedAt ? { ...original, latestSubmittedAt } : original;
}

async function readSubmittedSupervisorUpdates(
  context: Context,
  date: string | null,
): Promise<SubmittedSupervisorUpdate[]> {
  const { manager, actor, scope } = context;
  const reporting = await temporaryReportingAvailable(context);
  const rows: (SubmittedSupervisorUpdate & {
    evidence?: Partial<SubmittedSupervisorUpdate>;
  })[] = await manager.query(
    `SELECT h.id, h.task_id AS "taskId", h.assignment_id AS "assignmentId",
       h.message, CASE WHEN EXISTS (
         SELECT 1 FROM public.task_hierarchy_events marker WHERE marker.company_id = r.company_id
           AND marker.supervisor_report_id = r.id AND marker.task_id IS NULL
           AND marker.event_type = 'SUPERVISOR_REPORT_SUBMITTED' AND marker.occurred_at <= h.occurred_at
         OFFSET 1
       ) THEN h.occurred_at ELSE r.submitted_at END AS "submittedAt",
       to_char(r.local_date, 'YYYY-MM-DD') AS "localDate",
       r.id AS "reportId", NULL::jsonb AS evidence
     FROM public.task_hierarchy_events h
     JOIN public.supervisor_task_reports r ON r.company_id = h.company_id AND r.id = h.supervisor_report_id
       AND r.supervisor_user_id = h.actor_user_id
     JOIN public.task_assignments a ON a.company_id = h.company_id AND a.task_id = h.task_id
       AND a.id = h.assignment_id
     JOIN public.tasks t ON t.company_id = h.company_id AND t.id = h.task_id
     WHERE h.company_id = $1 AND a.assigned_by_user_id = $2 AND ($3::date IS NULL OR r.local_date = $3)
       AND to_jsonb(t)->>'deleted_at' IS NULL
       AND h.event_type = 'SUPERVISOR_REPORT_SUBMITTED' AND h.actor_role = 'SUPERVISOR'
       AND h.item_id IS NULL AND h.message IS NOT NULL
     ${
       reporting
         ? `UNION ALL
       SELECT p.id, a.task_id, a.id, p.note, submission.submitted_at,
         to_char(r.local_date, 'YYYY-MM-DD'), r.id, jsonb_build_object(
           'progressUpdateId', p.id, 'progressKind', p.kind,
           'temporaryEmployeeId', a.temporary_employee_id, 'temporaryEmployeeName', p.employee_name,
           'hasPhoto', p.photo_drive_file_id IS NOT NULL OR p.photo_bytes IS NOT NULL)
       FROM public.temporary_reporting_submissions submission
       JOIN public.temporary_reporting_responsibilities responsibility ON responsibility.company_id = submission.company_id
         AND responsibility.assignment_id = submission.assignment_id AND responsibility.supervisor_user_id = submission.submitted_by_user_id
       JOIN public.supervisor_task_reports r ON r.company_id = submission.company_id AND r.id = submission.supervisor_report_id
         AND r.supervisor_user_id = submission.submitted_by_user_id
       JOIN public.task_assignments a ON a.company_id = submission.company_id AND a.task_id = submission.task_id AND a.id = submission.assignment_id
       JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
       JOIN public.task_progress_updates p ON p.company_id = a.company_id AND p.assignment_id = a.id AND p.id = submission.progress_update_id
       WHERE submission.company_id = $1 AND responsibility.admin_user_id = $2 AND ($3::date IS NULL OR r.local_date = $3)
         AND to_jsonb(t)->>'deleted_at' IS NULL`
         : ''
     }
     ORDER BY "submittedAt" DESC, id`,
    [scope.companyId, actor.id, date],
  );
  return rows.map(({ evidence, ...update }) => ({ ...update, ...evidence }));
}

export async function readHierarchy(context: Context, requestedDate: unknown) {
  const date = parseDailyUpdateDate(requestedDate);
  const today = await currentDate(context.manager);
  if (date && date > today)
    throw new BadRequestException('Choose today or a past date.');
  const items = await readHierarchyItems(
    context,
    undefined,
    date ?? undefined,
    {
      includePhotoLinks: true,
      includeSupervisorUpdates: true,
      excludeDeleted: true,
    },
  );
  const supervisor = context.actor.role === 'SUPERVISOR';
  const report = supervisor ? await readReport(context, date ?? today) : null;
  const followUp =
    report && (!date || date === today)
      ? await readFollowUpAssignments(context, report.id)
      : [];
  const pendingSelf =
    report && (!date || date === today)
      ? await readSelfEvidence(context, today)
      : [];
  const retainedTasks = supervisor
    ? await readRetainedTasks(context, date ?? today, {
        includeProgressToday: !date || date === today,
        followUpIds: report ? retainedFollowUpIds(followUp) : undefined,
      })
    : [];
  if (context.actor.role === 'ADMIN') {
    const submittedSupervisorUpdates = await readSubmittedSupervisorUpdates(
      context,
      date,
    );
    return { items, retainedTasks, report, submittedSupervisorUpdates };
  }
  return {
    items,
    retainedTasks,
    report,
    ...(followUp.length || pendingSelf.length
      ? { reportFollowUpPending: true }
      : {}),
  };
}

async function appendEvent(
  { actor, manager, scope }: Context,
  type: ReviewEventType,
  entry: Reviewed,
  photo?: ProgressPhoto | null,
) {
  await manager.query(
    `INSERT INTO public.task_hierarchy_events (
       company_id, task_id, assignment_id, item_id, actor_user_id, actor_role,
       event_type, stage, recipient_user_id, message, supervisor_report_id, item_revision, local_date${photo ? ', photo_bytes, photo_mime' : ''}
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13${photo ? ', $14, $15' : ''})`,
    [
      scope.companyId,
      entry.taskId,
      entry.assignmentId,
      entry.itemId ?? null,
      actor.id,
      actor.role,
      type,
      entry.stage ?? null,
      entry.recipient ?? null,
      entry.message ?? null,
      entry.reportId ?? null,
      entry.revision ?? null,
      entry.localDate ?? null,
      ...(photo ? [photo.bytes, photo.mime] : []),
    ],
  );
}

async function verifyReplay(context: Context, response: ReviewResponse) {
  if (response.items.length) {
    const ids = response.items.map(({ id }) => id);
    if (
      (
        await readHierarchyItems(context, ids, undefined, {
          includeSuperseded: true,
        })
      ).length !== ids.length
    )
      throw new NotFoundException('Review item not found.');
  }
  if (response.retainedTask) {
    const date = await currentDate(context.manager);
    const retained = await readRetainedTasks(context, date);
    if (
      !retained.some(
        ({ assignmentId }) =>
          assignmentId === response.retainedTask?.assignmentId,
      )
    )
      throw new NotFoundException('Retained task not found.');
  }
  if (response.report) {
    const report = await readReport(context, response.report.localDate);
    const decisions = new Set(report?.decisions.map(({ id }) => id));
    if (
      !report ||
      report.id !== response.report.id ||
      response.report.decisions.some(({ id }) => !decisions.has(id))
    )
      throw new NotFoundException('Supervisor report not found.');
  }
}

async function withReviewRequest<T extends ReviewResponse>(
  context: Context,
  operation: string,
  requestKey: string,
  input: unknown,
  run: () => Promise<T>,
): Promise<T> {
  const { manager, actor, scope } = context;
  if (!(await hierarchyAvailable(manager)))
    throw new ServiceUnavailableException('Task review is not available yet.');
  if (actor.role === 'ADMIN') {
    await manager.query(
      'SELECT id FROM public.companies WHERE id = $1 FOR SHARE',
      [scope.companyId],
    );
  }
  await lockHierarchyCompany(manager, scope.companyId);
  const [member]: { id: string }[] = await manager.query(
    `SELECT u.id FROM public.users u
     JOIN public.company_memberships m ON m.user_id = u.id AND m.role = u.role
     WHERE m.company_id = $1 AND u.id = $2 AND u.role = $3 AND u.auth_version = $4
       AND u.is_active AND m.is_active FOR SHARE OF u, m`,
    [scope.companyId, actor.id, actor.role, actor.auth_version],
  );
  if (!member) throw new ForbiddenException();
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(input))
    .digest('hex');
  const key = [scope.companyId, actor.id, requestKey];
  const [existing]: { operation: string; fingerprint: string; response: T }[] =
    await manager.query(
      `SELECT operation, fingerprint, response FROM public.task_hierarchy_requests
     WHERE company_id = $1 AND actor_user_id = $2 AND request_key = $3`,
      key,
    );
  if (existing) {
    if (
      existing.operation !== operation ||
      existing.fingerprint !== fingerprint
    )
      throw new ConflictException(
        'This request key was used for a different review action.',
      );
    await verifyReplay(context, existing.response);
    return existing.response;
  }
  const response = await run();
  await manager.query(
    `INSERT INTO public.task_hierarchy_requests (company_id, actor_user_id, request_key, operation, fingerprint, response)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [...key, operation, fingerprint, JSON.stringify(response)],
  );
  return response;
}

async function lockTasks({ manager, scope }: Context, taskIds: string[]) {
  if (taskIds.length === 0) return;
  await manager.query(
    `SELECT id FROM public.tasks WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
    [scope.companyId, taskIds],
  );
}

async function lockTargets(
  context: Context,
  targets: Target[],
  allowedStages: readonly ReviewStage[],
) {
  const ids = targets.map(({ itemId }) => itemId);
  const before = await readHierarchyItems(context, ids);
  if (before.length !== ids.length)
    throw new NotFoundException('Review item not found.');
  await lockTasks(
    context,
    before.map(({ taskId }) => taskId),
  );
  const items = new Map(
    (await readHierarchyItems(context, ids)).map((item) => [item.id, item]),
  );
  return targets.map(({ itemId, revision }) => {
    const item = items.get(itemId);
    if (!item) throw new NotFoundException('Review item not found.');
    if (
      !item.active ||
      item.revision !== revision ||
      !allowedStages.includes(item.stage)
    )
      throw new ConflictException(
        'This review item changed. Refresh and try again.',
      );
    return item;
  });
}

async function setStage(
  { manager, scope }: Context,
  item: ReviewItem,
  stage: ReviewStage,
  supervisorUserId: string | null,
  reportId?: string,
) {
  const [changed]: { revision: number }[] = await manager.query(
    `WITH changed AS (
       UPDATE public.task_hierarchy_items
       SET stage = $3, revision = revision + 1, supervisor_user_id = $5,
           supervisor_report_id = COALESCE($6::uuid, supervisor_report_id), updated_at = clock_timestamp()
       WHERE company_id = $1 AND id = $2 AND revision = $4 RETURNING revision
     ) SELECT revision FROM changed`,
    [
      scope.companyId,
      item.id,
      stage,
      item.revision,
      supervisorUserId,
      reportId ?? null,
    ],
  );
  if (!changed)
    throw new ConflictException(
      'This review item changed. Refresh and try again.',
    );
  return changed.revision;
}

function itemEvent(
  item: ReviewItem,
  stage: ReviewStage,
  revision: number,
): Reviewed {
  return {
    taskId: item.taskId,
    assignmentId: item.assignmentId,
    itemId: item.id,
    localDate: item.localDate,
    stage,
    revision,
  };
}

export async function addHierarchyUpdate(
  context: Context,
  input: unknown,
  upload?: Parameters<typeof completionPhoto>[0],
) {
  if (context.actor.role !== 'SUPERVISOR') throw new ForbiddenException();
  const body = hierarchyInput(input);
  const requestKey = id(body.requestKey);
  const message = taskText(body.message, 2000);
  if ((body.itemId === undefined) === (body.taskId === undefined))
    throw new BadRequestException('Choose one review item or retained task.');
  const photo = validatedProgressPhoto(upload);
  if (photo && body.itemId === undefined)
    throw new BadRequestException('Choose a review item for the photo.');
  if (body.itemId !== undefined) {
    const target = targetOf(
      photo &&
        typeof body.revision === 'string' &&
        /^[1-9]\d*$/.test(body.revision)
        ? { ...body, revision: Number(body.revision) }
        : body,
    );
    const photoFingerprint = photo
      ? { mime: photo.mime, sha256: photo.sha256 }
      : undefined;
    return withReviewRequest(
      context,
      'supervisor-update',
      requestKey,
      {
        ...target,
        message,
        ...(photoFingerprint ? { photo: photoFingerprint } : {}),
      },
      async () => {
        const [item] = await lockTargets(
          context,
          [target],
          ['SUPERVISOR_REVIEW', 'SUPERVISOR_REWORK'],
        );
        if (photo && !(await supervisorUpdatePhotoAvailable(context.manager)))
          throw new ServiceUnavailableException(
            'Supervisor update photos are not available yet.',
          );
        const revision = await setStage(
          context,
          item,
          item.stage,
          context.actor.id,
        );
        await appendEvent(
          context,
          'SUPERVISOR_UPDATE',
          { ...itemEvent(item, item.stage, revision), message },
          photo,
        );
        return {
          items: await readHierarchyItems(context, [item.id], undefined, {
            includeSupervisorUpdates: true,
          }),
        };
      },
    );
  }
  const taskId = id(body.taskId);
  return withReviewRequest(
    context,
    'retained-update',
    requestKey,
    { taskId, message },
    async () => {
      await lockTasks(context, [taskId]);
      const date = await currentDate(context.manager);
      const task = (await readRetainedTasks(context, date)).find(
        (candidate) => candidate.taskId === taskId,
      );
      if (!task) throw new NotFoundException('Retained task not found.');
      const report = await readReport(context, date);
      if (
        report &&
        !(
          await readFollowUpAssignments(context, report.id, [task.assignmentId])
        ).length
      )
        throw new ConflictException(
          'Today’s Supervisor report is already submitted.',
        );
      await appendEvent(context, 'SUPERVISOR_UPDATE', {
        taskId,
        assignmentId: task.assignmentId,
        message,
        localDate: date,
      });
      return { items: [], retainedTask: { ...task, message } };
    },
  );
}

export async function rejectHierarchyItems(
  context: Context,
  input: unknown,
  bulk: boolean,
  rollup: (taskId: string) => Promise<void>,
) {
  const { manager, actor, scope } = context;
  if (actor.role !== 'SUPERVISOR' && actor.role !== 'ADMIN')
    throw new ForbiddenException();
  const body = hierarchyInput(input);
  const requestKey = id(body.requestKey);
  const targets = rejectionTargets(body, bulk);
  return withReviewRequest(context, 'reject', requestKey, targets, async () => {
    const supervisor = actor.role === 'SUPERVISOR';
    const items = await lockTargets(context, targets, [
      supervisor ? 'SUPERVISOR_REVIEW' : 'ADMIN_REVIEW',
    ]);
    const employeeRework = items.filter(
      (item) => supervisor || item.supervisorReportId === null,
    );
    const employeeItemIds = new Set(employeeRework.map(({ id }) => id));
    if (employeeRework.length) {
      const assignmentIds = employeeRework.map(
        ({ assignmentId }) => assignmentId,
      );
      await manager.query(
        `SELECT id FROM public.task_assignments WHERE company_id = $1 AND id = ANY($2::uuid[])
          ORDER BY id FOR UPDATE`,
        [scope.companyId, assignmentIds],
      );
      const employees = [
        ...new Set(employeeRework.map(({ employeeId }) => employeeId)),
      ].sort();
      for (const employeeId of employees) {
        await lockEmployeeDay(manager, {
          companyId: scope.companyId,
          employeeId,
        });
      }
    }
    const reopened = new Set<string>();
    for (const [index, item] of items.entries()) {
      const reopensEmployee = employeeItemIds.has(item.id);
      const supervisorUserId = supervisor ? actor.id : item.supervisorUserId;
      if (!reopensEmployee && !supervisorUserId)
        throw new ConflictException('This item has no responsible Supervisor.');
      const stage = reopensEmployee ? 'EMPLOYEE_REWORK' : 'SUPERVISOR_REWORK';
      const revision = await setStage(context, item, stage, supervisorUserId);
      const entry = {
        ...itemEvent(item, stage, revision),
        recipient: reopensEmployee ? item.employeeUserId : supervisorUserId,
        message: targets[index].remark,
        reportId: item.supervisorReportId ?? undefined,
      };
      await appendEvent(
        context,
        supervisor ? 'SUPERVISOR_REJECTED' : 'ADMIN_REJECTED',
        entry,
      );
      if (reopensEmployee) {
        await manager.query(
          `UPDATE public.task_assignments SET status = 'IN_PROGRESS', completed_at = NULL, updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND unassigned_at IS NULL`,
          [scope.companyId, item.assignmentId],
        );
        reopened.add(item.taskId);
      } else {
        await appendEvent(context, 'RETURNED_TO_SUPERVISOR', {
          ...entry,
          message: undefined,
        });
      }
    }
    for (const taskId of reopened) await rollup(taskId);
    return {
      items: await readHierarchyItems(
        context,
        items.map(({ id }) => id),
      ),
    };
  });
}

function canIncludeInSupervisorReport(item: ReviewItem, date: string) {
  if (!item.active || item.localDate > date) return false;
  if (item.stage === 'SUPERVISOR_REVIEW') return true;
  if (item.stage !== 'SUPERVISOR_REWORK') return false;

  const lastReturnIndex = item.events.reduce(
    (previous, event, index) =>
      event.type === 'ADMIN_REJECTED' &&
      event.actorRole === 'ADMIN' &&
      event.stage === 'SUPERVISOR_REWORK'
        ? index
        : previous,
    -1,
  );
  if (lastReturnIndex === -1) return false;
  const lastReturn = item.events[lastReturnIndex];

  // Earlier writes could omit event revisions. The database sorts recorded
  // events in timestamp order, so a different timestamp still proves order.
  return item.events
    .slice(lastReturnIndex + 1)
    .some(
      (event) =>
        event.type === 'SUPERVISOR_UPDATE' &&
        event.actorRole === 'SUPERVISOR' &&
        event.stage === 'SUPERVISOR_REWORK' &&
        event.actorUserId === item.supervisorUserId &&
        Boolean(event.message) &&
        (event.revision !== null && lastReturn.revision !== null
          ? event.revision > lastReturn.revision
          : event.occurredAt !== lastReturn.occurredAt),
    );
}

async function replayReport(context: Context, report: SupervisorReport) {
  const approvedIds = report.decisions.flatMap(({ type, itemId }) =>
    type === 'SUPERVISOR_APPROVED' && itemId ? [itemId] : [],
  );
  const items = await readHierarchyItems(context, approvedIds, undefined, {
    includeSuperseded: true,
  });
  return { report, items };
}

export async function submitHierarchyReport(
  context: Context,
  input: unknown,
  rollup: (taskId: string) => Promise<void>,
) {
  const { manager, actor, scope } = context;
  if (actor.role !== 'SUPERVISOR') throw new ForbiddenException();
  const body = hierarchyInput(input);
  const requestKey = id(body.requestKey);
  const requestedDate = parseDailyUpdateDate(body.localDate);
  return withReviewRequest(
    context,
    'supervisor-report',
    requestKey,
    { localDate: requestedDate },
    async () => {
      const today = await currentDate(manager);
      const date = requestedDate ?? today;
      const previous = await readReport(context, date);
      const initialFollowUp =
        previous && date === today
          ? await readFollowUpAssignments(context, previous.id)
          : [];
      const initialSelf =
        date === today ? await readSelfEvidence(context, date) : [];
      if (previous && !initialFollowUp.length && !initialSelf.length)
        return replayReport(context, previous);
      if (date !== today)
        throw new ConflictException(
          'Submit the report for the current Kolkata day.',
        );
      const visible = previous ? [] : await readHierarchyItems(context);
      const initial = visible.filter((item) =>
        canIncludeInSupervisorReport(item, date),
      );
      const rejected = visible.filter(
        ({ stage }) => stage === 'EMPLOYEE_REWORK',
      );
      const initialRetained = previous
        ? []
        : await readRetainedTasks(context, date);
      await lockTasks(
        context,
        [
          ...initial,
          ...initialRetained,
          ...rejected,
          ...initialFollowUp,
          ...initialSelf,
        ].map(({ taskId }) => taskId),
      );
      if ((await currentDate(manager)) !== date)
        throw new ConflictException(
          'The daily cycle has changed. Review today’s tasks.',
        );
      const followUp = previous
        ? await readFollowUpAssignments(
            context,
            previous.id,
            initialFollowUp.map(({ assignmentId }) => assignmentId),
          )
        : [];
      const self = await readSelfEvidence(
        context,
        date,
        initialSelf.map(({ assignmentId }) => assignmentId),
      );
      if (previous && !followUp.length && !self.length)
        return replayReport(context, previous);
      const followUpIds = retainedFollowUpIds(followUp);
      const locked = new Set(
        initialRetained.map(({ assignmentId }) => assignmentId),
      );
      const currentRetained = await readRetainedTasks(context, date, {
        followUpIds: previous ? followUpIds : undefined,
      });
      const retained = currentRetained.filter(
        ({ message }) => previous || Boolean(message?.trim()),
      );
      if (previous) {
        if (
          retained.length !== followUpIds.length ||
          retained.some(
            ({ message, hasProgressToday }) =>
              !message?.trim() && !hasProgressToday,
          )
        )
          throw new ConflictException(
            'Update all newly assigned tasks before submitting the report.',
          );
      } else if (
        currentRetained.some(({ assignmentId }) => !locked.has(assignmentId))
      ) {
        throw new ConflictException(
          'A retained task changed. Refresh and submit the report again.',
        );
      }
      const forwarded = new Set(
        followUp.flatMap(
          ({ forwardedAssignmentIds }) => forwardedAssignmentIds,
        ),
      );
      const delegated = new Set(
        followUp.flatMap(({ itemId }) => (itemId ? [itemId] : [])),
      );
      const reviewed = previous
        ? (
            await readHierarchyItems(
              context,
              forwarded.size ? undefined : [...delegated],
            )
          ).filter(
            ({ assignmentId, id }) =>
              forwarded.has(assignmentId) || delegated.has(id),
          )
        : await readHierarchyItems(
            context,
            initial.map(({ id }) => id),
          );
      const items = reviewed.filter((item) =>
        canIncludeInSupervisorReport(item, date),
      );
      const authorizedRejections = previous
        ? reviewed.filter(({ stage }) => stage === 'EMPLOYEE_REWORK')
        : rejected.length
          ? await readHierarchyItems(
              context,
              rejected.map(({ id }) => id),
            )
          : [];
      const [report]: { id: string }[] = previous
        ? [previous]
        : await manager.query(
            `INSERT INTO public.supervisor_task_reports (company_id, supervisor_user_id, local_date, request_key)
       VALUES ($1, $2, $3, $4) RETURNING id`,
            [scope.companyId, actor.id, date, requestKey],
          );
      if (context.dailyDraftsAvailable && currentRetained.length) {
        // Only the submitted supervisor's retained assignments can change the shared queue.
        const completed: { taskId: string }[] = await manager.query(
          `WITH published AS (
             UPDATE public.task_progress_updates p SET daily_draft = false
             FROM public.task_assignments a
             WHERE a.company_id = $1 AND a.employee_id = $2 AND a.id = ANY($4::uuid[])
               AND a.unassigned_at IS NULL AND p.company_id = a.company_id AND p.assignment_id = a.id
               AND p.recorded_by_user_id = $3 AND p.daily_draft
             RETURNING p.assignment_id, p.kind, p.recorded_at
           ), completed AS (
             SELECT assignment_id, max(recorded_at) AS completed_at FROM published
             WHERE kind = 'COMPLETED' GROUP BY assignment_id
           ), changed AS (
             UPDATE public.task_assignments a SET status = 'COMPLETED', completed_at = c.completed_at,
               updated_at = clock_timestamp()
             FROM completed c WHERE a.company_id = $1 AND a.id = c.assignment_id AND a.status = 'IN_PROGRESS'
             RETURNING a.task_id
           ) SELECT DISTINCT task_id AS "taskId" FROM changed`,
          [
            scope.companyId,
            scope.employeeId,
            actor.id,
            currentRetained.map(({ assignmentId }) => assignmentId),
          ],
        );
        for (const { taskId } of completed) await rollup(taskId);
      }
      await appendEvent(context, 'SUPERVISOR_REPORT_SUBMITTED', {
        taskId: null,
        assignmentId: null,
        reportId: report.id,
        localDate: date,
      });
      for (const evidence of self) {
        await manager.query(
          `INSERT INTO public.temporary_reporting_submissions
             (company_id, task_id, assignment_id, progress_update_id, submitted_by_user_id, supervisor_report_id)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            scope.companyId,
            evidence.taskId,
            evidence.assignmentId,
            evidence.progressUpdateId,
            actor.id,
            report.id,
          ],
        );
        await appendEvent(context, 'SUPERVISOR_REPORT_SUBMITTED', {
          taskId: evidence.taskId,
          assignmentId: evidence.assignmentId,
          reportId: report.id,
          localDate: date,
          message: evidence.note ?? undefined,
        });
      }
      for (const item of items) {
        const revision = await setStage(
          context,
          item,
          'ADMIN_REVIEW',
          actor.id,
          report.id,
        );
        await appendEvent(context, 'SUPERVISOR_APPROVED', {
          ...itemEvent(item, 'ADMIN_REVIEW', revision),
          recipient: item.adminUserId,
          reportId: report.id,
        });
      }
      for (const task of retained) {
        await appendEvent(context, 'SUPERVISOR_REPORT_SUBMITTED', {
          taskId: task.taskId,
          assignmentId: task.assignmentId,
          message: task.message ?? undefined,
          reportId: report.id,
          localDate: date,
        });
      }
      for (const task of followUp.filter(
        ({ retained, itemId }) => !retained && !itemId,
      )) {
        await appendEvent(context, 'SUPERVISOR_REPORT_SUBMITTED', {
          taskId: task.taskId,
          assignmentId: task.assignmentId,
          reportId: report.id,
          localDate: date,
        });
      }
      if (authorizedRejections.length) {
        await manager.query(
          `INSERT INTO public.task_hierarchy_events (
             company_id, task_id, assignment_id, item_id, actor_user_id, actor_role,
             event_type, stage, recipient_user_id, message, supervisor_report_id, item_revision, local_date
           )
           SELECT h.company_id, h.task_id, h.assignment_id, h.item_id, h.actor_user_id, h.actor_role,
             'SUPERVISOR_REPORT_SUBMITTED', h.stage, h.recipient_user_id, h.message, $4, h.item_revision, $5
           FROM public.task_hierarchy_events h
           WHERE h.company_id = $1 AND h.actor_user_id = $2 AND h.item_id = ANY($3::uuid[])
             AND h.event_type = 'SUPERVISOR_REJECTED'
             AND (h.occurred_at AT TIME ZONE 'Asia/Kolkata')::date = $5::date`,
          [
            scope.companyId,
            actor.id,
            authorizedRejections.map(({ id }) => id),
            report.id,
            date,
          ],
        );
      }
      return {
        report: await readReport(context, date),
        items: await readHierarchyItems(
          context,
          items.map(({ id }) => id),
        ),
      };
    },
  );
}
