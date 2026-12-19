import { NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  databasePage,
  readPagination,
  type PageQuery,
} from '../core/database-page';
import type { WorkScope } from '../core/core.service';
import { temporaryAssignmentSupervisor } from './task-visibility';
import { hasDailyDrafts, publishedProgressTable } from './task-daily-draft';
import {
  effectiveAssignmentDue,
  unfrozenAssignment,
} from './task-reschedule-visibility';

const progressKinds = `p.source = 'WEB' AND p.kind IN ('PROGRESS', 'COMPLETED', 'INCOMPLETE')`;
const progressFields = `p.id, p.assignment_id AS "assignmentId", p.kind::text AS action,
  p.note, p.incomplete_reason AS "incompleteReason", p.recorded_at AS "recordedAt",
  p.recorded_by_user_id AS "actorId", recorder.display_name AS "actorName",
  'IN_PROGRESS' AS "previousStatus",
  CASE WHEN p.kind = 'COMPLETED' THEN 'COMPLETED' ELSE 'IN_PROGRESS' END AS "newStatus"`;

const ownedAssignments = `SELECT a.*, responsible.user_id AS supervisor_id
  FROM public.task_assignments a
  JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
  JOIN public.temporary_employees te ON te.company_id = a.company_id AND te.id = a.temporary_employee_id
  CROSS JOIN LATERAL (SELECT ${temporaryAssignmentSupervisor('a', 't', {
    at: 'a.unassigned_at',
    department: 'te.department_id',
    includeTemporaryHandoff: true,
  })} AS user_id) responsible
  WHERE a.company_id = $1 AND a.temporary_employee_id = $2
    AND ($3::uuid IS NULL OR EXISTS (
      SELECT 1 FROM public.company_memberships viewer
      WHERE viewer.company_id = a.company_id AND viewer.user_id = responsible.user_id
        AND viewer.employee_id = $3 AND viewer.role = 'SUPERVISOR'
    ))`;

const recentProgress = (
  dailyDrafts: boolean,
) => `FROM ${publishedProgressTable(dailyDrafts)} p
  LEFT JOIN public.users recorder ON recorder.id = p.recorded_by_user_id
  WHERE p.company_id = a.company_id AND p.assignment_id = a.id AND ${progressKinds}
  ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1`;

