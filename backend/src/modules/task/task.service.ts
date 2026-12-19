import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  StreamableFile,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import {
  CoreService,
  id,
  type Actor,
  type WorkScope,
} from '../core/core.service';
import { supervisedEmployee } from '../core/supervisor-scope';
import { GoogleDriveService } from '../google-drive/google-drive.service';
import { databasePage, readPagination } from '../core/database-page';
import { EmployeeAssignmentNotifications } from '../whatsapp/employee-assignment-notifications.service';
import {
  isWhatsAppNotificationTestMode,
  type RecipientWindowState,
} from '../whatsapp/notification-test-mode';
import { SupervisorAssignmentNotifications } from '../whatsapp/supervisor-assignment-notifications.service';
import { completionPhoto } from './completion-photo';
import { notifyTaskDeletion } from './task-deletion-notifications';
import { notifyTaskAssignments } from './task-assignment-notifications';
import {
  cancelAssignmentReschedules,
  ensureRescheduleRoutingCanChange,
  frozenTemporaryReporters,
  routedRequests,
  verifyFrozenTemporaryReporters,
} from './task-reschedule-retirement';
import { availableRescheduleReviewer } from './task-reschedule-routing';
import {
  effectiveAssignmentDue,
  unfrozenAssignment,
} from './task-reschedule-visibility';
import {
  changeCollector,
  employeeReportingJoin,
  managedReportingAssignment,
  verifyCollector,
} from './task-reporting';
import { notifyReportingChange } from './task-reporting-notifications';
import { temporaryEmployeeTaskPage } from './task-temporary-history';
import { dailyDraftsAvailable } from './task-daily-draft';
import {
  checkOpenEmployeeDay,
  employeeDailySummary,
  hasUnresolvedSupervisorRework,
  hasUnpublishedLateForward,
  lockEmployeeDay,
  lockHierarchyCompany,
  parseDailyUpdateDate,
  submitEmployeeDay,
} from './task-daily-update';
import {
  adminTaskAssignment,
  forwardRecipients,
  readForwardCandidates,
  supervisorForwardingFields,
} from './task-forwarding';
import {
  forwardedTaskAssignments,
  hasForwardedTaskAssignment,
  recordAssignmentChange,
  taskHistoryPage,
  taskHistoryPhoto,
  type HistoryPageQuery,
} from './task-history';
import {
  addHierarchyUpdate,
  hierarchyAvailable,
  readHierarchy,
  readHierarchyItems,
  rejectHierarchyItems,
  supervisorUpdatePhotoAvailable,
  submitHierarchyReport,
} from './task-hierarchy';
import {
  generateTaskReferenceId,
  taskReferenceIdAttempts,
} from './task-reference';
import {
  matchesProgressPhoto,
  photoReservation,
  reservedProgressPhoto,
  reserveProgressPhoto,
  validatedProgressPhoto,
  type ProgressPhoto,
  type ProgressReplay,
  type ProgressSubmission,
} from './task-progress-photo';
import {
  invalidTaskDate,
  requireTaskBody,
  taskImportance,
  taskQueryString,
  taskText,
} from './task-validation';
import {
  employeeReworkEvent,
  employeeTaskDepartmentAccess,
  temporaryAssignmentSupervisor,
  temporaryForwardingHistoryFrom,
} from './task-visibility';

type Input = {
  title?: unknown;
  description?: unknown;
  dueDate?: unknown;
  isImportant?: unknown;
  assignedEmployeeIds?: unknown;
  temporaryEmployeeIds?: unknown;
  targetQuantity?: unknown;
  quantityUnit?: unknown;
  departmentId?: unknown;
  shopId?: unknown;
  status?: unknown;
};
type UpdateInput = Input & {
  removeForwardedAssignmentIds?: unknown;
  reassignEmployeeIds?: unknown;
};
type EnqueueAssignments = (assignments: { id: string }[]) => Promise<void>;
type Filters = {
  page?: string;
  perPage?: string;
  search?: string;
  openOnly?: string;
  employeeTab?: string;
  workType?: string;
  reportPersonId?: string;
  dueDate?: string;
  employeeIds?: string;
  status?: string;
  datePeriod?: string;
  assignee?: string;
  temporaryEmployeeId?: string;
  department?: string;
  supervisor?: string;
  work?: string;
  departmentId?: string;
  shopId?: string;
};
type TaskPlacement = { departmentId: string };
type ActiveAssignment = {
  id: string;
  employee_id: string | null;
  temporary_employee_id?: string | null;
};
type ForwardContext = {
  expectedAssignmentId?: string;
  expectedDepartmentId?: string;
};
type ForwardCandidateQuery = ForwardContext & {
  limit: number;
  offset: number;
  search?: string;
  employeeId?: string;
};
const maxTaskAssignees = 100;
const maxForwardCandidates = 20;
const statuses = ['IN_PROGRESS', 'COMPLETED'];

type ProgressInput = {
  action?: unknown;
  quantityDone?: unknown;
  note?: unknown;
  incompleteReason?: unknown;
  requestKey?: unknown;
  status?: unknown;
};
type TemporaryProgressInput = Omit<ProgressInput, 'quantityDone'>;

type ProgressTarget = {
  dailyDraft?: boolean;
  assignmentId: string;
  departmentId: string | null;
  status: string;
  replay: boolean;
  recordedAt?: string;
  reviewBoundary?: string | null;
  temporaryEmployeeId?: string;
};

type SavedProgressPhoto = {
  fileId: string;
  webViewLink: string;
  mime: string;
  size: number;
  sha256: string;
};

function rejectDirectStatus(body: { status?: unknown }) {
  if (body?.status !== undefined)
    throw new BadRequestException(
      'Use a task progress action to change status.',
    );
}

function incompleteReason(value: unknown) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (
    reason.length > 2000 ||
    (reason.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 3 ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(reason)
  ) {
    throw new BadRequestException(
      'Enter a reason for the incomplete outcome. Use at least three letters or numbers and no more than 2,000 characters.',
    );
  }
  return reason;
}

function progressAction(value: unknown): ProgressSubmission['action'] {
  if (value === 'PROGRESS' || value === 'COMPLETED' || value === 'INCOMPLETE')
    return value;
  throw new BadRequestException('Choose a work action.');
}

function progressReason(action: ProgressSubmission['action'], value: unknown) {
  if (action === 'INCOMPLETE') return incompleteReason(value);
  if (value !== undefined && value !== null && value !== '')
    throw new BadRequestException(
      'An incomplete reason is only used with the Incomplete outcome.',
    );
  return null;
}

function deadline(value: unknown) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.includes('\u0000'))
    throw new BadRequestException('Enter a due date.');
  const calendarDate = /^\d{4}-\d{2}-\d{2}(?=$|[Tt ])/u.exec(value)?.[0];
  const dateOnly = calendarDate === value;
  const parsed = new Date(dateOnly ? value + 'T23:59:59+05:30' : value);
  const calendar = calendarDate ? new Date(calendarDate + 'T00:00:00Z') : null;
  if (
    !Number.isFinite(parsed.valueOf()) ||
    (!dateOnly && !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) ||
    (calendar &&
      (!Number.isFinite(calendar.valueOf()) ||
        calendar.toISOString().slice(0, 10) !== calendarDate))
  )
    throw new BadRequestException('Enter a valid due date.');
  return parsed.toISOString();
}

function assignees(value: unknown, allowEmpty = false) {
  if (
    !Array.isArray(value) ||
    (!allowEmpty && !value.length) ||
    value.length > maxTaskAssignees
  )
    throw new BadRequestException('Choose at least one employee.');
  return [...new Set(value.map(id))];
}

function optionalTaskEditIds(value: unknown, field: string) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxTaskAssignees)
    throw new BadRequestException(
      `${field} must be an array of up to ${maxTaskAssignees} IDs.`,
    );
  return [...new Set(value.map(id))];
}

function checkRosterSize(employeeIds: string[], temporaryIds: string[]) {
  const count = employeeIds.length + temporaryIds.length;
  if (!count) throw new BadRequestException('Choose at least one employee.');
  if (count > maxTaskAssignees)
    throw new BadRequestException(
      `Choose no more than ${maxTaskAssignees} assignees, including forwarded assignees.`,
    );
}

function quantity(value: unknown) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string')
    throw new BadRequestException('Enter a valid quantity.');
  if (!/^\d{1,11}(?:\.\d{1,3})?$/.test(String(value)))
    throw new BadRequestException(
      'Enter a nonnegative quantity with up to three decimal places.',
    );
  return Number(value);
}

function quantityUnit(value: unknown) {
  return value === undefined || value === null || value === ''
    ? null
    : taskText(value, 32);
}

function importanceForWrite(value: unknown, available: boolean) {
  const important = taskImportance(value);
  if (important === true && !available) {
    throw new ServiceUnavailableException(
      'Important tasks are unavailable until the database is updated.',
    );
  }
  return available ? important : undefined;
}

@Injectable()
export class TaskService {
  constructor(
    private readonly core: CoreService,
    private readonly supervisorNotifications?: SupervisorAssignmentNotifications,
    private readonly employeeNotifications?: EmployeeAssignmentNotifications,
    private readonly drive?: GoogleDriveService,
  ) {}

