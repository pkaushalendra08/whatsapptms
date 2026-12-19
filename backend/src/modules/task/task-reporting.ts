import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { forwardRecipients } from './task-forwarding';
import { notifyReportingChange } from './task-reporting-notifications';
import { ensureRescheduleRoutingCanChange } from './task-reschedule-retirement';
import { availableRescheduleReviewer } from './task-reschedule-routing';
import {
  effectiveAssignmentDue,
  unfrozenAssignment,
} from './task-reschedule-visibility';

/** The caller holds the company hierarchy lock and the task row lock on writes. */
export async function managedReportingAssignment(
  manager: EntityManager,
  companyId: string,
  taskId: string,
  assignmentId: string,
  supervisorId: string,
) {
  const [row]: {
    collectorEmployeeId: string | null;
    revision: number;
    submitted: boolean;
  }[] = await manager.query(
    `SELECT r.collector_employee_id AS "collectorEmployeeId", r.revision,
       EXISTS (SELECT 1 FROM public.temporary_reporting_submissions s
         WHERE s.company_id = r.company_id AND s.assignment_id = r.assignment_id) AS submitted
     FROM public.temporary_reporting_responsibilities r
     JOIN public.task_assignments a ON a.company_id = r.company_id AND a.id = r.assignment_id
       AND a.task_id = r.task_id AND a.unassigned_at IS NULL
     JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
     JOIN public.temporary_employees te ON te.company_id = a.company_id AND te.id = a.temporary_employee_id
       AND te.department_id = t.department_id
     WHERE r.company_id = $1 AND r.task_id = $2 AND r.assignment_id = $3 AND r.supervisor_user_id = $4`,
    [companyId, taskId, assignmentId, supervisorId],
  );
  if (!row) throw new NotFoundException('Reporting assignment not found.');
  return row;
}

export async function verifyCollector(
  manager: EntityManager,
  companyId: string,
  departmentId: string,
  employeeId: string | null,
) {
  if (!employeeId) return;
  const [employee] = await manager.query(
    `SELECT e.id ${forwardRecipients} AND e.id = $3 FOR SHARE OF e, m, u`,
    [companyId, departmentId, employeeId],
  );
  if (!employee)
    throw new BadRequestException(
      'Choose an active employee in the task department.',
    );
}

export async function changeCollector(
  manager: EntityManager,
  companyId: string,
  taskId: string,
  departmentId: string,
  assignmentId: string,
  supervisorId: string,
  collectorEmployeeId: string | null,
  revision: number,
  reschedulesAvailable = false,
) {
  const current = await managedReportingAssignment(
    manager,
    companyId,
    taskId,
    assignmentId,
    supervisorId,
  );
  if (current.submitted)
    throw new ConflictException('This report has already been submitted.');
  if (current.collectorEmployeeId === collectorEmployeeId) return current;
  if (current.revision !== revision)
    throw new ConflictException(
      'The report collector changed. Refresh the task.',
    );
  await verifyCollector(manager, companyId, departmentId, collectorEmployeeId);
  if (reschedulesAvailable)
    await ensureRescheduleRoutingCanChange(manager, companyId, taskId, [
      assignmentId,
    ]);
  const [updated]: { revision: number }[] = await manager.query(
    `WITH changed AS (UPDATE public.temporary_reporting_responsibilities
       SET collector_employee_id = $4, changed_at = clock_timestamp(), revision = revision + 1
       WHERE company_id = $1 AND task_id = $2 AND assignment_id = $3 AND revision = $5 RETURNING revision)
     SELECT revision FROM changed`,
    [companyId, taskId, assignmentId, collectorEmployeeId, revision],
  );
  if (!updated)
    throw new ConflictException(
      'The report collector changed. Refresh the task.',
    );
  await notifyReportingChange(
    manager,
    companyId,
    taskId,
    assignmentId,
    updated.revision,
    current.collectorEmployeeId,
    collectorEmployeeId,
  );
  return { collectorEmployeeId, revision: updated.revision, submitted: false };
}