export async function temporaryEmployeeTaskPage(
  manager: EntityManager,
  scope: WorkScope,
  employeeId: string,
  query: PageQuery,
  reschedulesAvailable = false,
  dailyDrafts = false,
) {
  const pagination = readPagination(query) ?? { page: 1, perPage: 25 };
  const parameters = [scope.companyId, employeeId, scope.employeeId];
  const available = reschedulesAvailable
    ? `AND ${unfrozenAssignment('a')}`
    : '';
  const [summary]: {
    totalTasks: number;
    completedTasks: number;
    inProgressTasks: number;
    remainingTasks: number;
    activeTasks: number;
    historicalTasks: number;
    incompleteActiveTasks: number;
  }[] = await manager.query(
    `WITH effective AS (
       SELECT DISTINCT ON (a.task_id) a.task_id, a.id, a.company_id, a.status, a.unassigned_at
       FROM (${ownedAssignments}) a
       ORDER BY a.task_id, (a.unassigned_at IS NULL) DESC, a.assigned_at DESC, a.id DESC
     )
     SELECT count(*)::int AS "totalTasks",
       count(*) FILTER (WHERE a.status = 'COMPLETED')::int AS "completedTasks",
       count(*) FILTER (WHERE a.unassigned_at IS NULL AND a.status = 'IN_PROGRESS' ${available}
         AND latest.kind IS DISTINCT FROM 'INCOMPLETE')::int AS "inProgressTasks",
       count(*) FILTER (WHERE a.unassigned_at IS NULL AND a.status <> 'COMPLETED' ${available})::int AS "remainingTasks",
       count(*) FILTER (WHERE a.unassigned_at IS NULL)::int AS "activeTasks",
       count(*) FILTER (WHERE a.unassigned_at IS NOT NULL)::int AS "historicalTasks",
       (SELECT count(DISTINCT a.task_id)::int FROM public.task_assignments a
        WHERE a.company_id = $1 AND a.temporary_employee_id = $2
          AND a.unassigned_at IS NULL AND a.status <> 'COMPLETED') AS "incompleteActiveTasks"
     FROM effective a LEFT JOIN LATERAL (SELECT p.kind ${recentProgress(dailyDrafts)}) latest ON true`,
    parameters,
  );

  const page = await databasePage(
    manager,
    `WITH owned AS (${ownedAssignments}), roster AS (
       SELECT a.task_id,
         ${reschedulesAvailable ? `(array_agg(${effectiveAssignmentDue('a', 'task')} ORDER BY (a.unassigned_at IS NULL) DESC, a.assigned_at DESC, a.id DESC))[1] AS due,` : ''}
         jsonb_agg(jsonb_build_object(
         'id', a.id, 'assignmentType', a.assignment_type, 'assignedByUserId', a.assigned_by_user_id,
         'assignedByName', assigner.display_name, 'assignedSupervisorName', supervisor.display_name,
         'assignedAt', a.assigned_at, 'unassignedAt', a.unassigned_at, 'status', a.status,
         'latestProgress', to_jsonb(latest)
         ${reschedulesAvailable ? `, 'dueDate', ${effectiveAssignmentDue('a', 'task')}, 'frozen', NOT (${unfrozenAssignment('a')})` : ''}
       ) ORDER BY a.assigned_at, a.id) AS assignments
       FROM owned a
       ${reschedulesAvailable ? 'JOIN public.tasks task ON task.company_id = a.company_id AND task.id = a.task_id' : ''}
       JOIN public.users assigner ON assigner.id = a.assigned_by_user_id
       LEFT JOIN public.users supervisor ON supervisor.id = a.supervisor_id
       LEFT JOIN LATERAL (SELECT ${progressFields} ${recentProgress(dailyDrafts)}) latest ON true
       GROUP BY a.task_id
     )
     SELECT t.id, t.reference_id AS "referenceId", t.title, t.description,
       t.company_id AS "companyId", $4::text AS "companyName", t.status,
       t.department_id AS "departmentId", d.name AS "departmentName", t.shop_id AS "shopId",
       t.created_at AS "createdAt", ${reschedulesAvailable ? 'roster.due' : 't.due_at'} AS "dueDate", roster.assignments AS "temporaryEmployeeAssignments"
     FROM roster
     JOIN public.tasks t ON t.id = roster.task_id
     LEFT JOIN public.departments d ON d.company_id = t.company_id AND d.id = t.department_id
     WHERE t.company_id = $1`,
    [...parameters, scope.companyName],
    '"createdAt" DESC, id',
    pagination,
  );
  return { ...page, summary };
}

export async function temporaryEmployeeTaskProgress(
  manager: EntityManager,
  scope: WorkScope,
  employeeId: string,
  taskId: string,
  query: PageQuery,
) {
  const pagination = readPagination(query) ?? { page: 1, perPage: 25 };
  const parameters = [scope.companyId, employeeId, scope.employeeId, taskId];
  const page = await databasePage(
    manager,
    `SELECT ${progressFields}
     FROM (${ownedAssignments}) a
     JOIN ${publishedProgressTable(await hasDailyDrafts(manager))} p ON p.company_id = a.company_id AND p.assignment_id = a.id
     LEFT JOIN public.users recorder ON recorder.id = p.recorded_by_user_id
     WHERE a.task_id = $4 AND ${progressKinds}`,
    parameters,
    '"recordedAt" DESC, id DESC',
    pagination,
  );
  if (!page.total) {
    const [assignment] = await manager.query(
      `SELECT 1 FROM (${ownedAssignments}) a WHERE a.task_id = $4 LIMIT 1`,
      parameters,
    );
    if (!assignment) throw new NotFoundException('Task not found.');
  }
  return page;
}