  private async taskSchema(manager: EntityManager) {
    const [column]: {
      importanceAvailable: boolean;
      hierarchyAvailable?: boolean;
      dailyDraftsAvailable?: boolean;
      temporaryAvailable?: boolean;
      deletionAvailable?: boolean;
      reportingAvailable?: boolean;
      reschedulesAvailable?: boolean;
    }[] = await manager.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_catalog.pg_attribute
         WHERE attrelid = 'public.tasks'::regclass
           AND attname = 'is_important' AND attnum > 0 AND NOT attisdropped
       ) AS "importanceAvailable",
       to_regclass('public.task_hierarchy_items') IS NOT NULL AS "hierarchyAvailable",
       ${dailyDraftsAvailable} AS "dailyDraftsAvailable",
       to_regclass('public.temporary_employees') IS NOT NULL AS "temporaryAvailable",
       to_regclass('public.task_deletion_notifications') IS NOT NULL AS "deletionAvailable",
       to_regclass('public.temporary_reporting_responsibilities') IS NOT NULL AS "reportingAvailable",
       to_regclass('public.task_reschedule_requests') IS NOT NULL AS "reschedulesAvailable"`,
    );
    return {
      importanceAvailable: column?.importanceAvailable === true,
      hierarchyAvailable: column?.hierarchyAvailable === true,
      dailyDraftsAvailable: column?.dailyDraftsAvailable === true,
      temporaryAvailable: column?.temporaryAvailable === true,
      deletionAvailable: column?.deletionAvailable === true,
      reportingAvailable: column?.reportingAvailable === true,
      reschedulesAvailable: column?.reschedulesAvailable === true,
    };
  }

  async readTemporaryEmployeeTasks(
    manager: EntityManager,
    scope: WorkScope,
    employeeId: string,
    query: { page?: string; perPage?: string },
  ) {
    const schema = await this.taskSchema(manager);
    return temporaryEmployeeTaskPage(
      manager,
      scope,
      employeeId,
      query,
      schema.reschedulesAvailable,
      schema.dailyDraftsAvailable,
    );
  }

  async reportPeople(authorization: string, companyId: string) {
    const actor = await this.core.actor(authorization);
    if (actor.role !== 'EMPLOYEE') throw new ForbiddenException();
    return this.core.scoped(actor, companyId, false, async (manager, scope) => {
      const schema = await this.taskSchema(manager);
      if (!schema.reportingAvailable) return [];
      const { sql, parameters } = this.readQuery(
        scope,
        {},
        schema,
        undefined,
        false,
        false,
        actor,
      );
      return manager.query(
        `SELECT DISTINCT report."temporaryEmployeeId" AS id, report."temporaryEmployeeName" AS name
         FROM (${sql}) task
         CROSS JOIN LATERAL jsonb_to_recordset(task."reportingAssignments") AS report(
           "temporaryEmployeeId" uuid, "temporaryEmployeeName" text, "hierarchyCompleted" boolean)
         WHERE NOT report."hierarchyCompleted"
         ORDER BY name, id`,
        parameters,
      ) as Promise<{ id: string; name: string }[]>;
    });
  }

  async list(
    authorization: string,
    companyId: string,
    filters: Filters,
    taskId?: string,
  ) {
    const actor = await this.core.actor(authorization);
    if (
      ((filters.employeeTab !== undefined ||
        filters.workType !== undefined ||
        filters.reportPersonId !== undefined) &&
        actor.role !== 'EMPLOYEE') ||
      (filters.temporaryEmployeeId !== undefined && actor.role === 'EMPLOYEE')
    )
      throw new ForbiddenException();
    return this.core.scoped(actor, companyId, false, async (manager, scope) => {
      const pagination = taskId ? undefined : readPagination(filters);
      if (pagination) {
        const { sql, parameters, dueDate } = this.readQuery(
          scope,
          filters,
          await this.taskSchema(manager),
          undefined,
          false,
          true,
          actor,
        );
        const page = databasePage(
          manager,
          sql,
          parameters,
          '"createdAt" DESC, id',
          pagination,
        );
        return dueDate ? page.catch(invalidTaskDate) : page;
      }
      const items = await this.read(
        manager,
        scope,
        filters,
        taskId,
        false,
        actor,
      );
      if (taskId) {
        if (!items[0]) throw new NotFoundException('Task not found.');
        if (actor.role === 'ADMIN') {
          const { active } = await forwardedTaskAssignments(
            manager,
            scope.companyId,
            taskId,
          );
          if (active.length)
            return { ...items[0], forwardedAssignments: active };
        }
        return items[0];
      }
      return items;
    });
  }

  private async read(
    manager: EntityManager,
    scope: WorkScope,
    filters: Filters,
    taskId?: string,
    ownAssignmentOnly = false,
    actor?: Actor,
    schema?: Awaited<ReturnType<TaskService['taskSchema']>>,
  ) {
    const { sql, parameters, dueDate } = this.readQuery(
      scope,
      filters,
      schema ?? (await this.taskSchema(manager)),
      taskId,
      ownAssignmentOnly,
      true,
      actor,
    );
    const rows = manager.query(
      sql + ' ORDER BY t.created_at DESC, t.id',
      parameters,
    );
    return dueDate ? rows.catch(invalidTaskDate) : rows;
  }

  // Internal SQL only: callers must supply a freshly authorized CoreService scope.
  // Reuse the Web visibility rules without changing its defaults or response contract.
  async dashboardReadQuery(
    manager: EntityManager,
    scope: WorkScope,
    work?: 'mine' | 'team',
  ) {
    const schema = await this.taskSchema(manager);
    const query = this.readQuery(
      scope,
      work ? { work } : {},
      schema,
      undefined,
      work === 'mine',
      false,
    );
    return { ...query, reschedulesAvailable: schema.reschedulesAvailable };
  }

  private readQuery(
    scope: WorkScope,
    filters: Filters,
    {
      importanceAvailable,
      hierarchyAvailable,
      temporaryAvailable,
      deletionAvailable,
      reportingAvailable,
      reschedulesAvailable,
      dailyDraftsAvailable: stageDailyUpdates,
    }: Awaited<ReturnType<TaskService['taskSchema']>>,
    taskId?: string,
    ownAssignmentOnly = false,
    includeForwarding = true,
    actor?: Actor,
  ) {
    const departmentId =
      filters.departmentId === undefined ? null : id(filters.departmentId);
    const shopId = filters.shopId === undefined ? null : id(filters.shopId);
    const employeeList = taskQueryString(filters.employeeIds, 'employeeIds');
    const employeeIds = employeeList ? employeeList.split(',').map(id) : null;
    const workType = taskQueryString(filters.workType, 'workType') ?? 'all';
    if (!['all', 'tasks', 'reports'].includes(workType))
      throw new BadRequestException('Choose All, Tasks, or Reports.');
    const reportPersonId =
      filters.reportPersonId === undefined ? null : id(filters.reportPersonId);
    if (workType === 'tasks' && reportPersonId)
      throw new BadRequestException('Choose Reports to filter by a person.');
    const reportsOnly = workType === 'reports' || reportPersonId !== null;
    const search =
      taskQueryString(filters.search, 'search')?.slice(0, 255) ?? '';
    const openOnly = taskQueryString(filters.openOnly, 'openOnly') === 'true';
    const statusFilter = taskQueryString(filters.status, 'status') || null;
    if (statusFilter && !statuses.includes(statusFilter))
      throw new BadRequestException('Invalid task status.');
    const dueDate = taskQueryString(filters.dueDate, 'dueDate') || null;
    if (dueDate) deadline(dueDate);
    const supervisor = scope.supervisorDepartmentIds !== undefined;
    const scopedEmployee = !supervisor && scope.employeeId !== null;
    const showTemporary =
      temporaryAvailable &&
      (includeForwarding || reschedulesAvailable) &&
      !scopedEmployee;
    const temporaryHandoff = (condition: string) => `EXISTS (
       SELECT 1 ${temporaryForwardingHistoryFrom('t.company_id', 't.id')}
       AND recipient.unassigned_at IS NULL ${condition}
    )`;
    const includeTemporaryHandoff = supervisor && showTemporary;
    const temporaryHandoffAccess = includeTemporaryHandoff
      ? ` OR (visibility.within_scope AND visibility.forwarded_temporary_by_me)`
      : '';
    const employeeTab = taskQueryString(filters.employeeTab, 'employeeTab');
    if (employeeTab !== undefined && !['active', 'done'].includes(employeeTab))
      throw new BadRequestException('Choose a valid Employee task tab.');
    const includeDailyTab =
      scopedEmployee && (employeeTab !== undefined || taskId !== undefined);
    const ownDraft = (scopedEmployee || supervisor) && stageDailyUpdates;
    const ownStatus = ownDraft
      ? "CASE WHEN draft.kind = 'COMPLETED' THEN 'COMPLETED'::public.work_status WHEN draft.kind = 'PROGRESS' THEN 'IN_PROGRESS'::public.work_status ELSE x.status END"
      : 'x.status';
    const employeeReportAccess =
      reportingAvailable && actor?.role === 'EMPLOYEE' && !ownAssignmentOnly;
    const reporting = employeeReportAccess && workType !== 'tasks';
    // Daily tab placement follows the assignment, even if another assignee keeps the task open.
    const kolkataDate =
      "(statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date";
    const supplementalUpdate = hierarchyAvailable
      ? `AND NOT EXISTS (
           SELECT 1 FROM public.task_assignments a
           JOIN public.company_memberships member
             ON member.company_id = a.company_id AND member.employee_id = a.employee_id
           WHERE a.company_id = t.company_id AND a.task_id = t.id
             AND a.employee_id = $2 AND a.unassigned_at IS NULL AND member.role = 'EMPLOYEE'
             AND (${hasUnresolvedSupervisorRework('member.user_id', 'r.submitted_at', 'statement_timestamp()')}
               OR ${hasUnpublishedLateForward('r.submitted_at', 'statement_timestamp()')})
         )`
      : '';
    const dailyTab = includeDailyTab
      ? `CROSS JOIN LATERAL (
           SELECT COALESCE(a.status = 'COMPLETED'
             AND (a.completed_at AT TIME ZONE 'Asia/Kolkata')::date = ${kolkataDate}
             AND NOT EXISTS (
               SELECT 1 FROM public.employee_daily_task_submissions r
               WHERE r.company_id = t.company_id AND r.employee_id = $2
                 AND r.local_date = ${kolkataDate}
                 ${supplementalUpdate}
             ), false) AS awaiting_submission
         ) daily_tab`
      : '';
    const approvedCompletion =
      hierarchyAvailable && includeDailyTab
        ? `NOT EXISTS (
          SELECT 1 FROM public.task_hierarchy_items i
          JOIN public.task_assignments reviewed ON reviewed.company_id = i.company_id AND reviewed.id = i.assignment_id
          JOIN public.task_progress_updates evidence ON evidence.company_id = i.company_id AND evidence.id = i.progress_update_id
          WHERE i.company_id = t.company_id AND i.task_id = t.id AND reviewed.employee_id = $2
            AND reviewed.unassigned_at IS NULL
            AND (
              (i.supervisor_report_id IS NOT NULL AND i.stage IN ('ADMIN_REVIEW', 'SUPERVISOR_REWORK'))
              OR (i.stage = 'ADMIN_REVIEW' AND i.supervisor_report_id IS NULL AND i.supervisor_user_id IS NULL
                AND i.admin_user_id = reviewed.assigned_by_user_id AND EXISTS (
                  SELECT 1 FROM public.company_memberships direct_assigner
                  WHERE direct_assigner.company_id = i.company_id AND direct_assigner.user_id = i.admin_user_id
                    AND direct_assigner.role = 'ADMIN'
                ))
            )
            AND evidence.kind = 'COMPLETED' AND evidence.recorded_at = reviewed.completed_at
        )`
        : 'true';
    const ownTabMatch =
      employeeTab === 'active'
        ? "(a.status <> 'COMPLETED' OR daily_tab.awaiting_submission)"
        : employeeTab === 'done'
          ? `(a.status = 'COMPLETED' AND NOT daily_tab.awaiting_submission AND ${approvedCompletion})`
          : '';
    const dailyTabFilter = ownTabMatch
      ? `AND (${ownTabMatch}${reporting ? ' OR reporting.items IS NOT NULL' : ''})`
      : '';
    const department =
      filters.department === undefined
        ? null
        : taskText(filters.department, 80);
    const supervisorId =
      filters.supervisor === undefined ? null : id(filters.supervisor);
    const assignee =
      filters.assignee === undefined ? null : id(filters.assignee);
    const temporaryEmployeeId =
      filters.temporaryEmployeeId === undefined
        ? null
        : id(filters.temporaryEmployeeId);
    const datePeriod =
      taskQueryString(filters.datePeriod, 'datePeriod') ?? null;
    if (
      datePeriod !== null &&
      !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(datePeriod)
    )
      throw new BadRequestException('Choose a valid date period.');
    const work = taskQueryString(filters.work, 'work');
    if (work !== undefined && (!supervisor || !['mine', 'team'].includes(work)))
      throw new BadRequestException('Choose a valid task view.');
    if (
      scope.employeeId !== null &&
      (department !== null || supervisorId !== null)
    )
      throw new ForbiddenException();
    // Keep the existing supervisor scope placeholders where they are used by the lateral joins.
    const filterOffset = supervisor ? 12 : 10;
    const supervisorDelete =
      deletionAvailable && actor?.role === 'SUPERVISOR' && supervisor;
    const extraFilterIndex =
      filterOffset + 4 + Number(!!departmentId) + Number(!!shopId);
    const deleteActor = `$${extraFilterIndex}::uuid`;
    // Both a direct assignment and a forward record an issuer, so check how the recipient was added.
    const canDelete = supervisorDelete
      ? `(visibility.within_scope AND (t.created_by_user_id = ${deleteActor}
        OR t.original_assigner_user_id IS NOT DISTINCT FROM ${deleteActor}
        OR EXISTS (
          SELECT 1 FROM public.task_assignments issued
          JOIN public.task_assignment_history history ON history.company_id = issued.company_id
            AND history.task_id = issued.task_id AND history.actor_user_id = issued.assigned_by_user_id
            AND history.occurred_at >= issued.assigned_at
          CROSS JOIN LATERAL jsonb_array_elements(history.new_assignees) AS added(person)
          WHERE issued.company_id = t.company_id AND issued.task_id = t.id
            AND issued.assigned_by_user_id = ${deleteActor} AND issued.unassigned_at IS NULL
            AND NOT (added.person ? 'forwarding')
            AND CASE WHEN issued.employee_id IS NOT NULL THEN
              added.person->>'id' = issued.employee_id::text AND NOT (
                history.previous_assignees @> jsonb_build_array(jsonb_build_object('id', issued.employee_id))
              )
            ELSE added.person->>'temporaryEmployeeId' = issued.temporary_employee_id::text AND NOT (
              history.previous_assignees @> jsonb_build_array(jsonb_build_object('temporaryEmployeeId', issued.temporary_employee_id))
            ) END
        )
        OR ${hasForwardedTaskAssignment(
          't.company_id',
          't.id',
          `h.actor_user_id = ${deleteActor}
          AND source.employee_id = $11::uuid AND recipient.unassigned_at IS NULL`,
        )}
        ${includeTemporaryHandoff ? `OR ${temporaryHandoff(`AND h.actor_user_id = ${deleteActor} AND source.employee_id = $11::uuid`)}` : ''}))`
      : String(deletionAvailable && actor?.role === 'ADMIN');
    const access = supervisor
      ? `CROSS JOIN LATERAL (SELECT task_scope.*,
           (task_scope.within_scope AND NOT task_scope.own_assignment AND
             (${hasForwardedTaskAssignment('t.company_id', 't.id', 'source.employee_id = $11::uuid')}
               ${includeTemporaryHandoff ? 'OR task_scope.forwarded_temporary_by_me' : ''})) AS forwarded_by_me
         FROM (SELECT
           EXISTS (
             SELECT 1 FROM public.task_assignments x
             WHERE x.company_id = t.company_id AND x.task_id = t.id AND x.unassigned_at IS NULL
               AND x.employee_id = $11
           ) AS own_assignment,
           CASE WHEN t.department_id IS NOT NULL THEN t.department_id = ANY($10::uuid[]) ELSE NOT EXISTS (
             SELECT 1 FROM public.task_assignments x
             JOIN public.employees e ON e.company_id = x.company_id AND e.id = x.employee_id
             WHERE x.company_id = t.company_id AND x.task_id = t.id AND x.unassigned_at IS NULL
               AND x.employee_id <> $11
               AND NOT (${supervisedEmployee('e', '$10')})
            ) END AS within_scope
           ${includeTemporaryHandoff ? `, ${temporaryHandoff('AND source.employee_id = $11::uuid')} AS forwarded_temporary_by_me` : ''}
          ) task_scope) visibility`
      : '';
    const ownFirst = supervisor
      ? 'ORDER BY (x.employee_id = $11) DESC, x.id'
      : '';
    const forwardedOwnView =
      ownAssignmentOnly && work === 'mine'
        ? ' OR visibility.forwarded_by_me'
        : '';
    const reportStatusApplies = reporting
      ? `reporting.items IS NOT NULL AND (a.status IS NULL${ownTabMatch ? ` OR NOT (${ownTabMatch})` : includeDailyTab ? ` OR NOT (${approvedCompletion})` : ''})`
      : '';
    const viewerStatus = reporting
      ? `CASE WHEN ${reportStatusApplies} THEN reporting.status ELSE a.status END`
      : 'a.status';
    const status = `CASE WHEN ($2::uuid IS NULL${supervisor ? ' AND NOT visibility.own_assignment' : ''})${forwardedOwnView} THEN t.status ELSE ${viewerStatus} END`;
    // The roster remains available on detail even when its operational work is frozen.
    // Limit dates to the *same* visible assignment as any active assignee/date filters.
    const scopedDeadlines = reschedulesAvailable
      ? `LEFT JOIN LATERAL (
      SELECT min(due) FILTER (WHERE status = 'IN_PROGRESS' AND available) AS next_due,
        min(due) FILTER (WHERE available) AS any_due,
        bool_or(rescheduled OR NOT available) AS changed,
        bool_or(available AND status = 'IN_PROGRESS') AS actionable,
        bool_or(NOT available) AS has_frozen, bool_or(available) AS has_available,
        bool_or(available AND ($6::date IS NULL OR (due AT TIME ZONE 'Asia/Kolkata')::date = $6)
          AND ($${filterOffset + 3}::text IS NULL OR starts_with(to_char(COALESCE(due, t.created_at)
            AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'), $${filterOffset + 3}))) AS date_matches
      FROM (SELECT ${effectiveAssignmentDue('d', 't')} AS due, d.status,
          d.rescheduled_due_at IS NOT NULL AS rescheduled, ${unfrozenAssignment('d')} AS available
        FROM public.task_assignments d
        WHERE d.company_id = t.company_id AND d.task_id = t.id AND d.unassigned_at IS NULL
          AND (d.employee_id = ANY(a.ids)
            ${showTemporary ? 'OR d.temporary_employee_id = ANY(external.ids)' : ''}
            ${reporting ? `OR reporting.items @> jsonb_build_array(jsonb_build_object('assignmentId', d.id))` : ''})
          AND ($7::uuid[] IS NULL OR d.employee_id = ANY($7))
          AND ($${filterOffset}::uuid IS NULL OR d.employee_id = $${filterOffset})
          ${temporaryEmployeeId && showTemporary ? `AND d.temporary_employee_id = $${filterOffset + 4 + Number(!!departmentId) + Number(!!shopId) + Number(supervisorDelete)}::uuid` : ''}
        ) visible
      ) deadlines ON true`
      : '';
    const listDue = `CASE WHEN deadlines.changed IS DISTINCT FROM true THEN t.due_at
      ${scopedEmployee ? `WHEN a.own_id IS NOT NULL${ownTabMatch ? ` AND (${ownTabMatch})` : ''} THEN a.own_due` : ''}
      WHEN (${status}) = 'COMPLETED' THEN deadlines.any_due ELSE deadlines.next_due END`;
    const projectedDue =
      !reschedulesAvailable || (taskId && !scopedEmployee)
        ? 't.due_at'
        : scopedEmployee && taskId
          ? 'COALESCE(a.own_due, deadlines.next_due, deadlines.any_due)'
          : listDue;
    const sql = `SELECT t.id, t.reference_id AS "referenceId", t.title, t.description, 'SIMPLE' AS type,
              (${status})::text AS status,
              ${
                includeDailyTab
                  ? `${reporting ? `CASE WHEN ${reportStatusApplies} THEN reporting.awaiting ELSE daily_tab.awaiting_submission END` : 'daily_tab.awaiting_submission'} AS "awaitingDailySubmission",
                ${reporting ? `((a.status IS NULL OR NOT (${approvedCompletion})) AND COALESCE(reporting.finalized,true))` : `NOT (${approvedCompletion})`} AS "hierarchyCompleted",`
                  : ''
              }
              ${importanceAvailable ? 't.is_important' : 'false'} AS "isImportant",
              t.company_id AS "companyId", $9::text AS "companyName",
              t.department_id AS "departmentId", task_department.name AS "departmentName",
              t.shop_id AS "shopId",
              assigning_owner.display_name AS "assignedByName",
              t.created_by_user_id AS "creatorId", creator.display_name AS "creatorName",
              t.original_assigner_user_id AS "originalAssignerId", original_assigner.display_name AS "originalAssignerName",
              latest.actor_user_id AS "currentAssignerId", latest.actor_name AS "currentAssignerName",
              ${projectedDue} AS "dueDate", t.created_at AS "createdAt",
              ${reschedulesAvailable ? 't.due_at AS "sharedDueDate",' : ''}
              ${
                reschedulesAvailable && scopedEmployee
                  ? `a.own_id AS "ownAssignmentId",
                COALESCE(a.can_request,false) AS "canRequestReschedule", COALESCE(a.own_frozen,false) AS "ownAssignmentFrozen",`
                  : ''
              }
              t.target_quantity::float8 AS "targetQuantity", t.quantity_unit AS "quantityUnit",
              COALESCE(a.ids, ARRAY[]::uuid[]) AS "assignedEmployeeIds",
              COALESCE(a.people, '[]'::jsonb) AS "assignedEmployees",
              ${employeeReportAccess ? `a.status::text AS "ownAssignmentStatus", ${reporting ? "COALESCE(reporting.items, '[]'::jsonb)" : "'[]'::jsonb"} AS "reportingAssignments",` : ''}
              ${employeeReportAccess && ownTabMatch ? `COALESCE(${ownTabMatch},false) AS "ownAssignmentInTab",` : ''}
              ${
                showTemporary
                  ? `COALESCE(external.ids, ARRAY[]::uuid[]) AS "temporaryEmployeeIds",
              COALESCE(external.people, '[]'::jsonb) AS "temporaryEmployees",`
                  : ''
              }
              a.quantity::float8 AS "quantityDone"
               ${actor && actor.role !== 'EMPLOYEE' ? `, ${canDelete} AS "canDelete"` : ''}
               ${supervisor ? ', (visibility.within_scope AND NOT visibility.own_assignment AND NOT visibility.forwarded_by_me) AS "canManage", visibility.within_scope AS "historyTeamAccess"' : ''}
               ${
                 supervisor && includeForwarding
                   ? `, (
                 SELECT jsonb_build_object('updateId', p.id, 'note', p.note, 'status', p.kind,
                   'recordedAt', p.recorded_at,
                   'hasPhoto', p.photo_drive_file_id IS NOT NULL OR p.photo_bytes IS NOT NULL)
                 FROM public.task_assignments own
                 JOIN public.company_memberships member ON member.company_id = own.company_id
                   AND member.employee_id = own.employee_id AND member.role = 'SUPERVISOR'
                 JOIN public.task_progress_updates p ON p.company_id = own.company_id
                   AND p.assignment_id = own.id AND p.recorded_by_user_id = member.user_id
                 WHERE own.company_id = t.company_id AND own.task_id = t.id AND own.employee_id = $11
                   AND p.source = 'WEB' AND p.kind IN ('PROGRESS', 'COMPLETED')
                   AND (NOT visibility.within_scope OR p.department_id IS NULL OR p.department_id = ANY($10::uuid[]))
                 ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1
               ) AS "latestSupervisorProgress"`
                   : ''
               }
               ${scope.employeeId === null && includeForwarding ? `, (${hasForwardedTaskAssignment('t.company_id', 't.id', 'recipient.unassigned_at IS NULL')}${showTemporary ? ` OR ${temporaryHandoff('')}` : ''}) AS "isForwarded"` : ''}
               ${
                 showTemporary
                   ? `, CASE WHEN ${supervisor ? 'visibility.within_scope' : 'true'} THEN COALESCE((
                 SELECT jsonb_agg(to_jsonb(forwarded) ORDER BY forwarded.name, forwarded."assignmentId")
                 FROM (SELECT DISTINCT recipient.id AS "assignmentId", temporary.id AS "temporaryEmployeeId", temporary.name
                   ${temporaryForwardingHistoryFrom('t.company_id', 't.id')}
                   AND recipient.unassigned_at IS NULL ${supervisor ? 'AND source.employee_id = $11::uuid' : ''}) forwarded
               ), '[]'::jsonb) ELSE '[]'::jsonb END AS "forwardedTemporaryAssignments"`
                   : ''
               }
              ${supervisor && includeForwarding ? supervisorForwardingFields() : ''}
       FROM public.tasks t
       LEFT JOIN public.users assigning_owner
         ON assigning_owner.id = COALESCE(t.assigned_by, t.created_by_user_id)
         AND assigning_owner.role IN ('ADMIN', 'SUPERVISOR')
       JOIN public.users creator ON creator.id = t.created_by_user_id
       LEFT JOIN public.users original_assigner ON original_assigner.id = t.original_assigner_user_id
       LEFT JOIN LATERAL (
         SELECT h.actor_user_id, COALESCE(h.actor_name, u.display_name) AS actor_name, h.occurred_at, h.action
         FROM public.task_assignment_history h LEFT JOIN public.users u ON u.id = h.actor_user_id
         WHERE h.company_id = t.company_id AND h.task_id = t.id
         ORDER BY h.occurred_at DESC, h.id DESC LIMIT 1
       ) last_event ON true
       LEFT JOIN LATERAL (
         SELECT last_event.actor_user_id, last_event.actor_name
         WHERE last_event.actor_user_id IS NOT NULL
           AND (last_event.action IN ('INITIAL', 'CHANGED') OR NOT EXISTS (
             SELECT 1 FROM public.task_assignment_history tied
             WHERE tied.company_id = t.company_id AND tied.task_id = t.id AND tied.occurred_at = last_event.occurred_at
               AND tied.actor_user_id IS DISTINCT FROM last_event.actor_user_id
           ))
       ) latest ON true

       LEFT JOIN public.departments task_department ON task_department.company_id = t.company_id AND task_department.id = t.department_id
       ${access}
       CROSS JOIN LATERAL (
         SELECT (array_agg(${ownStatus} ${ownFirst}))[1] AS status, array_agg(x.employee_id ORDER BY e.name, e.id) AS ids,
           ${
             reschedulesAvailable && scopedEmployee
               ? `(array_agg(x.id))[1] AS own_id,
             bool_or(NOT (${unfrozenAssignment('x')})) AS own_frozen,
             min(${effectiveAssignmentDue('x', 't')}) AS own_due,
             bool_or(e.is_active AND ${ownStatus} = 'IN_PROGRESS' AND ${unfrozenAssignment('x')}
               AND ${availableRescheduleReviewer('x', 't')}) AS can_request,`
               : ''
           }
           ${includeDailyTab ? `max(${ownDraft ? "CASE WHEN draft.kind = 'COMPLETED' THEN draft.recorded_at ELSE x.completed_at END" : 'x.completed_at'}) AS completed_at,` : ''}
           jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'roles', ARRAY[COALESCE(m.role::text, 'EMPLOYEE')], 'active', e.is_active
             ${reschedulesAvailable && !scopedEmployee ? `, 'assignmentId', x.id, 'dueDate', ${effectiveAssignmentDue('x', 't')}, 'frozen', NOT (${unfrozenAssignment('x')})` : ''}) ORDER BY e.name, e.id) AS people,
           (array_agg((SELECT p.quantity_done FROM public.task_progress_updates p
                       WHERE p.company_id = x.company_id AND p.assignment_id = x.id AND p.quantity_done IS NOT NULL
                         ${stageDailyUpdates && !scopedEmployee ? `AND (NOT p.daily_draft${supervisor ? ' OR (x.employee_id = $11 AND p.recorded_by_user_id = m.user_id)' : ''})` : ''}
                       ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1) ${ownFirst}))[1] AS quantity
         FROM public.task_assignments x JOIN public.employees e ON e.company_id = x.company_id AND e.id = x.employee_id
         LEFT JOIN public.company_memberships m ON m.company_id = e.company_id AND m.employee_id = e.id
         ${
           ownDraft
             ? `LEFT JOIN LATERAL (
           SELECT p.kind, p.recorded_at, p.daily_draft FROM public.task_progress_updates p
           WHERE p.company_id = x.company_id AND p.assignment_id = x.id AND p.recorded_by_user_id = m.user_id
             AND p.source = 'WEB' AND p.kind IN ('PROGRESS','COMPLETED')
             ${supervisor ? 'AND x.employee_id = $11' : `AND p.recorded_at >= ${kolkataDate}::timestamp AT TIME ZONE 'Asia/Kolkata'`}
           ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1
         ) draft ON draft.daily_draft`
             : ''
         }
         WHERE x.company_id = t.company_id AND x.task_id = t.id AND x.unassigned_at IS NULL
           ${reportsOnly ? 'AND FALSE' : ''}
            AND ($2::uuid IS NULL OR x.employee_id = $2${forwardedOwnView})
           ${reschedulesAvailable && scopedEmployee && !taskId ? `AND ${unfrozenAssignment('x')}` : ''}
           ${supervisor ? 'AND (visibility.within_scope OR x.employee_id = $11)' : ''}
       ) a
       ${
         showTemporary
           ? `LEFT JOIN LATERAL (
         SELECT array_agg(te.id ORDER BY lower(te.name), te.id) AS ids,
           jsonb_agg(jsonb_build_object('id', te.id, 'name', te.name, 'active', te.is_active,
             'assignmentId', x.id, 'assignmentType', x.assignment_type, 'status', x.status,
             ${
               reschedulesAvailable
                 ? `'dueDate', ${effectiveAssignmentDue('x', 't')}, 'frozen', NOT (${unfrozenAssignment('x')}),
             'canRequestReschedule', ${supervisor && reportingAvailable ? `(te.is_active AND x.status = 'IN_PROGRESS' AND collect.collector_employee_id IS NULL AND ${unfrozenAssignment('x')} AND ${availableRescheduleReviewer('x', 't')})` : 'false'},`
                 : ''
             }
             'assignedByUserId', x.assigned_by_user_id, 'assignedByName', issuer_user.display_name,
             'assignedSupervisorUserId', responsible.user_id, 'assignedSupervisorName', responsible_user.display_name,
             'canRecordProgress', ${reschedulesAvailable ? `${unfrozenAssignment('x')} AND` : ''} ${supervisor ? (reportingAvailable ? `(collect.collector_employee_id IS NULL AND (x.status = 'IN_PROGRESS' OR (COALESCE(collect.revision,1) > 1 AND NOT EXISTS (SELECT 1 FROM public.task_progress_updates p WHERE p.company_id = x.company_id AND p.assignment_id = x.id AND p.recorded_at >= collect.changed_at))))` : "x.status = 'IN_PROGRESS'") : 'false'}
             ${
               reportingAvailable
                 ? `, 'reporting', CASE WHEN collect.assignment_id IS NOT NULL THEN jsonb_build_object(
               'collectorEmployeeId', collect.collector_employee_id, 'collectorName', collector.name, 'revision', collect.revision,
               'submitted', EXISTS (SELECT 1 FROM public.temporary_reporting_submissions s WHERE s.company_id = collect.company_id AND s.assignment_id = collect.assignment_id)) END`
                 : ''
             }
             ${
               supervisor
                 ? `, 'latestProgress', (
               SELECT jsonb_build_object('updateId', p.id, 'note', p.note, 'status', p.kind,
                 'recordedAt', p.recorded_at,
                 'hasPhoto', p.photo_drive_file_id IS NOT NULL OR p.photo_bytes IS NOT NULL)
               FROM public.task_progress_updates p
               WHERE p.company_id = x.company_id AND p.assignment_id = x.id
                 AND p.source = 'WEB' AND p.kind IN ('PROGRESS', 'COMPLETED')
                 AND p.department_id = ANY($10::uuid[])
                 ${stageDailyUpdates ? 'AND NOT p.daily_draft' : ''}
               ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1
             )`
                 : ''
             }) ORDER BY lower(te.name), te.id) AS people
         FROM public.task_assignments x
         JOIN public.temporary_employees te ON te.company_id = x.company_id AND te.id = x.temporary_employee_id
         ${
           reportingAvailable
             ? `LEFT JOIN public.temporary_reporting_responsibilities collect ON collect.company_id = x.company_id AND collect.assignment_id = x.id
           LEFT JOIN public.employees collector ON collector.company_id = collect.company_id AND collector.id = collect.collector_employee_id`
             : ''
         }
         LEFT JOIN public.users issuer_user ON issuer_user.id = x.assigned_by_user_id
         LEFT JOIN public.company_memberships responsible ON responsible.company_id = x.company_id
           AND responsible.user_id = ${temporaryAssignmentSupervisor('x', 't', { includeTemporaryHandoff: true })}
         LEFT JOIN public.users responsible_user ON responsible_user.id = responsible.user_id
         WHERE x.company_id = t.company_id AND x.task_id = t.id AND x.unassigned_at IS NULL
           ${supervisor ? 'AND visibility.within_scope AND responsible.employee_id = $11' : ''}
       ) external ON true`
           : ''
       }
       ${dailyTab}
       ${reporting ? employeeReportingJoin(employeeTab, reschedulesAvailable, !!taskId, reportPersonId ? extraFilterIndex : undefined, stageDailyUpdates) : ''}
       ${scopedDeadlines}
       WHERE t.company_id = $1 AND ($2::uuid IS NULL OR a.status IS NOT NULL${temporaryHandoffAccess}${reporting ? ' OR reporting.items IS NOT NULL' : ''})
         ${deletionAvailable ? 'AND t.deleted_at IS NULL' : ''}
         ${supervisor ? `AND (a.status IS NOT NULL${showTemporary ? ' OR external.ids IS NOT NULL' : ''}${temporaryHandoffAccess})` : ''}
         ${
           !supervisor && scope.employeeId !== null
             ? `AND ${employeeTaskDepartmentAccess('t', '$2')}`
             : ''
         }
         AND ($3::uuid IS NULL OR t.id = $3)
         AND ($4 = '' OR strpos(lower(t.title || ' ' || t.description || ' ' || t.reference_id), lower($4)) > 0)
         AND (NOT $5::boolean OR (${status}) <> 'COMPLETED')
         ${
           reschedulesAvailable
             ? `AND (($6::date IS NULL AND $${filterOffset + 3}::text IS NULL) OR deadlines.date_matches OR (
                deadlines.has_available IS NULL AND NOT EXISTS (
                  SELECT 1 FROM public.task_assignments unassigned WHERE unassigned.company_id = t.company_id
                    AND unassigned.task_id = t.id AND unassigned.unassigned_at IS NULL)
                AND ($6::date IS NULL OR (t.due_at AT TIME ZONE 'Asia/Kolkata')::date = $6)
                AND ($${filterOffset + 3}::text IS NULL OR starts_with(to_char(COALESCE(t.due_at,t.created_at)
                  AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD'),$${filterOffset + 3}))))
              ${
                !taskId && !scopedEmployee
                  ? `AND (deadlines.has_frozen IS DISTINCT FROM true OR deadlines.actionable
                OR ((${status}) = 'COMPLETED' AND deadlines.has_available))`
                  : ''
              }`
             : "AND ($6::date IS NULL OR (t.due_at AT TIME ZONE 'Asia/Kolkata')::date = $6)"
         }
         AND ($7::uuid[] IS NULL OR a.ids && $7)
         AND ($8::text IS NULL OR (${status})::text = $8)
         ${dailyTabFilter}
         AND ($${filterOffset}::uuid IS NULL OR $${filterOffset} = ANY(a.ids))
         AND ($${filterOffset + 1}::text IS NULL OR task_department.name = $${filterOffset + 1} OR (t.department_id IS NULL AND EXISTS (
           SELECT 1 FROM public.employees e
           JOIN public.employee_departments p ON p.company_id = e.company_id AND p.employee_id = e.id
           JOIN public.departments d ON d.company_id = p.company_id AND d.id = p.department_id
           WHERE e.company_id = t.company_id AND e.id = ANY(a.ids)
             AND d.name = $${filterOffset + 1}
         )))
         AND ($${filterOffset + 2}::uuid IS NULL OR EXISTS (
           SELECT 1 FROM public.company_memberships lead
           WHERE lead.company_id = t.company_id AND lead.employee_id = $${filterOffset + 2}
             AND lead.role = 'SUPERVISOR'
             AND (lead.employee_id = ANY(a.ids) OR EXISTS (
               SELECT 1 FROM public.supervisor_departments sd
               WHERE sd.company_id = lead.company_id AND sd.supervisor_user_id = lead.user_id
                 AND (sd.department_id = t.department_id OR (t.department_id IS NULL AND EXISTS (
                   SELECT 1 FROM public.employees e WHERE e.company_id = sd.company_id AND e.id = ANY(a.ids)
                     AND ${supervisedEmployee('e', 'ARRAY[sd.department_id]')}
                 )))
             ))
         ))
         ${
           reschedulesAvailable
             ? ''
             : `AND ($${filterOffset + 3}::text IS NULL OR
           starts_with(to_char(COALESCE(t.due_at, t.created_at) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'), $${filterOffset + 3}))`
         }
         ${
           departmentId
             ? `AND (t.department_id = $${filterOffset + 4} OR (t.department_id IS NULL AND EXISTS (
           SELECT 1 FROM public.employee_departments p WHERE p.company_id = t.company_id
             AND p.employee_id = ANY(a.ids) AND p.department_id = $${filterOffset + 4})))`
             : ''
         }
         ${shopId ? `AND t.shop_id = $${filterOffset + (departmentId ? 5 : 4)}` : ''}
          ${work === 'mine' ? 'AND (visibility.own_assignment OR visibility.forwarded_by_me)' : work === 'team' ? 'AND NOT (visibility.own_assignment OR visibility.forwarded_by_me)' : ''}`;
    const parameters = [
      scope.companyId,
      (supervisor && !ownAssignmentOnly ? null : scope.employeeId) ??
        (employeeIds?.length === 1 ? employeeIds[0] : null),
      taskId ? id(taskId) : null,
      search,
      openOnly,
      dueDate,
      employeeIds,
      statusFilter,
      scope.companyName,
      ...(supervisor ? [scope.supervisorDepartmentIds, scope.employeeId] : []),
      assignee,
      department,
      supervisorId,
      datePeriod,
      ...(departmentId ? [departmentId] : []),
      ...(shopId ? [shopId] : []),
      ...(supervisorDelete ? [actor.id] : []),
    ];
    if (reporting && reportPersonId) parameters.push(reportPersonId);
    if (temporaryEmployeeId !== null) {
      if (!showTemporary)
        return { sql: `${sql} AND FALSE`, parameters, dueDate };
      // Only match assignments already visible in the task's temporary roster.
      parameters.push(temporaryEmployeeId);
      return {
        sql: `${sql} AND $${parameters.length}::uuid = ANY(external.ids)`,
        parameters,
        dueDate,
      };
    }
    return { sql, parameters, dueDate };
  }

  private async verifyAssignees(
    manager: EntityManager,
    scope: WorkScope,
    ids: string[],
    taskId?: string,
    placement?: TaskPlacement | null,
  ) {
    if (placement) {
      const eligible = await this.departmentAssignees(
        manager,
        scope,
        placement,
        taskId,
        ids,
      );
      if (eligible.length !== ids.length)
        throw new BadRequestException(
          'Choose assignees assigned to this department.',
        );
      return;
    }
    const departments = scope.supervisorDepartmentIds;
    const rows = await manager.query(
      `SELECT e.id FROM public.employees e WHERE e.company_id = $1 AND e.id = ANY($2::uuid[])
      AND (e.is_active OR EXISTS (
        SELECT 1 FROM public.task_assignments a WHERE a.company_id = $1 AND a.task_id = $3 AND a.employee_id = e.id AND a.unassigned_at IS NULL
      )) ${departments ? 'AND ' + supervisedEmployee('e', '$4') : ''} FOR SHARE OF e`,
      [
        scope.companyId,
        ids,
        taskId ?? null,
        ...(departments ? [departments] : []),
      ],
    );
    if (rows.length !== ids.length)
      throw new BadRequestException(
        'Choose active employees from this company.',
      );
  }

  private async validatePlacement(
    manager: EntityManager,
    scope: WorkScope,
    placement: TaskPlacement,
    lock: boolean,
    companyLocked = false,
  ) {
    // Use the same company lock as Supervisor scope to keep placement validation stable during writes.
    if (lock && !companyLocked && scope.supervisorDepartmentIds === undefined) {
      await manager.query(
        'SELECT id FROM public.companies WHERE id = $1 FOR SHARE',
        [scope.companyId],
      );
    }
    const [row] = await manager.query(
      `SELECT d.id FROM public.departments d

       WHERE d.company_id = $1 AND d.id = $2 AND d.is_active
       ${lock ? 'FOR SHARE OF d' : ''}`,
      [scope.companyId, placement.departmentId],
    );
    if (!row)
      throw new BadRequestException(
        'Choose an active department in this company.',
      );
    if (
      scope.supervisorDepartmentIds &&
      !scope.supervisorDepartmentIds.includes(placement.departmentId)
    ) {
      throw new ForbiddenException(
        'Choose a department in your supervised scope.',
      );
    }
  }

  private submittedPlacement(
    body: Input,
    existing?: TaskPlacement | null,
  ): TaskPlacement | null {
    if (body?.departmentId === undefined) return existing ?? null;
    if (body.departmentId === null && existing)
      throw new BadRequestException('Choose a department for this task.');
    return body.departmentId === null
      ? null
      : { departmentId: id(body.departmentId) };
  }

  private temporaryPlacement(
    body: Input,
    scope: WorkScope,
    existing?: TaskPlacement | null,
  ) {
    const placement = this.submittedPlacement(body, existing);
    const departments = scope.supervisorDepartmentIds;
    if (
      placement === null &&
      body.departmentId === undefined &&
      departments?.length === 1
    )
      return { departmentId: departments[0] };
    if (placement === null)
      throw new BadRequestException(
        'Choose a department for temporary assignees.',
      );
    return placement;
  }

  private async verifyTemporaryAssignees(
    manager: EntityManager,
    scope: WorkScope,
    placement: TaskPlacement,
    employeeIds: string[],
  ) {
    const rows: { id: string }[] = await manager.query(
      `SELECT id FROM public.temporary_employees
       WHERE company_id = $1 AND department_id = $2 AND id = ANY($3::uuid[]) AND is_active
       ORDER BY id FOR SHARE`,
      [scope.companyId, placement.departmentId, employeeIds],
    );
    if (rows.length !== employeeIds.length)
      throw new BadRequestException(
        'Choose active temporary employees from the task department.',
      );
  }

  private async explicitShop(
    manager: EntityManager,
    scope: WorkScope,
    value: unknown,
    placement: TaskPlacement | null,
  ): Promise<string | null | undefined> {
    if (value === undefined) return undefined;
    const shopId = value === null ? null : id(value);
    if (shopId && !placement && scope.supervisorDepartmentIds) {
      throw new ForbiddenException(
        'Choose a supervised department for this shop task.',
      );
    }
    const [result] = await manager.query(
      `SELECT
         EXISTS (SELECT 1 FROM public.subcategories WHERE company_id = $1 AND id = $2) AS valid_shop,
         (SELECT subcategory_id FROM public.departments WHERE company_id = $1 AND id = $3) AS department_shop`,
      [scope.companyId, shopId, placement?.departmentId ?? null],
    );
    if (shopId && !result.valid_shop) {
      throw new BadRequestException('Choose a shop in this company.');
    }
    if (result.department_shop && result.department_shop !== shopId) {
      throw new BadRequestException(
        'Choose the shop that owns this department.',
      );
    }
    return shopId;
  }

  private departmentAssignees(
    manager: EntityManager,
    scope: WorkScope,
    placement: TaskPlacement,
    taskId?: string,
    ids?: string[],
    whatsappName?: string,
    includeUnverifiedWhatsApp = false,
  ) {
    const supervisor = scope.supervisorDepartmentIds !== undefined;
    return manager.query(
      `SELECT e.id, e.name, e.is_active AS active, ARRAY[COALESCE(m.role::text, 'EMPLOYEE')] AS roles,
         d.name AS department, e.company_id AS "companyId"${whatsappName ? ', e.whatsapp_number AS phone' : ''}
         ${includeUnverifiedWhatsApp ? ', (e.whatsapp_verified_at IS NOT NULL) AS "whatsappVerified"' : ''}
       FROM public.employees e
       JOIN public.departments d ON d.company_id = e.company_id AND d.id = $2
       LEFT JOIN public.company_memberships m ON m.company_id = e.company_id AND m.employee_id = e.id
       WHERE e.company_id = $1 AND ($4::uuid[] IS NULL OR e.id = ANY($4))
         ${
           whatsappName
             ? `AND lower(btrim(e.name)) = lower($5)
                AND ${includeUnverifiedWhatsApp ? '' : 'e.whatsapp_verified_at IS NOT NULL AND '}e.whatsapp_number IS NOT NULL
                AND m.role IN ('SUPERVISOR', 'EMPLOYEE') AND m.is_active
                AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = m.user_id AND u.role = m.role AND u.is_active)`
             : ''
         }
         AND (e.is_active OR EXISTS (
           SELECT 1 FROM public.task_assignments a JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
           WHERE a.company_id = $1 AND a.task_id = $3 AND a.employee_id = e.id AND a.unassigned_at IS NULL
             AND t.department_id = $2
         )) AND (CASE WHEN m.role = 'SUPERVISOR' THEN ${
           supervisor
             ? 'false'
             : `m.is_active AND EXISTS (
           SELECT 1 FROM public.supervisor_departments sd JOIN public.users u ON u.id = sd.supervisor_user_id
           WHERE sd.company_id = $1 AND sd.supervisor_user_id = m.user_id AND sd.department_id = $2 AND u.is_active
         )`
         } ELSE EXISTS (
           SELECT 1 FROM public.employee_departments p WHERE p.company_id = $1 AND p.employee_id = e.id
             AND p.department_id = $2
         ) END) ORDER BY lower(e.name), e.id ${ids || whatsappName ? 'FOR SHARE OF e' : ''}`,
      [
        scope.companyId,
        placement.departmentId,
        taskId ?? null,
        ids ?? null,
        ...(whatsappName ? [whatsappName] : []),
      ],
    );
  }

  async assigneeOptions(
    authorization: string,
    company: string,
    query: { departmentId?: string; taskId?: string },
  ) {
    const actor = await this.core.actor(authorization);
    this.core.requireTaskManager(actor);
    const placement = this.submittedPlacement(query);
    if (!placement) throw new BadRequestException('Choose a department.');
    const taskId = query.taskId === undefined ? undefined : id(query.taskId);
    return this.core.scoped(actor, company, false, async (manager, scope) => {
      await this.validatePlacement(manager, scope, placement, false);
      return this.departmentAssignees(manager, scope, placement, taskId);
    });
  }

  resolveWhatsAppAssignee(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    departmentId: string,
    name: string,
    onIneligible?: (reasons: string[][]) => void,
  ) {
    return this.resolveWhatsAppRecipient(
      manager,
      actor,
      scope,
      departmentId,
      name,
      onIneligible,
      undefined,
      true,
    );
  }

  async resolveWhatsAppTestNotificationAssignee(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    departmentId: string,
    name: string,
    recipientWindow: (phone: string) => RecipientWindowState,
    onIneligible: (reasons: string[][]) => void,
  ) {
    if (!isWhatsAppNotificationTestMode()) {
      throw new ForbiddenException(
        'WhatsApp notification test mode is disabled.',
      );
    }
    return this.resolveWhatsAppRecipient(
      manager,
      actor,
      scope,
      departmentId,
      name,
      onIneligible,
      recipientWindow,
    );
  }

  private async resolveWhatsAppRecipient(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    departmentId: string,
    name: string,
    onIneligible?: (reasons: string[][]) => void,
    recipientWindow?: (phone: string) => RecipientWindowState,
    includeUnverifiedWhatsApp = Boolean(recipientWindow),
  ) {
    this.core.requireTaskManager(actor);
    const placement = { departmentId };
    await this.validatePlacement(manager, scope, placement, true);
    const candidates: {
      id: string;
      name: string;
      phone: string;
      whatsappVerified?: boolean;
    }[] = await this.departmentAssignees(
      manager,
      scope,
      placement,
      undefined,
      undefined,
      name,
      includeUnverifiedWhatsApp,
    );
    const windowFailures: string[][] = [];
    const matches = recipientWindow
      ? candidates.filter(({ phone, whatsappVerified }) => {
          if (whatsappVerified === true) return true;
          const state = recipientWindow(phone);
          if (state === 'RECIPIENT_WINDOW_OPEN') return true;
          windowFailures.push(['WHATSAPP_UNVERIFIED', state]);
          return false;
        })
      : candidates;
    if (matches.length !== 1) {
      if (!matches.length && windowFailures.length) {
        onIneligible?.(windowFailures);
      } else if (!matches.length && onIneligible) {
        // Report roster facts for diagnostics only. Eligibility uses the query above.
        try {
          const candidates: { reasons: string[] }[] = await manager.query(
            `SELECT array_remove(ARRAY[
               CASE WHEN NOT e.is_active THEN 'EMPLOYEE_INACTIVE' END,
               CASE WHEN e.whatsapp_number IS NULL THEN 'WHATSAPP_NUMBER_MISSING' END,
               CASE WHEN e.whatsapp_verified_at IS NULL THEN 'WHATSAPP_UNVERIFIED' END,
               CASE WHEN m.user_id IS NULL THEN 'COMPANY_MEMBERSHIP_MISSING'
                    WHEN NOT m.is_active THEN 'COMPANY_MEMBERSHIP_INACTIVE' END,
               CASE WHEN m.user_id IS NOT NULL AND m.role NOT IN ('EMPLOYEE', 'SUPERVISOR')
                    THEN 'ASSIGNEE_ROLE_INELIGIBLE' END,
               CASE WHEN m.user_id IS NOT NULL AND u.is_active IS DISTINCT FROM true
                    THEN 'TEAM_USER_MISSING_OR_INACTIVE' END,
               CASE WHEN m.role = 'SUPERVISOR' AND $4::boolean THEN 'SUPERVISOR_ASSIGNEE_FORBIDDEN'
                    WHEN m.role = 'SUPERVISOR' AND NOT EXISTS (
                      SELECT 1 FROM public.supervisor_departments sd
                      WHERE sd.company_id = e.company_id AND sd.supervisor_user_id = m.user_id AND sd.department_id = $2
                    ) THEN 'SUPERVISOR_DOES_NOT_MANAGE_DEPARTMENT'
                    WHEN m.role = 'EMPLOYEE' AND NOT EXISTS (
                      SELECT 1 FROM public.employee_departments p
                      WHERE p.company_id = e.company_id AND p.employee_id = e.id AND p.department_id = $2
                    ) THEN 'EMPLOYEE_NOT_IN_DEPARTMENT' END
             ], NULL) AS reasons
             FROM public.employees e
             LEFT JOIN public.company_memberships m ON m.company_id = e.company_id AND m.employee_id = e.id
             LEFT JOIN public.users u ON u.id = m.user_id AND u.role = m.role
             WHERE e.company_id = $1 AND lower(btrim(e.name)) = lower($3)
             ORDER BY e.id LIMIT 5`,
            [
              scope.companyId,
              departmentId,
              name,
              scope.supervisorDepartmentIds !== undefined,
            ],
          );
          onIneligible(
            candidates.length
              ? candidates.map(({ reasons }) => reasons)
              : [['ASSIGNEE_NAME_NOT_FOUND_IN_COMPANY']],
          );
        } catch {
          onIneligible([['ASSIGNEE_ELIGIBILITY_DETAILS_UNAVAILABLE']]);
        }
      }
      throw new BadRequestException(
        matches.length
          ? 'More than one eligible assignee has that name.'
          : recipientWindow
            ? 'Choose an active assignee in this department with a verified WhatsApp number.'
            : 'Choose an active assignee in this department with a WhatsApp number.',
      );
    }
    return matches[0];
  }

  private insertStartedAssignments(
    manager: EntityManager,
    companyId: string,
    taskId: string,
    assignerId: string,
    employeeIds: string[],
  ): Promise<{ id: string }[]> {
    return manager.query(
      `INSERT INTO public.task_assignments (
         company_id, task_id, employee_id, assigned_by_user_id, status,
         assigned_at, started_at, updated_at)
       SELECT $1::uuid, $2::uuid, employee, $3::uuid, 'IN_PROGRESS',
         statement_timestamp(), statement_timestamp(), statement_timestamp()
       FROM unnest($4::uuid[]) AS employee
       ON CONFLICT (company_id, task_id, employee_id) WHERE unassigned_at IS NULL DO NOTHING
       RETURNING id`,
      [companyId, taskId, assignerId, employeeIds],
    );
  }

  private async insertTemporaryAssignments(
    manager: EntityManager,
    companyId: string,
    taskId: string,
    assignerId: string,
    employeeIds: string[],
  ) {
    if (!employeeIds.length) return [];
    return manager.query<{ id: string }[]>(
      `INSERT INTO public.task_assignments (
         company_id, task_id, temporary_employee_id, assignment_type, assigned_by_user_id,
         status, assigned_at, started_at, updated_at)
       SELECT $1::uuid, $2::uuid, employee, 'TEMPORARY', $3::uuid, 'IN_PROGRESS',
         statement_timestamp(), statement_timestamp(), statement_timestamp()
       FROM unnest($4::uuid[]) AS employee RETURNING id`,
      [companyId, taskId, assignerId, employeeIds],
    );
  }

  private activeAssignmentRoster(
    manager: EntityManager,
    companyId: string,
    taskId: string,
    temporaryAvailable: boolean,
  ): Promise<ActiveAssignment[]> {
    return manager.query(
      `SELECT id, employee_id${temporaryAvailable ? ', temporary_employee_id' : ''} FROM public.task_assignments
       WHERE company_id = $1 AND task_id = $2 AND unassigned_at IS NULL`,
      [companyId, taskId],
    );
  }

  async validateCreationDraft(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    body: Input,
    originMessageId?: string,
  ) {
    this.core.requireTaskManager(actor);
    requireTaskBody(body);
    rejectDirectStatus(body);
    const title = taskText(body.title, 255);
    const description =
      body.description === undefined
        ? ''
        : taskText(body.description, 10000, false);
    const dueAt = deadline(body.dueDate);
    const temporaryIds = optionalTaskEditIds(
      body.temporaryEmployeeIds,
      'temporaryEmployeeIds',
    );
    if (originMessageId && body.temporaryEmployeeIds !== undefined)
      throw new BadRequestException(
        'Temporary assignments are available in the Web API.',
      );
    const employeeIds =
      body.assignedEmployeeIds === undefined && temporaryIds.length
        ? []
        : assignees(body.assignedEmployeeIds, temporaryIds.length > 0);
    checkRosterSize(employeeIds, temporaryIds);
    const target = quantity(body.targetQuantity);
    const unit = quantityUnit(body.quantityUnit);
    if ((target === null) !== (unit === null) || target === 0)
      throw new BadRequestException(
        'Enter a positive target quantity and unit together.',
      );
    const placement = temporaryIds.length
      ? this.temporaryPlacement(body, scope)
      : this.submittedPlacement(body);
    if (originMessageId && !placement) {
      throw new BadRequestException('Choose a department for this task.');
    }
    if (placement)
      await this.validatePlacement(manager, scope, placement, true);
    const shop = await this.explicitShop(
      manager,
      scope,
      body.shopId,
      placement,
    );
    if (employeeIds.length)
      await this.verifyAssignees(
        manager,
        scope,
        employeeIds,
        undefined,
        placement,
      );
    const schema = await this.taskSchema(manager);
    if (temporaryIds.length) {
      if (!schema.temporaryAvailable)
        throw new ServiceUnavailableException(
          'Temporary assignments are unavailable until the database is updated.',
        );
      await this.verifyTemporaryAssignees(
        manager,
        scope,
        placement,
        temporaryIds,
      );
    }
    const isImportant = importanceForWrite(
      body.isImportant === undefined ? false : body.isImportant,
      schema.importanceAvailable,
    );
    return {
      title,
      description,
      dueAt,
      employeeIds,
      temporaryIds,
      target,
      unit,
      placement,
      shop,
      isImportant,
    };
  }

  async createInCompany(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    body: Input,
    originMessageId?: string,
    enqueueAssignments?: EnqueueAssignments,
  ) {
    const {
      title,
      description,
      dueAt,
      employeeIds,
      temporaryIds,
      target,
      unit,
      placement,
      shop,
      isImportant,
    } = await this.validateCreationDraft(
      manager,
      actor,
      scope,
      body,
      originMessageId,
    );
    const writesImportance = isImportant !== undefined;
    const shopValue =
      shop === undefined
        ? '(SELECT subcategory_id FROM public.departments WHERE company_id = $1 AND id = $10)'
        : '$12';
    const importanceParam = shop === undefined ? 12 : 13;
    let task: { id: string; referenceId: string } | undefined;
    for (let attempt = 0; attempt < taskReferenceIdAttempts; attempt++) {
      const referenceId = generateTaskReferenceId();
      const [created]: { id: string; referenceId: string }[] = await manager
        .query(
          `INSERT INTO public.tasks (company_id, created_by_user_id, origin, origin_message_id, title, description, due_at, target_quantity, quantity_unit, assigned_by, original_assigner_user_id, department_id, reference_id, shop_id${writesImportance ? ', is_important' : ''}, status, started_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $2, $2, $10, $11, ${shopValue}${writesImportance ? `, $${importanceParam}` : ''}, 'IN_PROGRESS', statement_timestamp())
           ON CONFLICT (reference_id) DO NOTHING
           RETURNING id, reference_id AS "referenceId"`,
          [
            scope.companyId,
            actor.id,
            originMessageId ? 'WHATSAPP' : 'WEB',
            originMessageId ?? null,
            title,
            description,
            dueAt,
            target,
            unit,
            placement?.departmentId ?? null,
            referenceId,
            ...(shop === undefined ? [] : [shop]),
            ...(writesImportance ? [isImportant] : []),
          ],
        )
        .catch(invalidTaskDate);
      if (created) {
        task = created;
        break;
      }
    }
    if (!task)
      throw new ServiceUnavailableException(
        'Could not allocate a unique task reference ID. Try again.',
      );
    const assignments = employeeIds.length
      ? await this.insertStartedAssignments(
          manager,
          scope.companyId,
          task.id,
          actor.id,
          employeeIds,
        )
      : [];
    await this.insertTemporaryAssignments(
      manager,
      scope.companyId,
      task.id,
      actor.id,
      temporaryIds,
    );
    await recordAssignmentChange(
      manager,
      scope.companyId,
      task.id,
      actor.id,
      [],
      employeeIds,
      null,
      undefined,
      { previous: [], next: temporaryIds },
    );
    await this.rollup(manager, scope.companyId, task.id, true);
    if (assignments.length) await enqueueAssignments?.(assignments);
    return { id: task.id, referenceId: task.referenceId };
  }

  async writeWithAssignmentNotifications<T>(
    actor: Actor,
    companyId: string,
    write: (
      manager: EntityManager,
      scope: WorkScope,
      enqueue: EnqueueAssignments,
    ) => Promise<T>,
    origin: 'WEB' | 'WHATSAPP' = 'WEB',
  ): Promise<T> {
    const notifiers = [
      this.supervisorNotifications,
      this.employeeNotifications,
    ].filter((notifier) => notifier !== undefined);
    const committed = await this.core.scoped(
      actor,
      companyId,
      false,
      async (manager, scope) => {
        const notifications = notifiers.map((notifier) => ({
          notifier,
          intentIds: [] as string[],
        }));
        const result = await write(manager, scope, async (assignments) => {
          if (
            !assignments.length ||
            (actor.role !== 'ADMIN' &&
              !(origin === 'WHATSAPP' && actor.role === 'SUPERVISOR'))
          )
            return;
          const assignmentIds = assignments.map(({ id }) => id);
          for (const { notifier, intentIds } of notifications) {
            const queued = await notifier.enqueue(
              manager,
              scope.companyId,
              actor,
              assignmentIds,
            );
            intentIds.push(...queued);
          }
        });
        return { result, companyId: scope.companyId, notifications };
      },
    );
    for (const { notifier, intentIds } of committed.notifications) {
      if (intentIds.length)
        await notifier.dispatch(actor, committed.companyId, intentIds);
    }
    return committed.result;
  }

  async resumeWhatsAppAssignmentNotifications(
    actor: Actor,
    companyId: string,
    taskId: string,
  ): Promise<void> {
    this.core.requireTaskManager(actor);
    if (!this.employeeNotifications && !this.supervisorNotifications) return;
    const intents = await this.core.scoped(
      actor,
      companyId,
      false,
      async (manager, scope) => {
        const rows: { id: string; recipientRole: 'EMPLOYEE' | 'SUPERVISOR' }[] =
          await manager.query(
            `SELECT n.id, CASE WHEN n.outbound_intent_key = 'employee-assignment:' || a.id::text
               THEN 'EMPLOYEE' ELSE 'SUPERVISOR' END AS "recipientRole"
             FROM public.tasks t
             JOIN public.task_assignments a ON a.company_id = t.company_id AND a.task_id = t.id
             JOIN public.whatsapp_messages n ON n.company_id = a.company_id AND n.task_id = a.task_id
               AND n.assignment_id = a.id AND n.employee_id = a.employee_id
             WHERE t.company_id = $1 AND t.id = $2 AND t.created_by_user_id = $3
               AND t.origin = 'WHATSAPP' AND t.status <> 'COMPLETED'
               AND a.assigned_by_user_id = $3 AND a.unassigned_at IS NULL AND a.status <> 'COMPLETED'
               AND n.direction = 'OUTBOUND' AND n.kind = 'REPLY' AND n.state = 'QUEUED'
               AND (n.outbound_intent_key = 'employee-assignment:' || a.id::text
                 OR ($4::boolean AND n.outbound_intent_key = 'supervisor-assignment:' || a.id::text))`,
            [scope.companyId, id(taskId), actor.id, actor.role === 'ADMIN'],
          );
        return { companyId: scope.companyId, rows };
      },
    );
    const employeeIds = intents.rows
      .filter(({ recipientRole }) => recipientRole === 'EMPLOYEE')
      .map(({ id }) => id);
    const supervisorIds = intents.rows
      .filter(({ recipientRole }) => recipientRole === 'SUPERVISOR')
      .map(({ id }) => id);
    // Existing notifier leases claim these rows and handle concurrent replay.
    if (actor.role === 'ADMIN' && supervisorIds.length)
      await this.supervisorNotifications?.dispatch(
        actor,
        intents.companyId,
        supervisorIds,
      );
    if (employeeIds.length)
      await this.employeeNotifications?.dispatch(
        actor,
        intents.companyId,
        employeeIds,
      );
  }

  async create(
    authorization: string,
    companyId: string,
    body: Input & { items?: unknown },
  ) {
    const actor = await this.core.actor(authorization);
    this.core.requireTaskManager(actor);
    const write = async (
      manager: EntityManager,
      scope: WorkScope,
      enqueue: EnqueueAssignments,
    ) => {
      requireTaskBody(body);
      const createTask = (item: Input) =>
        this.createInCompany(
          manager,
          actor,
          scope,
          item,
          undefined,
          async (assignments) => {
            await notifyTaskAssignments(
              manager,
              scope.companyId,
              actor,
              'ASSIGNED',
              assignments,
            );
            await enqueue(assignments);
          },
        );
      if (body.items !== undefined) {
        if (
          !Array.isArray(body.items) ||
          !body.items.length ||
          body.items.length > 20
        ) {
          throw new BadRequestException('Enter between one and 20 tasks.');
        }
        if (body.items.some((item) => item?.repeat !== undefined)) {
          throw new BadRequestException(
            'Create one repeat schedule at a time.',
          );
        }
        const ids: string[] = [];
        for (const item of body.items) {
          ids.push((await createTask(item)).id);
        }
        return { ids };
      }
      const task = await createTask(body);
      return (await this.read(manager, scope, {}, task.id))[0];
    };
    return this.writeWithAssignmentNotifications(actor, companyId, write);
  }

  private async lockTask(
    manager: EntityManager,
    companyId: string,
    taskId: string,
    lock: 'UPDATE' | 'SHARE' = 'UPDATE',
    missingError?: Error,
  ) {
    const [task]: {
      id: string;
      status: string;
      department_id: string | null;
    }[] = await manager.query(
      `SELECT id, status, department_id FROM public.tasks WHERE company_id = $1 AND id = $2
       AND to_jsonb(tasks)->>'deleted_at' IS NULL FOR ${lock}`,
      [companyId, id(taskId)],
    );
    if (!task) throw missingError ?? new NotFoundException('Task not found.');
    return task;
  }

  private async forwardingSource(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    taskId: string,
    lock: 'UPDATE' | 'SHARE',
    { expectedAssignmentId, expectedDepartmentId }: ForwardContext = {},
    replayEmployeeId?: string,
    replayTemporaryEmployeeId?: string,
  ) {
    const task = await this.lockTask(manager, scope.companyId, taskId, lock);
    // Recheck the identity after acquiring company scope, which may have waited
    // for a concurrent organization or membership edit.
    const [source]: { id: string; retired: boolean; draftDone: boolean }[] =
      await manager.query(
        `SELECT a.id, a.unassigned_at IS NOT NULL AS retired,
         a.unassigned_at IS NULL AND EXISTS (
           SELECT 1 FROM public.task_progress_updates p WHERE p.company_id = a.company_id
             AND p.assignment_id = a.id AND p.recorded_by_user_id = $4 AND p.kind = 'COMPLETED'
             AND to_jsonb(p)->>'daily_draft' = 'true'
         ) AS "draftDone" FROM public.task_assignments a
       JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id AND e.is_active
       JOIN public.company_memberships m ON m.company_id = a.company_id AND m.employee_id = e.id
         AND m.role = 'SUPERVISOR' AND m.is_active
       JOIN public.users u ON u.id = m.user_id AND u.role = m.role AND u.is_active
       WHERE a.company_id = $1 AND a.task_id = $2 AND a.employee_id = $3
         AND m.user_id = $4 AND u.auth_version = $5 AND ${adminTaskAssignment('a')}
          AND ($6::uuid IS NULL OR a.id = $6)
          AND (a.unassigned_at IS NULL OR ($7::uuid IS NOT NULL AND
            ${hasForwardedTaskAssignment('a.company_id', 'a.task_id', 'source.id = a.id AND recipient.employee_id = $7 AND recipient.unassigned_at IS NULL')})
            ${
              replayTemporaryEmployeeId
                ? `OR EXISTS (
              SELECT 1 ${temporaryForwardingHistoryFrom('a.company_id', 'a.task_id')}
              AND source.id = a.id AND recipient.temporary_employee_id = $8 AND recipient.unassigned_at IS NULL
              AND h.actor_user_id = $4
            )`
                : ''
            })
       ORDER BY a.unassigned_at NULLS FIRST, a.id LIMIT 1
       FOR SHARE OF a, e, m, u`,
        [
          scope.companyId,
          task.id,
          scope.employeeId,
          actor.id,
          actor.auth_version,
          expectedAssignmentId ?? null,
          replayEmployeeId ?? null,
          ...(replayTemporaryEmployeeId ? [replayTemporaryEmployeeId] : []),
        ],
      );
    if (
      !source ||
      (task.department_id &&
        !scope.supervisorDepartmentIds?.includes(task.department_id))
    )
      throw new NotFoundException('Task not found.');
    if (!task.department_id)
      throw new ConflictException(
        'Choose a task department before forwarding.',
      );
    if (task.status === 'COMPLETED' || source.draftDone)
      throw new ConflictException('Completed tasks cannot be forwarded.');
    if (
      (expectedAssignmentId !== undefined &&
        expectedAssignmentId !== source.id) ||
      (expectedDepartmentId !== undefined &&
        expectedDepartmentId !== task.department_id)
    ) {
      throw new NotFoundException('Task not found.');
    }
    return {
      taskId: task.id,
      departmentId: task.department_id,
      sourceAssignmentId: source.id,
      retired: source.retired,
    };
  }

  async forwardCandidates(
    authorization: string,
    companyId: string,
    taskId: string,
    query: unknown,
    page?: unknown,
    assignmentType?: unknown,
  ) {
    const actor = await this.core.actor(authorization);
    if (actor.role !== 'SUPERVISOR') throw new ForbiddenException();
    if (assignmentType !== undefined && assignmentType !== 'TEMPORARY')
      throw new BadRequestException(
        'Choose a valid forwarding assignment type.',
      );
    const name = taskText(query === undefined ? '' : query, 80, false);
    const pagination = readPagination({
      page: taskQueryString(page, 'page'),
      perPage: String(maxForwardCandidates),
    });
    const offset = ((pagination?.page ?? 1) - 1) * maxForwardCandidates;
    if (!Number.isSafeInteger(offset)) {
      throw new BadRequestException('Invalid pagination.');
    }
    return this.core.scoped(actor, companyId, false, async (manager, scope) => {
      if (assignmentType === 'TEMPORARY') {
        const source = await this.forwardingSource(
          manager,
          actor,
          scope,
          taskId,
          'SHARE',
        );
        if (!(await this.taskSchema(manager)).temporaryAvailable)
          return { items: [], hasMore: false };
        const rows: { temporaryEmployeeId: string; name: string }[] =
          await manager.query(
            `SELECT te.id AS "temporaryEmployeeId", te.name FROM public.temporary_employees te
           WHERE te.company_id = $1 AND te.department_id = $2 AND te.is_active
             AND ($3 = '' OR strpos(lower(te.name), lower($3)) > 0)
             AND NOT EXISTS (
               SELECT 1 FROM public.task_assignments a WHERE a.company_id = te.company_id
                 AND a.task_id = $4 AND a.temporary_employee_id = te.id AND a.unassigned_at IS NULL
             )
           ORDER BY lower(te.name), te.id LIMIT $5 OFFSET $6`,
            [
              scope.companyId,
              source.departmentId,
              name,
              source.taskId,
              maxForwardCandidates + 1,
              offset,
            ],
          );
        return {
          items: rows.slice(0, maxForwardCandidates),
          hasMore: rows.length > maxForwardCandidates,
        };
      }
      const { items, hasMore } = await this.forwardCandidatesInCompany(
        manager,
        actor,
        scope,
        taskId,
        { limit: maxForwardCandidates, offset, search: name },
      );
      return { items, hasMore };
    });
  }

  async forwardCandidatesInCompany(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    taskId: string,
    {
      limit,
      offset,
      search,
      expectedAssignmentId,
      expectedDepartmentId,
      employeeId,
    }: ForwardCandidateQuery,
  ) {
    if (actor.role !== 'SUPERVISOR') throw new ForbiddenException();
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > maxForwardCandidates ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      throw new BadRequestException('Invalid pagination.');
    }
    const source = await this.forwardingSource(
      manager,
      actor,
      scope,
      taskId,
      'SHARE',
      { expectedAssignmentId, expectedDepartmentId },
    );
    const candidates = await readForwardCandidates(
      manager,
      scope.companyId,
      source.taskId,
      source.departmentId,
      { limit, offset, search, employeeId },
    );
    return { ...candidates, departmentId: source.departmentId };
  }

  async reportCollectors(
    authorization: string,
    companyId: string,
    taskId: string,
    query: { assignmentId?: unknown; q?: unknown; page?: unknown },
  ) {
    const actor = await this.core.actor(authorization);
    if (actor.role !== 'SUPERVISOR') throw new ForbiddenException();
    const assignment =
      query.assignmentId === undefined ? null : id(query.assignmentId);
    const search = taskText(query.q ?? '', 80, false);
    const page = readPagination({
      page: taskQueryString(query.page, 'page'),
      perPage: String(maxForwardCandidates),
    });
    const offset = ((page?.page ?? 1) - 1) * maxForwardCandidates;
    if (!Number.isSafeInteger(offset))
      throw new BadRequestException('Invalid pagination.');
    return this.core.scoped(actor, companyId, false, async (manager, scope) => {
      if (!(await this.taskSchema(manager)).reportingAvailable)
        throw new ServiceUnavailableException(
          'Report collectors are unavailable until the database is updated.',
        );
      let departmentId: string;
      if (assignment) {
        const task = await this.lockTask(
          manager,
          scope.companyId,
          taskId,
          'SHARE',
        );
        if (!scope.supervisorDepartmentIds?.includes(task.department_id))
          throw new NotFoundException('Reporting assignment not found.');
        await managedReportingAssignment(
          manager,
          scope.companyId,
          task.id,
          assignment,
          actor.id,
        );
        departmentId = task.department_id;
      } else {
        departmentId = (
          await this.forwardingSource(manager, actor, scope, taskId, 'SHARE')
        ).departmentId;
      }
      const rows: { employeeId: string; name: string }[] = await manager.query(
        `SELECT e.id AS "employeeId", e.name ${forwardRecipients}
         AND ($3 = '' OR strpos(lower(e.name),lower($3)) > 0)
         ORDER BY lower(e.name),e.id LIMIT $4 OFFSET $5`,
        [
          scope.companyId,
          departmentId,
          search,
          maxForwardCandidates + 1,
          offset,
        ],
      );
      return {
        items: rows.slice(0, maxForwardCandidates),
        hasMore: rows.length > maxForwardCandidates,
      };
    });
  }

  async changeReportCollector(
    authorization: string,
    companyId: string,
    taskId: string,
    assignmentId: string,
    body: { collectorEmployeeId: unknown; revision: number },
  ) {
    const actor = await this.core.actor(authorization);
    if (actor.role !== 'SUPERVISOR') throw new ForbiddenException();
    requireTaskBody(body);
    if (
      Object.keys(body).some(
        (key) => key !== 'revision' && key !== 'collectorEmployeeId',
      ) ||
      body.collectorEmployeeId === undefined ||
      !Number.isSafeInteger(body.revision) ||
      body.revision < 1
    )
      throw new BadRequestException(
        'Specify a collector and the current revision.',
      );
    const collector =
      body.collectorEmployeeId === null ? null : id(body.collectorEmployeeId);
    const assignment = id(assignmentId);
    return this.core.scoped(actor, companyId, false, async (manager, scope) => {
      const schema = await this.taskSchema(manager);
      if (!schema.reportingAvailable)
        throw new ServiceUnavailableException(
          'Report collectors are unavailable until the database is updated.',
        );
      await lockHierarchyCompany(manager, scope.companyId);
      const task = await this.lockTask(manager, scope.companyId, taskId);
      if (
        !task.department_id ||
        !scope.supervisorDepartmentIds?.includes(task.department_id)
      )
        throw new NotFoundException('Reporting assignment not found.');
      return changeCollector(
        manager,
        scope.companyId,
        task.id,
        task.department_id,
        assignment,
        actor.id,
        collector,
        body.revision,
        schema.reschedulesAvailable,
      );
    });
  }

  async forward(
    authorization: string,
    companyId: string,
    taskId: string,
    body: {
      employeeId?: unknown;
      temporaryEmployeeId?: unknown;
      collectorEmployeeId?: unknown;
    },
  ) {
    const actor = await this.core.actor(authorization);
    if (actor.role !== 'SUPERVISOR') throw new ForbiddenException();
    requireTaskBody(body);
    const keys = Object.keys(body);
    const temporary = Object.prototype.hasOwnProperty.call(
      body,
      'temporaryEmployeeId',
    );
    if (
      !keys.length ||
      keys.some((key) =>
        temporary
          ? key !== 'temporaryEmployeeId' && key !== 'collectorEmployeeId'
          : key !== 'employeeId',
      )
    )
      throw new BadRequestException(
        'Specify one employee to forward the task to.',
      );
    const collector =
      body.collectorEmployeeId == null ? null : id(body.collectorEmployeeId);
    const employeeId = id(
      temporary ? body.temporaryEmployeeId : body.employeeId,
    );

    return this.core.scoped(actor, companyId, false, async (manager, scope) => {
      const result = temporary
        ? await this.forwardTemporaryInCompany(
            manager,
            actor,
            scope,
            taskId,
            employeeId,
            collector,
            body.collectorEmployeeId !== undefined,
          )
        : await this.forwardInCompany(
            manager,
            actor,
            scope,
            taskId,
            employeeId,
          );
      if (
        result.added &&
        'assignmentId' in result &&
        typeof result.assignmentId === 'string'
      ) {
        await notifyTaskAssignments(
          manager,
          scope.companyId,
          actor,
          'FORWARDED',
          [{ id: result.assignmentId }],
        );
      }
      return { task: result.task, added: result.added };
    });
  }

  private async forwardTemporaryInCompany(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    taskId: string,
    temporaryEmployeeId: string,
    collector: string | null,
    explicitCollector: boolean,
  ) {
    const schema = await this.taskSchema(manager);
    if (!schema.temporaryAvailable)
      throw new ServiceUnavailableException(
        'Temporary assignments are unavailable until the database is updated.',
      );
    if (collector && !schema.reportingAvailable)
      throw new ServiceUnavailableException(
        'Report collectors are unavailable until the database is updated.',
      );
    if (schema.reportingAvailable)
      await lockHierarchyCompany(manager, scope.companyId);
    const source = await this.forwardingSource(
      manager,
      actor,
      scope,
      taskId,
      'UPDATE',
      {},
      undefined,
      temporaryEmployeeId,
    );
    if (source.retired) {
      if (schema.reportingAvailable && explicitCollector) {
        const [prior] = await manager.query(
          `SELECT 1 FROM public.temporary_reporting_responsibilities r
           JOIN public.task_assignments a ON a.company_id = r.company_id AND a.id = r.assignment_id
           WHERE r.company_id = $1 AND r.task_id = $2 AND a.temporary_employee_id = $3 AND a.unassigned_at IS NULL
             AND r.supervisor_user_id = $4 AND r.collector_employee_id IS NOT DISTINCT FROM $5::uuid`,
          [
            scope.companyId,
            source.taskId,
            temporaryEmployeeId,
            actor.id,
            collector,
          ],
        );
        if (!prior)
          throw new ConflictException(
            'This task was already forwarded. Refresh the task.',
          );
      }
      const [task] = await this.read(
        manager,
        scope,
        {},
        source.taskId,
        false,
        actor,
      );
      return { task, added: false };
    }
    const company = scope.companyId;
    await this.verifyTemporaryAssignees(manager, scope, source, [
      temporaryEmployeeId,
    ]);
    const roster = await this.activeAssignmentRoster(
      manager,
      company,
      source.taskId,
      true,
    );
    const temporaryIds = roster.flatMap(({ temporary_employee_id }) =>
      temporary_employee_id ? [temporary_employee_id] : [],
    );
    if (temporaryIds.includes(temporaryEmployeeId)) {
      if (collector)
        throw new ConflictException(
          'This temporary employee already has this task.',
        );
      const [task] = await this.read(
        manager,
        scope,
        {},
        source.taskId,
        false,
        actor,
      );
      return { task, added: false };
    }
    await verifyCollector(manager, company, source.departmentId, collector);
    const reporters =
      schema.reschedulesAvailable && temporaryIds.length
        ? await frozenTemporaryReporters(manager, company, source.taskId)
        : undefined;
    const [assignment] = await this.insertTemporaryAssignments(
      manager,
      company,
      source.taskId,
      actor.id,
      [temporaryEmployeeId],
    );
    if (schema.reportingAvailable) {
      await manager.query(
        `INSERT INTO public.temporary_reporting_responsibilities
          (company_id, task_id, assignment_id, supervisor_user_id, admin_user_id, collector_employee_id)
         SELECT company_id, task_id, $3, $4, assigned_by_user_id, $5 FROM public.task_assignments
         WHERE company_id = $1 AND task_id = $2 AND id = $6`,
        [
          company,
          source.taskId,
          assignment.id,
          actor.id,
          collector,
          source.sourceAssignmentId,
        ],
      );
      if (collector)
        await notifyReportingChange(
          manager,
          company,
          source.taskId,
          assignment.id,
          1,
          null,
          collector,
        );
    }
    await manager.query(
      `UPDATE public.task_assignments
         SET unassigned_at = GREATEST(clock_timestamp(), assigned_at, started_at, completed_at),
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND task_id = $2 AND id = $3 AND unassigned_at IS NULL`,
      [company, source.taskId, source.sourceAssignmentId],
    );
    if (schema.reschedulesAvailable)
      await cancelAssignmentReschedules(manager, company, source.taskId, [
        source.sourceAssignmentId,
      ]);
    const internal = roster.filter(({ employee_id }) => employee_id !== null);
    await recordAssignmentChange(
      manager,
      company,
      source.taskId,
      actor.id,
      internal.map(({ employee_id }) => employee_id),
      internal
        .filter(({ id }) => id !== source.sourceAssignmentId)
        .map(({ employee_id }) => employee_id),
      source.departmentId,
      {
        temporaryEmployeeId,
        assignmentId: assignment.id,
        sourceAssignmentId: source.sourceAssignmentId,
      },
      { previous: temporaryIds, next: [...temporaryIds, temporaryEmployeeId] },
    );
    await verifyFrozenTemporaryReporters(
      manager,
      company,
      source.taskId,
      reporters,
    );
    await this.rollup(manager, company, source.taskId);
    const [task] = await this.read(
      manager,
      scope,
      {},
      source.taskId,
      false,
      actor,
    );
    return { task, added: true };
  }

  async forwardInCompany(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    taskId: string,
    selectedEmployeeId: string,
    context: ForwardContext = {},
  ) {
    if (actor.role !== 'SUPERVISOR') throw new ForbiddenException();
    const employeeId = id(selectedEmployeeId);
    const source = await this.forwardingSource(
      manager,
      actor,
      scope,
      taskId,
      'UPDATE',
      context,
      employeeId,
    );
    if (source.retired) {
      const [task] = await this.read(manager, scope, {}, source.taskId);
      return { task, added: false, assignmentId: undefined };
    }
    const [recipient] = await manager.query(
      `SELECT e.id ${forwardRecipients} AND e.id = $3 FOR SHARE OF e, m, u`,
      [scope.companyId, source.departmentId, employeeId],
    );
    if (!recipient)
      throw new ConflictException(
        'Choose an active employee in the task department.',
      );

    const schema = await this.taskSchema(manager);
    const roster = await this.activeAssignmentRoster(
      manager,
      scope.companyId,
      source.taskId,
      schema.temporaryAvailable,
    );
    const internal = roster.filter((row) => row.employee_id !== null);
    const previous = internal.map(({ employee_id }) => employee_id);
    const temporaryIds = roster.flatMap(({ temporary_employee_id }) =>
      temporary_employee_id ? [temporary_employee_id] : [],
    );
    if (previous.includes(employeeId)) {
      const [task] = await this.read(manager, scope, {}, source.taskId);
      return { task, added: false, assignmentId: undefined };
    }
    // Order the recipient's assignment timestamp against the recipient's daily receipt.
    await lockEmployeeDay(manager, { companyId: scope.companyId, employeeId });
    const reporters =
      schema.reschedulesAvailable && temporaryIds.length
        ? await frozenTemporaryReporters(
            manager,
            scope.companyId,
            source.taskId,
          )
        : undefined;
    const [assignment] = await this.insertStartedAssignments(
      manager,
      scope.companyId,
      source.taskId,
      actor.id,
      [employeeId],
    );
    if (assignment) {
      await manager.query(
        `UPDATE public.task_assignments
         SET unassigned_at = GREATEST(clock_timestamp(), assigned_at, started_at, completed_at),
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND task_id = $2 AND id = $3 AND unassigned_at IS NULL`,
        [scope.companyId, source.taskId, source.sourceAssignmentId],
      );
      if (schema.reschedulesAvailable)
        await cancelAssignmentReschedules(
          manager,
          scope.companyId,
          source.taskId,
          [source.sourceAssignmentId],
        );
      await recordAssignmentChange(
        manager,
        scope.companyId,
        source.taskId,
        actor.id,
        previous,
        [
          ...internal
            .filter(
              ({ id: assignmentId }) =>
                assignmentId !== source.sourceAssignmentId,
            )
            .map(({ employee_id }) => employee_id),
          employeeId,
        ],
        source.departmentId,
        {
          employeeId,
          assignmentId: assignment.id,
          sourceAssignmentId: source.sourceAssignmentId,
        },
        { previous: temporaryIds, next: temporaryIds },
      );
      await verifyFrozenTemporaryReporters(
        manager,
        scope.companyId,
        source.taskId,
        reporters,
      );
      await this.rollup(manager, scope.companyId, source.taskId);
    }
    const [task] = await this.read(manager, scope, {}, source.taskId);
    return { task, added: !!assignment, assignmentId: assignment?.id };
  }

  private async rollup(
    manager: EntityManager,
    companyId: string,
    taskId: string,
    initial = false,
  ) {
    await manager.query(
      `WITH state AS (
         SELECT bool_and(status = 'COMPLETED') AS done, min(started_at) AS started,
                max(completed_at) AS completed
         FROM public.task_assignments WHERE company_id = $1 AND task_id = $2 AND unassigned_at IS NULL
       )
       UPDATE public.tasks t SET
          status = CASE WHEN state.done THEN 'COMPLETED'::public.work_status ELSE 'IN_PROGRESS'::public.work_status END,
          started_at = CASE WHEN $3 THEN COALESCE(state.started, t.started_at) ELSE COALESCE(t.started_at, state.started) END,
         completed_at = CASE WHEN state.done THEN state.completed ELSE NULL END, updated_at = now()
       FROM state WHERE t.company_id = $1 AND t.id = $2`,
      [companyId, taskId, initial],
    );
  }

  private async rosterForUpdate(
    manager: EntityManager,
    scope: WorkScope,
    task: { id: string; department_id: string | null },
    placement: TaskPlacement | null,
    current: ActiveAssignment[],
    submittedIds: string[],
    temporaryIds: string[],
    removalIds: string[],
    reassignIds: string[],
    temporaryAvailable: boolean,
  ) {
    const { companyId } = scope;
    const internal = current.filter((row) => row.employee_id !== null);
    const { active, removedEmployeeIds } = await forwardedTaskAssignments(
      manager,
      companyId,
      task.id,
      submittedIds,
    );
    if (temporaryAvailable && submittedIds.length) {
      const transferredSources: { employee_id: string }[] = await manager.query(
        `SELECT DISTINCT source.employee_id
         ${temporaryForwardingHistoryFrom('$1', '$2')}
           AND source.unassigned_at IS NOT NULL AND source.employee_id = ANY($3::uuid[])`,
        [companyId, task.id, submittedIds],
      );
      for (const { employee_id } of transferredSources)
        removedEmployeeIds.add(employee_id);
    }
    const protectedIds = new Set(active.map((row) => row.assignmentId));
    if (removalIds.some((assignmentId) => !protectedIds.has(assignmentId)))
      throw new ConflictException(
        'The forwarded assignments changed. Reload the task before removing an assignee.',
      );

    const submitted = new Set(submittedIds);
    const removals = new Set(removalIds);
    if (
      active.some(
        (row) =>
          removals.has(row.assignmentId) && submitted.has(row.employeeId),
      )
    )
      throw new BadRequestException(
        'Do not select an employee you are removing from a forwarded assignment.',
      );
    if (reassignIds.some((employeeId) => !submitted.has(employeeId)))
      throw new BadRequestException(
        'Explicitly reassigned employees must also be selected as assignees.',
      );

    const retainedForwarded = active.filter(
      (row) => !removals.has(row.assignmentId),
    );
    const protectedEmployees = new Set(active.map((row) => row.employeeId));
    const ordinaryIds = submittedIds.filter(
      (employeeId) => !protectedEmployees.has(employeeId),
    );
    const currentEmployeeIds = new Set(internal.map((row) => row.employee_id));
    const explicitReassignments = new Set(reassignIds);
    if (
      ordinaryIds.some(
        (employeeId) =>
          removedEmployeeIds.has(employeeId) &&
          !currentEmployeeIds.has(employeeId) &&
          !explicitReassignments.has(employeeId),
      )
    )
      throw new ConflictException(
        'An assignment ended through forwarding or removal. Reload the task and explicitly reassign the employee to add them again.',
      );

    const employeeIds = [
      ...ordinaryIds,
      ...retainedForwarded.map((row) => row.employeeId),
    ];
    checkRosterSize(employeeIds, temporaryIds);

    if (
      placement &&
      placement.departmentId !== task.department_id &&
      retainedForwarded.length
    ) {
      const inDestination: { employee_id: string }[] = await manager.query(
        `SELECT employee_id FROM public.employee_departments
         WHERE company_id = $1 AND department_id = $2 AND employee_id = ANY($3::uuid[])`,
        [
          companyId,
          placement.departmentId,
          retainedForwarded.map((row) => row.employeeId),
        ],
      );
      if (inDestination.length !== retainedForwarded.length)
        throw new ConflictException(
          'Forwarded assignees must belong to the destination department. Explicitly remove those outside the department before moving the task.',
        );
    }
    if (ordinaryIds.length)
      await this.verifyAssignees(
        manager,
        scope,
        ordinaryIds,
        task.id,
        placement,
      );

    const effectiveIds = new Set(employeeIds);
    const effectiveTemporaryIds = new Set(temporaryIds);
    return {
      employeeIds,
      retainedForwarded,
      previousEmployeeIds: [...currentEmployeeIds],
      unassignedIds: current
        .filter((row) =>
          row.employee_id !== null
            ? !effectiveIds.has(row.employee_id)
            : !effectiveTemporaryIds.has(row.temporary_employee_id),
        )
        .map((row) => row.id),
      addedEmployeeIds: ordinaryIds.filter(
        (employeeId) => !currentEmployeeIds.has(employeeId),
      ),
    };
  }

  async update(
    authorization: string,
    companyId: string,
    taskId: string,
    body: UpdateInput,
  ) {
    const actor = await this.core.actor(authorization);
    this.core.requireTaskManager(actor);
    const write = async (
      manager: EntityManager,
      scope: WorkScope,
      enqueue: EnqueueAssignments,
    ) => {
      requireTaskBody(body);
      rejectDirectStatus(body);
      const removalIds = optionalTaskEditIds(
        body.removeForwardedAssignmentIds,
        'removeForwardedAssignmentIds',
      );
      const reassignIds = optionalTaskEditIds(
        body.reassignEmployeeIds,
        'reassignEmployeeIds',
      );
      if (removalIds.length) this.core.requireOwner(actor);
      // Supervisor scope already takes this lock. Take it before the task on
      // Admin edits as well so forwarding and placement validation cannot invert it.
      if (actor.role === 'ADMIN')
        await manager.query(
          'SELECT id FROM public.companies WHERE id = $1 FOR SHARE',
          [scope.companyId],
        );
      const task = await this.lockTask(manager, scope.companyId, taskId);
      let visibleTemporaryIds: string[] | undefined;
      if (actor.role === 'SUPERVISOR') {
        const [existing] = await this.read(manager, scope, {}, taskId);
        if (!existing?.canManage)
          throw new NotFoundException('Task not found.');
        visibleTemporaryIds = existing.temporaryEmployeeIds ?? [];
      }
      if (task.status === 'COMPLETED')
        throw new ConflictException('Completed tasks cannot be edited.');
      const schema = await this.taskSchema(manager);
      const isImportant = importanceForWrite(
        body.isImportant,
        body.isImportant !== undefined && schema.importanceAvailable,
      );
      const writesImportance = isImportant !== undefined;
      const current = await this.activeAssignmentRoster(
        manager,
        scope.companyId,
        task.id,
        schema.temporaryAvailable,
      );
      const previousTemporaryIds = current.flatMap(
        ({ temporary_employee_id }) =>
          temporary_employee_id ? [temporary_employee_id] : [],
      );
      const temporaryIds =
        body.temporaryEmployeeIds === undefined
          ? previousTemporaryIds
          : [
              ...new Set([
                ...optionalTaskEditIds(
                  body.temporaryEmployeeIds,
                  'temporaryEmployeeIds',
                ),
                ...previousTemporaryIds.filter(
                  (employeeId) =>
                    visibleTemporaryIds &&
                    !visibleTemporaryIds.includes(employeeId),
                ),
              ]),
            ];
      const submittedIds =
        body.assignedEmployeeIds === undefined &&
        (body.temporaryEmployeeIds !== undefined || previousTemporaryIds.length)
          ? current.flatMap(({ id, employee_id }) =>
              employee_id && !removalIds.includes(id) ? [employee_id] : [],
            )
          : assignees(body.assignedEmployeeIds, true);
      const existingPlacement = task.department_id
        ? { departmentId: task.department_id }
        : null;
      const placement = temporaryIds.length
        ? this.temporaryPlacement(body, scope, existingPlacement)
        : this.submittedPlacement(body, existingPlacement);
      if (placement?.departmentId)
        await this.validatePlacement(manager, scope, placement, true, true);
      const keepTemporary = temporaryIds.some((id) =>
        previousTemporaryIds.includes(id),
      );
      if (keepTemporary && placement.departmentId !== task.department_id)
        throw new ConflictException(
          'Remove existing temporary assignees before moving the task to another department.',
        );
      const addedTemporaryIds = temporaryIds.filter(
        (id) => !previousTemporaryIds.includes(id),
      );
      if (addedTemporaryIds.length) {
        if (!schema.temporaryAvailable)
          throw new ServiceUnavailableException(
            'Temporary assignments are unavailable until the database is updated.',
          );
        await this.verifyTemporaryAssignees(
          manager,
          scope,
          placement,
          addedTemporaryIds,
        );
      }
      const shop = await this.explicitShop(
        manager,
        scope,
        body.shopId,
        placement,
      );
      const shopValue =
        shop === undefined
          ? `CASE WHEN department_id IS DISTINCT FROM $8::uuid THEN COALESCE(
             (SELECT subcategory_id FROM public.departments WHERE company_id = $1 AND id = $8),
             shop_id) ELSE shop_id END`
          : '$10';
      const importanceParam = shop === undefined ? 10 : 11;
      const roster = await this.rosterForUpdate(
        manager,
        scope,
        task,
        placement,
        current,
        submittedIds,
        temporaryIds,
        removalIds,
        reassignIds,
        schema.temporaryAvailable,
      );
      const target = quantity(body.targetQuantity);
      const unit = quantityUnit(body.quantityUnit);
      if ((target === null) !== (unit === null) || target === 0)
        throw new BadRequestException(
          'Enter a positive target quantity and unit together.',
        );
      const updateQuantity =
        body.targetQuantity !== undefined || body.quantityUnit !== undefined;
      const updateDueDate = body.dueDate !== undefined;
      // Only legacy jobs without a fixed department derive their whole-task
      // review scope from siblings. Removing a sibling cannot narrow that scope.
      const priorRoutes =
        schema.reschedulesAvailable &&
        !task.department_id &&
        !placement?.departmentId &&
        roster.addedEmployeeIds.length
          ? await routedRequests(
              manager,
              scope.companyId,
              taskId,
              roster.unassignedIds,
            )
          : [];
      const reporters =
        schema.reschedulesAvailable &&
        keepTemporary &&
        (roster.addedEmployeeIds.length || roster.unassignedIds.length)
          ? await frozenTemporaryReporters(manager, scope.companyId, taskId)
          : undefined;
      if (
        schema.reschedulesAvailable &&
        task.department_id !== (placement?.departmentId ?? null)
      )
        await ensureRescheduleRoutingCanChange(
          manager,
          scope.companyId,
          taskId,
          current
            .filter(({ id }) => !roster.unassignedIds.includes(id))
            .map(({ id }) => id),
        );
      const dueAt = deadline(body.dueDate);
      await manager
        .query(
          `UPDATE public.tasks SET title = $3, description = $4,
          due_at = CASE WHEN ${updateDueDate} THEN $5::timestamptz ELSE due_at END,
          target_quantity = CASE WHEN $9::boolean THEN $6 ELSE target_quantity END,
          quantity_unit = CASE WHEN $9::boolean THEN $7 ELSE quantity_unit END,
          updated_at = now(), department_id = $8,
          shop_id = ${shopValue}${writesImportance ? `, is_important = $${importanceParam}` : ''}
        WHERE company_id = $1 AND id = $2`,
          [
            scope.companyId,
            taskId,
            taskText(body.title, 255),
            taskText(body.description ?? '', 10000, false),
            dueAt,
            target,
            unit,
            placement?.departmentId ?? null,
            updateQuantity,
            ...(shop === undefined ? [] : [shop]),
            ...(writesImportance ? [isImportant] : []),
          ],
        )
        .catch(invalidTaskDate);
      await manager.query(
        `UPDATE public.task_assignments SET unassigned_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE company_id = $1 AND task_id = $2 AND unassigned_at IS NULL AND id = ANY($3::uuid[])`,
        [scope.companyId, taskId, roster.unassignedIds],
      );
      if (schema.reschedulesAvailable)
        await cancelAssignmentReschedules(
          manager,
          scope.companyId,
          taskId,
          roster.unassignedIds,
        );
      const assignments = await this.insertStartedAssignments(
        manager,
        scope.companyId,
        taskId,
        actor.id,
        roster.addedEmployeeIds,
      );
      await this.insertTemporaryAssignments(
        manager,
        scope.companyId,
        taskId,
        actor.id,
        addedTemporaryIds,
      );
      await recordAssignmentChange(
        manager,
        scope.companyId,
        taskId,
        actor.id,
        roster.previousEmployeeIds,
        roster.employeeIds,
        task.department_id,
        undefined,
        { previous: previousTemporaryIds, next: temporaryIds },
      );
      await verifyFrozenTemporaryReporters(
        manager,
        scope.companyId,
        taskId,
        reporters,
      );
      if (priorRoutes.length) {
        const currentRoutes = await routedRequests(
          manager,
          scope.companyId,
          taskId,
          [],
        );
        if (priorRoutes.some((id) => !currentRoutes.includes(id)))
          throw new ConflictException(
            'The roster change would remove the Supervisor review route for a frozen assignment.',
          );
      }
      await this.rollup(manager, scope.companyId, taskId);
      await enqueue(assignments);
      const [updated] = await this.read(manager, scope, {}, taskId);
      return actor.role === 'ADMIN' && roster.retainedForwarded.length
        ? { ...updated, forwardedAssignments: roster.retainedForwarded }
        : updated;
    };
    return this.writeWithAssignmentNotifications(actor, companyId, write);
  }

  async deleteTask(authorization: string, companyId: string, taskId: string) {
    const actor = await this.core.actor(authorization);
    this.core.requireTaskManager(actor);
    const taskKey = id(taskId);
    return this.core.scoped(
      actor,
      companyId,
      actor.role === 'ADMIN',
      async (manager, scope) => {
        const schema = await this.taskSchema(manager);
        if (!schema.deletionAvailable)
          throw new ServiceUnavailableException(
            'Task deletion is not available yet.',
          );
        if (actor.role === 'ADMIN')
          await manager.query(
            'SELECT id FROM public.companies WHERE id = $1 FOR SHARE',
            [scope.companyId],
          );
        const task = await this.lockTask(manager, scope.companyId, taskKey);
        const [visible] = await this.read(
          manager,
          scope,
          {},
          taskKey,
          false,
          actor,
        );
        if (!visible?.canDelete) throw new NotFoundException('Task not found.');
        if (schema.reschedulesAvailable)
          await cancelAssignmentReschedules(
            manager,
            scope.companyId,
            task.id,
            null,
          );

        const key = [scope.companyId, task.id];
        await manager.query(
          `UPDATE public.tasks SET deleted_at = clock_timestamp(), deleted_by_user_id = $3
           WHERE company_id = $1 AND id = $2`,
          [...key, actor.id],
        );
        await notifyTaskDeletion(manager, scope.companyId, task.id, actor);
        const retired: {
          employee_id: string | null;
          temporary_employee_id: string | null;
        }[] = await manager.query(
          `WITH retired AS (
             UPDATE public.task_assignments a
             SET unassigned_at = GREATEST(t.deleted_at, a.assigned_at, a.started_at, a.completed_at),
                 updated_at = t.deleted_at
             FROM public.tasks t
             WHERE t.company_id = $1 AND t.id = $2 AND a.company_id = t.company_id
               AND a.task_id = t.id AND a.unassigned_at IS NULL
             RETURNING a.employee_id, a.temporary_employee_id
           ) SELECT * FROM retired`,
          key,
        );
        await recordAssignmentChange(
          manager,
          scope.companyId,
          task.id,
          actor.id,
          retired.flatMap(({ employee_id }) =>
            employee_id ? [employee_id] : [],
          ),
          [],
          task.department_id,
          undefined,
          {
            previous: retired.flatMap(({ temporary_employee_id }) =>
              temporary_employee_id ? [temporary_employee_id] : [],
            ),
            next: [],
          },
        );
      },
    );
  }

  private async employeeDailyActor(authorization: string) {
    const actor = await this.core.actor(authorization);
    if (actor.role !== 'EMPLOYEE') throw new ForbiddenException();
    return actor;
  }

  async dailyUpdate(authorization: string, company: string, date?: unknown) {
    const actor = await this.employeeDailyActor(authorization);
    const localDate = parseDailyUpdateDate(date);
    return this.core.scoped(actor, company, false, async (manager, scope) => {
      const schema = await this.taskSchema(manager);
      return employeeDailySummary(
        manager,
        scope,
        actor.id,
        localDate,
        schema.hierarchyAvailable,
        schema.reportingAvailable,
        schema.reschedulesAvailable,
      );
    });
  }

  async submitDailyUpdate(
    authorization: string,
    company: string,
    body?: { localDate?: unknown },
  ) {
    const actor = await this.employeeDailyActor(authorization);
    if (body !== undefined) {
      requireTaskBody(body);
      if (Object.keys(body).some((key) => key !== 'localDate'))
        throw new BadRequestException('Specify only the daily update date.');
    }
    const localDate = parseDailyUpdateDate(body?.localDate);
    return this.core.scoped(actor, company, false, async (manager, scope) => {
      const schema = await this.taskSchema(manager);
      return submitEmployeeDay(
        manager,
        scope,
        actor.id,
        localDate,
        schema.hierarchyAvailable,
        schema.reportingAvailable,
        schema.reschedulesAvailable,
        schema.dailyDraftsAvailable
          ? (taskId) => this.rollup(manager, scope.companyId, taskId)
          : undefined,
      );
    });
  }

  async hierarchy(authorization: string, company: string, date?: unknown) {
    const actor = await this.core.actor(authorization);
    return this.core.scoped(
      actor,
      company,
      actor.role === 'ADMIN',
      async (manager, scope) => {
        if (!(await hierarchyAvailable(manager)))
          throw new ServiceUnavailableException(
            'Task review is not available yet.',
          );
        return readHierarchy({ manager, actor, scope }, date);
      },
    );
  }

  async hierarchyUpdate(
    authorization: string,
    company: string,
    input: unknown,
    upload?: Parameters<typeof completionPhoto>[0],
  ) {
    const actor = await this.core.actor(authorization);
    return this.core.scoped(actor, company, false, (manager, scope) =>
      addHierarchyUpdate({ manager, actor, scope }, input, upload),
    );
  }

  async hierarchyRejection(
    authorization: string,
    company: string,
    input: unknown,
    bulk: boolean,
  ) {
    const actor = await this.core.actor(authorization);
    this.core.requireTaskManager(actor);
    return this.core.scoped(
      actor,
      company,
      actor.role === 'ADMIN',
      (manager, scope) =>
        rejectHierarchyItems({ manager, actor, scope }, input, bulk, (taskId) =>
          this.rollup(manager, scope.companyId, taskId),
        ),
    );
  }

  async hierarchyReport(
    authorization: string,
    company: string,
    input: unknown,
  ) {
    const actor = await this.core.actor(authorization);
    if (actor.role !== 'SUPERVISOR') throw new ForbiddenException();
    return this.core.scoped(actor, company, false, (manager, scope) =>
      submitHierarchyReport({ manager, actor, scope }, input, (taskId) =>
        this.rollup(manager, scope.companyId, taskId),
      ),
    );
  }

  async hierarchyPhoto(authorization: string, company: string, itemId: string) {
    const actor = await this.core.actor(authorization);
    const itemKey = id(itemId);
    const photo = await this.core.scoped(
      actor,
      company,
      actor.role === 'ADMIN',
      async (manager, scope) => {
        if (!(await hierarchyAvailable(manager)))
          throw new ServiceUnavailableException(
            'Task review is not available yet.',
          );
        const item = await this.lockVisibleHierarchyItem(
          manager,
          actor,
          scope,
          itemKey,
        );
        return taskHistoryPhoto(
          manager,
          {
            ...scope,
            employeeId: item.temporaryEmployeeId ? null : item.employeeId,
            supervisorDepartmentIds: undefined,
          },
          item.taskId,
          item.progressUpdateId,
          Boolean(item.temporaryEmployeeId),
        );
      },
    );
    return this.streamHistoryPhoto(photo);
  }

  async hierarchyEventPhoto(
    authorization: string,
    company: string,
    eventId: string,
  ) {
    const actor = await this.core.actor(authorization);
    const eventKey = id(eventId);
    const photo = await this.core.scoped(
      actor,
      company,
      actor.role === 'ADMIN',
      async (manager, scope) => {
        if (
          actor.role === 'EMPLOYEE' ||
          !(await supervisorUpdatePhotoAvailable(manager))
        )
          throw new NotFoundException('Photo not found.');
        const [event]: { itemId: string }[] = await manager.query(
          `SELECT item_id AS "itemId" FROM public.task_hierarchy_events
           WHERE company_id = $1 AND id = $2 AND item_id IS NOT NULL
             AND event_type = 'SUPERVISOR_UPDATE' AND actor_role = 'SUPERVISOR' AND photo_mime IS NOT NULL`,
          [scope.companyId, eventKey],
        );
        if (!event) throw new NotFoundException('Photo not found.');
        const item = await this.lockVisibleHierarchyItem(
          manager,
          actor,
          scope,
          event.itemId,
        );
        const [attachment]: { bytes: Buffer; mime: string }[] =
          await manager.query(
            `SELECT photo_bytes AS bytes, photo_mime AS mime FROM public.task_hierarchy_events
           WHERE company_id = $1 AND id = $2 AND item_id = $3 AND photo_mime IS NOT NULL`,
            [scope.companyId, eventKey, item.id],
          );
        if (!attachment) throw new NotFoundException('Photo not found.');
        return attachment;
      },
    );
    return new StreamableFile(photo.bytes, { type: photo.mime });
  }

  private async lockVisibleHierarchyItem(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    itemId: string,
  ) {
    const context = { manager, actor, scope };
    const [candidate] = await readHierarchyItems(context, [itemId]);
    if (!candidate) throw new NotFoundException('Review item not found.');
    await this.lockTask(manager, scope.companyId, candidate.taskId, 'SHARE');
    const [item] = await readHierarchyItems(context, [itemId]);
    if (!item) throw new NotFoundException('Review item not found.');
    return item;
  }

  async temporaryProgress(
    authorization: string,
    companyId: string,
    taskId: string,
    assignmentId: string,
    body: TemporaryProgressInput,
    upload?: Parameters<typeof completionPhoto>[0],
  ) {
    const actor = await this.progressActor(authorization);
    const assignmentKey = id(assignmentId);
    requireTaskBody(body);
    rejectDirectStatus(body);
    const action = progressAction(body.action);
    const reason = progressReason(action, body.incompleteReason);
    const note =
      body.note === undefined ? null : taskText(body.note, 2000, false) || null;
    if (!note)
      throw new BadRequestException('Enter a note for this task update.');
    const requestKey =
      body.requestKey === undefined ? null : id(body.requestKey);
    return this.saveProgress(
      authorization,
      actor,
      companyId,
      taskId,
      { action, note, reason, requestKey, amount: null },
      validatedProgressPhoto(upload),
      assignmentKey,
    );
  }

  private async checkTemporaryProgressTarget(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    taskId: string,
    assignmentKey: string,
    submission: ProgressSubmission,
    photo: ProgressPhoto | null,
    expectedBoundary?: string | null,
  ): Promise<ProgressTarget> {
    const schema = await this.taskSchema(manager);
    const employee = actor.role === 'EMPLOYEE';
    if (employee && !schema.reportingAvailable) throw new ForbiddenException();
    if (!schema.temporaryAvailable)
      throw new ServiceUnavailableException(
        'Temporary assignments are unavailable until the database is updated.',
      );
    if (schema.reportingAvailable)
      await lockHierarchyCompany(manager, scope.companyId);
    const missing = employee
      ? new ForbiddenException('You are not the report collector.')
      : new NotFoundException('Temporary assignment not found.');
    const task = await this.lockTask(
      manager,
      scope.companyId,
      taskId,
      'UPDATE',
      missing,
    );
    if (
      !task.department_id ||
      (!employee &&
        !scope.supervisorDepartmentIds?.includes(task.department_id))
    )
      throw missing;

    const [assignment]: {
      status: string;
      temporary_employee_id: string;
      recorded_at: string;
      completed_at?: string;
      changed_at?: string;
      revision?: number;
      fresh_collector?: boolean;
      submitted?: boolean;
      rejection_id?: string;
      frozen?: boolean;
    }[] = await manager.query(
      `SELECT a.status, a.temporary_employee_id, clock_timestamp()::text AS recorded_at
         ${schema.reschedulesAvailable ? `, NOT (${unfrozenAssignment('a')}) AS frozen` : ''}
         ${
           schema.reportingAvailable
             ? `, a.completed_at::text, r.changed_at::text, r.revision,
           r.revision > 1 AND NOT EXISTS (SELECT 1 FROM public.task_progress_updates p
             WHERE p.company_id = a.company_id AND p.assignment_id = a.id AND p.recorded_at >= r.changed_at) AS fresh_collector,
           EXISTS (SELECT 1 FROM public.temporary_reporting_submissions s WHERE s.company_id = r.company_id AND s.assignment_id = r.assignment_id) AS submitted,
           (SELECT h.id FROM public.task_hierarchy_events h WHERE h.company_id = a.company_id AND h.assignment_id = a.id
             AND ${employeeReworkEvent('h')} ORDER BY h.occurred_at DESC,h.id DESC LIMIT 1) AS rejection_id`
             : ''
         }
         FROM public.task_assignments a
         JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
         JOIN public.temporary_employees te ON te.company_id = a.company_id
           AND te.id = a.temporary_employee_id AND te.department_id = t.department_id
         ${schema.reportingAvailable ? 'LEFT JOIN public.temporary_reporting_responsibilities r ON r.company_id = a.company_id AND r.assignment_id = a.id' : ''}
         WHERE a.company_id = $1 AND a.task_id = $2 AND a.id = $3
           AND a.assignment_type = 'TEMPORARY' AND a.unassigned_at IS NULL
           AND ${
             employee
               ? `r.collector_employee_id = $5 AND ${employeeTaskDepartmentAccess('t', '$5')} AND EXISTS (
             SELECT 1 FROM public.company_memberships m
             JOIN public.employees active_collector ON active_collector.company_id = m.company_id AND active_collector.id = m.employee_id AND active_collector.is_active
             JOIN public.users u ON u.id = m.user_id AND u.is_active AND u.role = m.role AND u.auth_version = $6
             WHERE m.company_id = r.company_id AND m.employee_id = $5 AND m.user_id = $4 AND m.role = 'EMPLOYEE' AND m.is_active)`
               : `${temporaryAssignmentSupervisor('a', 't', { includeTemporaryHandoff: true })} = $4::uuid${schema.reportingAvailable ? ' AND r.collector_employee_id IS NULL' : ''}`
           }
         FOR UPDATE OF a`,
      [
        scope.companyId,
        task.id,
        assignmentKey,
        actor.id,
        ...(employee ? [scope.employeeId, actor.auth_version] : []),
      ],
    );
    if (!assignment) throw missing;
    if (employee && submission.action === 'INCOMPLETE')
      throw new BadRequestException('Choose Done or Working.');
    const reviewBoundary = assignment.revision
      ? `${actor.id}:${assignment.revision}:${assignment.rejection_id ?? ''}`
      : null;
    if (expectedBoundary !== undefined && expectedBoundary !== reviewBoundary)
      throw new ConflictException(
        'The report responsibility or review changed. Refresh the task.',
      );
    const target = {
      assignmentId: assignmentKey,
      departmentId: task.department_id,
      status: assignment.status,
      recordedAt: assignment.recorded_at,
      temporaryEmployeeId: assignment.temporary_employee_id,
      dailyDraft: employee && schema.dailyDraftsAvailable,
      reviewBoundary,
    };
    const { action, requestKey, note, reason } = submission;
    const terminalReplay =
      !employee &&
      !assignment.fresh_collector &&
      action === 'COMPLETED' &&
      assignment.status === 'COMPLETED';
    if (requestKey || terminalReplay) {
      const [replay]: ProgressReplay[] = await manager.query(
        `SELECT kind::text = $4 AND note IS NOT DISTINCT FROM $5
             AND incomplete_reason IS NOT DISTINCT FROM $6 AND recorded_by_user_id = $8
             AND photo_mime IS NOT DISTINCT FROM $9 ${assignment.changed_at ? 'AND recorded_at >= $10::timestamptz' : ''} AS matches,
             photo_bytes AS bytes, photo_sha256 AS sha256, photo_size_bytes AS size
           FROM public.task_progress_updates
           WHERE company_id = $1 AND assignment_id = $2 AND source = 'WEB'
             AND (client_request_key = $3::uuid OR ($7::boolean AND kind = 'COMPLETED'))
           ORDER BY (client_request_key = $3) DESC NULLS LAST, recorded_at DESC, id DESC LIMIT 1`,
        [
          scope.companyId,
          assignmentKey,
          requestKey,
          action,
          note,
          reason,
          terminalReplay,
          actor.id,
          photo?.mime ?? null,
          ...(assignment.changed_at ? [assignment.changed_at] : []),
        ],
      );
      if (replay) {
        if (!replay.matches || !matchesProgressPhoto(replay, photo))
          throw new ConflictException(
            'This progress submission was already saved with different details.',
          );
        return { ...target, replay: true };
      }
    }
    if (assignment.frozen)
      throw new ConflictException('This assignment is frozen.');
    if (
      !employee &&
      !assignment.fresh_collector &&
      assignment.status !== 'IN_PROGRESS'
    )
      throw new ConflictException('This assignment is already completed.');
    if (employee)
      target.recordedAt = await checkOpenEmployeeDay(
        manager,
        scope,
        assignment.submitted ? assignment.completed_at : null,
        { taskId: task.id, assignmentId: assignmentKey, actorId: actor.id },
        true,
      );
    return { ...target, replay: false };
  }

  async progress(
    authorization: string,
    companyId: string,
    taskId: string,
    body: ProgressInput,
    upload?: Parameters<typeof completionPhoto>[0],
  ) {
    const actor = await this.progressActor(authorization);
    requireTaskBody(body);
    rejectDirectStatus(body);
    const action = progressAction(body.action);
    const reason = progressReason(action, body.incompleteReason);
    const photo = validatedProgressPhoto(upload);
    const requestKey =
      body.requestKey === undefined ? null : id(body.requestKey);
    const amount = quantity(body.quantityDone);
    const note =
      body.note === undefined ? null : taskText(body.note, 2000, false) || null;
    if (action === 'PROGRESS' && note === null && amount === null)
      throw new BadRequestException('Invalid progress details.');
    return this.saveProgress(
      authorization,
      actor,
      companyId,
      taskId,
      { action, requestKey, note, amount, reason },
      photo,
    );
  }

  private async saveProgress(
    authorization: string,
    actor: Actor,
    companyId: string,
    taskId: string,
    submission: ProgressSubmission,
    photo: ProgressPhoto | null,
    temporaryAssignmentId?: string,
  ) {
    const { requestKey } = submission;
    const ownAssignmentOnly = temporaryAssignmentId === undefined;
    const updatedTask = async (
      manager: EntityManager,
      scope: WorkScope,
      viewer: Actor,
    ) => {
      const webEmployee = viewer.role === 'EMPLOYEE';
      return (
        await this.read(
          manager,
          scope,
          {},
          taskId,
          ownAssignmentOnly && !webEmployee,
          webEmployee || temporaryAssignmentId ? viewer : undefined,
        )
      )[0];
    };
    const checkTarget = (
      manager: EntityManager,
      currentActor: Actor,
      scope: WorkScope,
      expectedAssignmentId?: string,
      expectedReviewBoundary?: string | null,
    ) =>
      temporaryAssignmentId
        ? this.checkTemporaryProgressTarget(
            manager,
            currentActor,
            scope,
            taskId,
            temporaryAssignmentId,
            submission,
            photo,
            expectedReviewBoundary,
          )
        : this.checkProgressTarget(
            manager,
            currentActor,
            scope,
            taskId,
            submission,
            photo,
            expectedAssignmentId,
            expectedReviewBoundary,
          );
    if (!photo) {
      return this.core.scoped(
        actor,
        companyId,
        false,
        async (manager, scope) => {
          const target = await checkTarget(manager, actor, scope);
          if (!target.replay) {
            if (requestKey)
              await reservedProgressPhoto(
                manager,
                scope.companyId,
                target.assignmentId,
                requestKey,
              );
            await this.recordProgress(
              manager,
              actor,
              scope,
              taskId,
              target,
              submission,
              null,
            );
          }
          return updatedTask(manager, scope, actor);
        },
      );
    }

    const reservation = photoReservation(
      submission,
      photo,
      actor.role === 'EMPLOYEE',
    );
    const prepare = (
      currentActor: Actor,
      assignmentId?: string,
      candidate?: string,
      reviewBoundary?: string | null,
    ) =>
      this.core.scoped(
        currentActor,
        companyId,
        false,
        async (manager, scope) => {
          const target = await checkTarget(
            manager,
            currentActor,
            scope,
            assignmentId,
            reviewBoundary,
          );
          if (target.replay)
            return {
              replay: true as const,
              task: await updatedTask(manager, scope, currentActor),
            };

          const submissionSha256 = target.reviewBoundary
            ? createHash('sha256')
                .update(
                  JSON.stringify([
                    reservation.submissionSha256,
                    target.reviewBoundary,
                  ]),
                )
                .digest('hex')
            : reservation.submissionSha256;
          const operationKey =
            temporaryAssignmentId &&
            target.reviewBoundary &&
            reservation.operationKey.startsWith('completed:')
              ? `completed:${submissionSha256}`
              : reservation.operationKey;
          const fileId = await reserveProgressPhoto(
            manager,
            scope.companyId,
            target.assignmentId,
            requestKey,
            { operationKey, submissionSha256 },
            candidate,
          );
          return {
            replay: false as const,
            assignmentId: target.assignmentId,
            fileId,
            reviewBoundary: target.reviewBoundary,
          };
        },
      );

    let prepared = await prepare(actor);
    if (prepared.replay) return prepared.task;
    const drive = this.taskPhotoDrive();
    if (!prepared.fileId) {
      const candidate = await drive.reservePhotoFileId();
      const currentActor = await this.progressActor(authorization);
      prepared = await prepare(
        currentActor,
        prepared.assignmentId,
        candidate,
        prepared.reviewBoundary,
      );
      if (prepared.replay) return prepared.task;
    }
    if (!prepared.fileId)
      throw new ServiceUnavailableException(
        'Task photo upload is unavailable.',
      );

    // The reservation is committed before contacting Drive. A failed upload or
    // progress transaction leaves the same ID available for an eligible retry.
    const saved = await drive.uploadTaskPhoto(prepared.fileId, photo);
    const currentActor = await this.progressActor(authorization);
    const assignmentId = prepared.assignmentId;
    return this.core.scoped(
      currentActor,
      companyId,
      false,
      async (manager, scope) => {
        const target = await checkTarget(
          manager,
          currentActor,
          scope,
          assignmentId,
          prepared.reviewBoundary,
        );
        if (!target.replay) {
          await this.recordProgress(
            manager,
            currentActor,
            scope,
            taskId,
            target,
            submission,
            {
              ...saved,
              mime: photo.mime,
              size: photo.bytes.length,
              sha256: photo.sha256,
            },
          );
          await manager.query(
            `DELETE FROM public.task_progress_photo_uploads
           WHERE company_id = $1 AND assignment_id = $2 AND drive_file_id = $3`,
            [scope.companyId, assignmentId, saved.fileId],
          );
        }
        return updatedTask(manager, scope, currentActor);
      },
    );
  }

  private taskPhotoDrive() {
    if (!this.drive)
      throw new ServiceUnavailableException(
        'Task photo storage is unavailable.',
      );
    return this.drive;
  }

  private async progressActor(authorization: string) {
    const actor = await this.core.actor(authorization);
    if (actor.role !== 'SUPERVISOR' && actor.role !== 'EMPLOYEE')
      throw new ForbiddenException();
    return actor;
  }

  private async checkProgressTarget(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    taskId: string,
    submission: ProgressSubmission,
    photo: ProgressPhoto | null,
    expectedAssignmentId?: string,
    expectedReviewBoundary?: string | null,
  ): Promise<ProgressTarget> {
    const taskKey = id(taskId);
    const schema = await this.taskSchema(manager);
    if (schema.reschedulesAvailable)
      await lockHierarchyCompany(manager, scope.companyId);
    const [assignment]: { id: string }[] = await manager.query(
      `SELECT id FROM public.task_assignments
       WHERE company_id = $1 AND task_id = $2 AND employee_id = $3 AND unassigned_at IS NULL`,
      [scope.companyId, taskKey, scope.employeeId],
    );
    if (!assignment) throw new NotFoundException('Task not found.');
    if (expectedAssignmentId && assignment.id !== expectedAssignmentId)
      throw new ConflictException(
        'The assignment changed. Reload the task and try again.',
      );

    const task = await this.lockTask(manager, scope.companyId, taskKey);
    const checkDraftCompletion =
      schema.dailyDraftsAvailable &&
      (actor.role === 'SUPERVISOR' || submission.action === 'INCOMPLETE');
    let completedDraft = false;
    if (task.department_id) {
      await manager.query(
        'SELECT id FROM public.employees WHERE company_id = $1 AND id = $2 FOR SHARE',
        [scope.companyId, scope.employeeId],
      );
    }
    if (task.department_id || checkDraftCompletion) {
      const [visible] = await this.read(
        manager,
        scope,
        {},
        taskKey,
        true,
        undefined,
        schema,
      );
      if (!visible) throw new NotFoundException('Task not found.');
      completedDraft = checkDraftCompletion && visible.status === 'COMPLETED';
    }
    const [current]: {
      status: string;
      completedAt: string | null;
      frozen?: boolean;
    }[] = await manager.query(
      `SELECT status, completed_at::text AS "completedAt"${schema.reschedulesAvailable ? `, NOT (${unfrozenAssignment('task_assignments')}) AS frozen` : ''} FROM public.task_assignments
       WHERE company_id = $1 AND id = $2 AND task_id = $3 AND employee_id = $4
         AND unassigned_at IS NULL FOR UPDATE`,
      [scope.companyId, assignment.id, taskKey, scope.employeeId],
    );
    if (!current) throw new NotFoundException('Task not found.');

    const { action, requestKey, note, amount, reason } = submission;
    const employeeQuickUpdate =
      actor.role === 'EMPLOYEE' && action !== 'INCOMPLETE';
    const terminalReplay =
      !employeeQuickUpdate &&
      action === 'COMPLETED' &&
      (current.status === 'COMPLETED' || completedDraft);
    const target = {
      assignmentId: assignment.id,
      departmentId: task.department_id,
      status: current.status,
      dailyDraft:
        (employeeQuickUpdate || actor.role === 'SUPERVISOR') &&
        schema.dailyDraftsAvailable,
    };
    if (requestKey || terminalReplay) {
      const [replay]: ProgressReplay[] = await manager.query(
        `SELECT kind::text = $4 AND note IS NOT DISTINCT FROM $5
             AND quantity_done IS NOT DISTINCT FROM $6 AND incomplete_reason IS NOT DISTINCT FROM $7
             AND photo_mime IS NOT DISTINCT FROM $8 AS matches,
             photo_bytes AS bytes, photo_sha256 AS sha256, photo_size_bytes AS size
           FROM public.task_progress_updates
           WHERE company_id = $1 AND assignment_id = $2 AND source = 'WEB'
             AND (client_request_key = $3::uuid OR ($9::boolean AND kind = 'COMPLETED'))
           ORDER BY (client_request_key = $3) DESC NULLS LAST, recorded_at DESC, id DESC LIMIT 1`,
        [
          scope.companyId,
          assignment.id,
          requestKey,
          action,
          note,
          amount,
          reason,
          photo?.mime ?? null,
          terminalReplay,
        ],
      );
      if (replay) {
        if (!replay.matches || !matchesProgressPhoto(replay, photo))
          throw new ConflictException(
            terminalReplay
              ? 'This assignment was already completed with different details.'
              : 'This progress submission was already saved with different details.',
          );
        return { ...target, replay: true };
      }
    }
    if (current.frozen)
      throw new ConflictException('This assignment is frozen.');
    if (
      completedDraft ||
      (current.status !== 'IN_PROGRESS' &&
        !(
          employeeQuickUpdate &&
          current.status === 'COMPLETED' &&
          current.completedAt
        ))
    )
      throw new ConflictException('This assignment is already completed.');
    if (amount !== null) {
      const [previous]: { quantity_done: string }[] = await manager.query(
        `SELECT quantity_done FROM public.task_progress_updates WHERE company_id = $1 AND assignment_id = $2 AND quantity_done IS NOT NULL ORDER BY recorded_at DESC, id DESC LIMIT 1`,
        [scope.companyId, assignment.id],
      );
      if (previous && amount < Number(previous.quantity_done))
        throw new BadRequestException('Cumulative quantity cannot decrease.');
    }
    if (employeeQuickUpdate && note === null)
      throw new BadRequestException('Enter a note for this task update.');
    const hierarchyAvailable = employeeQuickUpdate && schema.hierarchyAvailable;
    let reviewBoundary: string | null | undefined;
    if (photo && hierarchyAvailable) {
      const [rejection]: { id: string }[] = await manager.query(
        `SELECT h.id FROM public.task_hierarchy_events h
         WHERE h.company_id = $1 AND h.assignment_id = $2 AND ${employeeReworkEvent('h')}
         ORDER BY h.occurred_at DESC, h.id DESC LIMIT 1`,
        [scope.companyId, assignment.id],
      );
      reviewBoundary = rejection?.id ?? null;
      if (
        expectedReviewBoundary !== undefined &&
        expectedReviewBoundary !== reviewBoundary
      )
        throw new ConflictException(
          'This review item changed. Reload the task and submit a fresh update.',
        );
    }
    const recordedAt = employeeQuickUpdate
      ? await checkOpenEmployeeDay(
          manager,
          scope,
          current.completedAt,
          hierarchyAvailable
            ? {
                taskId: taskKey,
                assignmentId: assignment.id,
                actorId: actor.id,
              }
            : undefined,
        )
      : undefined;
    return { ...target, replay: false, recordedAt, reviewBoundary };
  }

  private async recordProgress(
    manager: EntityManager,
    actor: Actor,
    scope: WorkScope,
    taskId: string,
    target: ProgressTarget,
    submission: ProgressSubmission,
    photo: SavedProgressPhoto | null,
  ) {
    const { assignmentId, departmentId, recordedAt, temporaryEmployeeId } =
      target;
    const { action, note, amount, reason, requestKey } = submission;
    await manager.query(
      `INSERT INTO public.task_progress_updates (
        company_id, assignment_id, kind, source, recorded_by_user_id, note, quantity_done, occurred_at, recorded_at,
        employee_name, department_id, incomplete_reason, client_request_key,
        photo_mime, photo_drive_file_id, photo_drive_web_view_link, photo_size_bytes, photo_sha256${target.dailyDraft ? ', daily_draft' : ''})
      SELECT $1, $2, $3, 'WEB', $4, $5, $6,
        COALESCE($16::timestamptz, clock_timestamp()), COALESCE($16::timestamptz, clock_timestamp()), e.name,
        $8, $9, $10, $11, $12, $13, $14, $15${target.dailyDraft ? ', true' : ''}
      FROM ${temporaryEmployeeId ? 'public.temporary_employees' : 'public.employees'} e WHERE e.company_id = $1 AND e.id = $7`,
      [
        scope.companyId,
        assignmentId,
        action,
        actor.id,
        note,
        amount,
        temporaryEmployeeId ?? scope.employeeId,
        departmentId,
        reason,
        requestKey,
        photo?.mime ?? null,
        photo?.fileId ?? null,
        photo?.webViewLink ?? null,
        photo?.size ?? null,
        photo?.sha256 ?? null,
        recordedAt ?? null,
      ],
    );
    if (target.dailyDraft) return;
    const nextStatus =
      action === 'COMPLETED'
        ? 'COMPLETED'
        : action === 'PROGRESS' && target.status === 'COMPLETED'
          ? 'IN_PROGRESS'
          : undefined;
    if (nextStatus) {
      const [changed] = await manager.query(
        `WITH changed AS (UPDATE public.task_assignments
            SET status = $3::public.work_status,
                completed_at = CASE WHEN $3 = 'COMPLETED' THEN COALESCE($4::timestamptz, clock_timestamp()) ELSE NULL END,
                updated_at = clock_timestamp()
            WHERE company_id = $1 AND id = $2 AND status = $5 AND unassigned_at IS NULL RETURNING id)
         SELECT id FROM changed`,
        [
          scope.companyId,
          assignmentId,
          nextStatus,
          recordedAt ?? null,
          target.status,
        ],
      );
      if (!changed)
        throw new ConflictException(
          'The assignment changed. Reload the task and try again.',
        );
    }
    if (action !== 'INCOMPLETE')
      await this.rollup(manager, scope.companyId, taskId);
  }

  private async historyScope(
    manager: EntityManager,
    scope: WorkScope,
    task: string,
  ) {
    // Check task access and read evidence against the same assignment state.
    await manager.query(
      'SELECT id FROM public.tasks WHERE company_id = $1 AND id = $2 FOR SHARE',
      [scope.companyId, task],
    );
    const schema = await this.taskSchema(manager);
    const [visible] = await this.read(
      manager,
      scope,
      {},
      task,
      false,
      undefined,
      schema,
    );
    if (!visible) throw new NotFoundException('Task not found.');
    return {
      dailyDrafts: schema.dailyDraftsAvailable,
      scope:
        visible.historyTeamAccess === false
          ? { ...scope, supervisorDepartmentIds: undefined }
          : scope,
      includeTemporary:
        visible.historyTeamAccess !== false &&
        (scope.employeeId === null ||
          scope.supervisorDepartmentIds !== undefined) &&
        Array.isArray(visible.temporaryEmployees),
    };
  }

  async history(
    authorization: string,
    company: string,
    taskId: string,
    type: 'assignment' | 'progress',
    query: HistoryPageQuery,
  ) {
    const actor = await this.core.actor(authorization);
    const task = id(taskId);
    return this.core.scoped(actor, company, false, async (manager, scope) => {
      const history = await this.historyScope(manager, scope, task);
      return taskHistoryPage(
        manager,
        history.scope,
        task,
        type,
        query,
        history.includeTemporary,
        history.dailyDrafts ? actor.id : undefined,
      );
    });
  }

  async historyPhoto(
    authorization: string,
    company: string,
    taskId: string,
    updateId: string,
  ) {
    const actor = await this.core.actor(authorization);
    const task = id(taskId);
    const update = id(updateId);
    const photo = await this.core.scoped(
      actor,
      company,
      false,
      async (manager, scope) => {
        const history = await this.historyScope(manager, scope, task);
        return taskHistoryPhoto(
          manager,
          history.scope,
          task,
          update,
          history.includeTemporary,
          history.dailyDrafts ? actor.id : undefined,
        );
      },
    );
    return this.streamHistoryPhoto(photo);
  }

  private async streamHistoryPhoto(
    photo: Awaited<ReturnType<typeof taskHistoryPhoto>>,
  ) {
    const bytes = photo.driveFileId
      ? await this.taskPhotoDrive().readTaskPhoto(photo.driveFileId, {
          mime: photo.mime,
          size: photo.size,
          sha256: photo.sha256,
        })
      : photo.bytes;
    return new StreamableFile(bytes, { type: photo.mime });
  }
}