// Only the web Employee task projection uses this join. All ordinary assignee
// fields still come from the existing permanent assignment query.
export function employeeReportingJoin(
  tab: string | undefined,
  reschedulesAvailable = false,
  detail = false,
  personParameter?: number,
  dailyDrafts = false,
) {
  const submitted = `EXISTS (SELECT 1 FROM public.temporary_reporting_submissions s
    WHERE s.company_id = r.company_id AND s.assignment_id = r.assignment_id)`;
  const today = "(statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date";
  const draft = dailyDrafts
    ? `last_update.daily_draft AND (last_update.recorded_at AT TIME ZONE 'Asia/Kolkata')::date = ${today}`
    : 'false';
  const status = dailyDrafts
    ? `CASE WHEN ${draft} THEN CASE WHEN last_update.kind = 'COMPLETED' THEN 'COMPLETED' ELSE 'IN_PROGRESS' END::public.work_status ELSE x.status END`
    : 'x.status';
  const awaiting = `(${status}) = 'COMPLETED' AND (${draft} OR NOT (${submitted}) OR (
    (x.completed_at AT TIME ZONE 'Asia/Kolkata')::date = ${today} AND NOT EXISTS (
      SELECT 1 FROM public.temporary_reporting_submissions s WHERE s.company_id = r.company_id
        AND s.assignment_id = r.assignment_id AND s.progress_update_id = last_update.id)))`;
  // Employee Done/active tabs follow the same Admin handoff boundary as owned work.
  const released = `EXISTS (SELECT 1 FROM public.task_hierarchy_items i
    JOIN public.task_progress_updates p ON p.company_id = i.company_id AND p.id = i.progress_update_id
    WHERE i.company_id = r.company_id AND i.assignment_id = r.assignment_id
      AND i.supervisor_report_id IS NOT NULL AND i.stage IN ('ADMIN_REVIEW', 'SUPERVISOR_REWORK')
      AND p.kind = 'COMPLETED' AND p.recorded_at = x.completed_at)`;
  const filter =
    tab === 'active'
      ? `WHERE entry.status <> 'COMPLETED' OR entry."awaitingDailySubmission"`
      : tab === 'done'
        ? `WHERE entry.status = 'COMPLETED' AND NOT entry."awaitingDailySubmission" AND NOT entry."hierarchyCompleted"`
        : '';
  return `LEFT JOIN LATERAL (
    SELECT jsonb_agg(to_jsonb(entry) ORDER BY entry."temporaryEmployeeName",entry."assignmentId") AS items,
      CASE WHEN bool_or(entry.status = 'IN_PROGRESS') THEN 'IN_PROGRESS'::public.work_status
        WHEN count(*) > 0 THEN 'COMPLETED'::public.work_status END AS status,
      bool_or(entry."awaitingDailySubmission") AS awaiting, bool_and(entry."hierarchyCompleted") AS finalized
    FROM (SELECT x.id AS "assignmentId", te.id AS "temporaryEmployeeId", te.name AS "temporaryEmployeeName",
        ${status} AS status, r.revision, (${submitted}) AS submitted, (${awaiting}) AS "awaitingDailySubmission", (${released}) AS "hierarchyCompleted"
        ${
          reschedulesAvailable
            ? `, ${effectiveAssignmentDue('x', 't')} AS "dueDate",
          NOT (${unfrozenAssignment('x')}) AS frozen,
          ((${status}) = 'IN_PROGRESS' AND te.is_active AND ${unfrozenAssignment('x')} AND ${availableRescheduleReviewer('x', 't')}) AS "canRequestReschedule"`
            : ''
        }
      FROM public.temporary_reporting_responsibilities r
      JOIN public.task_assignments x ON x.company_id = r.company_id AND x.task_id = r.task_id
        AND x.id = r.assignment_id AND x.unassigned_at IS NULL
      JOIN public.temporary_employees te ON te.company_id = x.company_id AND te.id = x.temporary_employee_id
        AND te.department_id = t.department_id
      LEFT JOIN LATERAL (SELECT p.id${dailyDrafts ? ', p.daily_draft, p.kind, p.recorded_at' : ''} FROM public.task_progress_updates p
        WHERE p.company_id = r.company_id AND p.assignment_id = r.assignment_id
          AND p.source = 'WEB' AND p.kind IN ('PROGRESS','COMPLETED') AND p.recorded_at >= r.changed_at
        ORDER BY p.recorded_at DESC,p.id DESC LIMIT 1) last_update ON true
      WHERE r.company_id = t.company_id AND r.task_id = t.id AND r.collector_employee_id = $2
        ${personParameter ? `AND x.temporary_employee_id = $${personParameter}::uuid` : ''}
        ${reschedulesAvailable && !detail ? `AND ${unfrozenAssignment('x')}` : ''}
    ) entry ${filter}
  ) reporting ON true`;
}
