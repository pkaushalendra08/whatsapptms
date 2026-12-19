import {
  hasDailyDrafts,
  publishedProgressTable,
} from '../task/task-daily-draft';
import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { id } from '../core/core.service';
import { employeeInCompanyDepartment } from '../core/supervisor-scope';
import { taskDeletionAvailable } from '../task/task-visibility';
import {
  actionableTask,
  reschedulesAvailable,
  unfrozenAssignment,
} from '../task/task-reschedule-visibility';

export type DailyReportQuery = {
  startDate?: string;
  endDate?: string;
  departmentId?: string;
  submissionDate?: string;
};

type ReportPeriod = { startDate: string; endDate: string };
type ReportOrganization = {
  departments: { id: string; name: string; subcategoryName: string | null }[];
};

function reportDate(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    value.startsWith('0000')
  )
    throw new BadRequestException(
      'Enter a valid report date in YYYY-MM-DD format.',
    );
  const date = new Date(value + 'T00:00:00Z');
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  )
    throw new BadRequestException(
      'Enter a valid report date in YYYY-MM-DD format.',
    );
  return value;
}

function reportingPeriod(query: DailyReportQuery): ReportPeriod | null {
  if (query.startDate === undefined && query.endDate === undefined) return null;
  const startDate = reportDate(query.startDate);
  const endDate =
    query.endDate === undefined ? startDate : reportDate(query.endDate);
  if (endDate < startDate)
    throw new BadRequestException(
      'The end date must be on or after the start date.',
    );
  return { startDate, endDate };
}

const liveSummary = (deletedTasksAvailable: boolean, reschedules: boolean) => `
  WITH tasks_in_scope AS (
    SELECT t.id, t.status, t.department_id,
      ${reschedules ? actionableTask('t') : 'true'} AS actionable
    FROM public.tasks t
    WHERE t.company_id = $1 ${deletedTasksAvailable ? 'AND t.deleted_at IS NULL' : ''}
      AND ($2::uuid IS NULL OR t.department_id = $2 OR (t.department_id IS NULL AND EXISTS (
        SELECT 1 FROM public.task_assignments a
        JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id
        WHERE a.company_id = t.company_id AND a.task_id = t.id AND a.unassigned_at IS NULL
          AND ${employeeInCompanyDepartment('e', '$2')}
      )))
  ), workload AS (
    SELECT a.employee_id, count(*) FILTER (WHERE a.status = 'IN_PROGRESS')::int AS pending,
      count(*) FILTER (WHERE a.status = 'COMPLETED')::int AS completed
    FROM tasks_in_scope t
    JOIN public.task_assignments a ON a.company_id = $1 AND a.task_id = t.id AND a.unassigned_at IS NULL
      ${reschedules ? `AND ${unfrozenAssignment('a')}` : ''}
    JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id
    WHERE $2::uuid IS NULL OR ${employeeInCompanyDepartment('e', '$2')}
    GROUP BY a.employee_id
  ), report_employees AS (
    SELECT e.id AS "employeeId", e.name AS "employeeName", COALESCE(w.pending, 0) AS pending, COALESCE(w.completed, 0) AS completed
    FROM public.employees e LEFT JOIN workload w ON w.employee_id = e.id
    WHERE e.company_id = $1 AND (w.employee_id IS NOT NULL OR (e.is_active AND (
      ($2::uuid IS NULL) OR EXISTS (
        SELECT 1 FROM public.employee_departments p
        WHERE p.company_id = e.company_id AND p.employee_id = e.id
          AND p.department_id = $2
      )
    )))
  )
  SELECT (SELECT count(*)::int FROM tasks_in_scope t WHERE status = 'IN_PROGRESS' AND actionable
    ${
      reschedules
        ? `AND ($2::uuid IS NULL OR t.department_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM public.task_assignments a
      JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id
      WHERE a.company_id = $1 AND a.task_id = t.id AND a.unassigned_at IS NULL
        AND ${employeeInCompanyDepartment('e', '$2')}
      HAVING bool_or(${unfrozenAssignment('a')} AND a.status = 'IN_PROGRESS') OR bool_and(${unfrozenAssignment('a')})
    ))`
        : ''
    }) AS "totalPendingTasks",
    COALESCE((SELECT jsonb_agg(report_employees ORDER BY lower("employeeName"), "employeeId") FROM report_employees), '[]'::jsonb) AS "employeeTaskBreakdown"`;

const historicalSummary = (reschedules: boolean, progressTable: string) => `
  WITH bounds AS (
    SELECT $2::date::timestamp AT TIME ZONE 'Asia/Kolkata' AS window_start,
      LEAST(($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata', now()) AS cutoff,
      ($4::uuid IS NOT NULL) AS has_placement
  ), work AS (
    SELECT t.id AS task_id, a.employee_id,
      (a.unassigned_at IS NULL OR a.unassigned_at >= b.cutoff)
        AND (a.completed_at IS NULL OR a.completed_at >= b.cutoff)
        ${reschedules ? `AND ${unfrozenAssignment('a', "(b.cutoff - interval '1 microsecond')")}` : ''}
        AND (NOT b.has_placement OR (t.updated_at < b.cutoff
          AND ($4::uuid IS NULL OR t.department_id = $4))) AS open,
      a.completed_at >= b.window_start AND a.completed_at < b.cutoff
        AND (NOT b.has_placement OR CASE WHEN evidence.id IS NOT NULL THEN
          ($4::uuid IS NULL OR evidence.department_id = $4)
        ELSE t.updated_at <= a.completed_at
          AND ($4::uuid IS NULL OR t.department_id = $4) END) AS completed,
      a.unassigned_at < b.cutoff AND (
        (NOT b.has_placement AND a.started_at >= b.window_start AND a.started_at < b.cutoff)
        OR EXISTS (
          SELECT 1 FROM ${progressTable} p
          WHERE p.company_id = a.company_id AND p.assignment_id = a.id
            AND p.occurred_at >= b.window_start AND p.occurred_at < b.cutoff
            AND (NOT b.has_placement OR (p.employee_name IS NOT NULL
              AND ($4::uuid IS NULL OR p.department_id = $4)))
        )
      ) AS previous_work
    FROM bounds b
    JOIN public.tasks t ON t.company_id = $1 AND t.created_at >= b.window_start AND t.created_at < b.cutoff
    JOIN public.task_assignments a ON a.company_id = t.company_id AND a.task_id = t.id AND a.assigned_at < b.cutoff
    LEFT JOIN LATERAL (
      SELECT p.id, p.department_id FROM ${progressTable} p
      WHERE p.company_id = a.company_id AND p.assignment_id = a.id AND p.kind = 'COMPLETED'
        AND p.employee_name IS NOT NULL AND p.recorded_at < b.cutoff
      ORDER BY p.recorded_at DESC, p.id DESC LIMIT 1
    ) evidence ON b.has_placement AND a.completed_at >= b.window_start AND a.completed_at < b.cutoff
  ), report_employees AS (
    SELECT e.id AS "employeeId", e.name AS "employeeName",
      count(DISTINCT w.task_id) FILTER (WHERE w.open)::int AS pending,
      count(DISTINCT w.task_id) FILTER (WHERE w.completed)::int AS completed
    FROM work w JOIN public.employees e ON e.company_id = $1 AND e.id = w.employee_id
    WHERE w.open OR w.completed OR w.previous_work GROUP BY e.id
  )
  SELECT (SELECT count(DISTINCT task_id)::int FROM work WHERE open) AS "totalPendingTasks",
    COALESCE((SELECT jsonb_agg(report_employees ORDER BY lower("employeeName"), "employeeId") FROM report_employees), '[]'::jsonb) AS "employeeTaskBreakdown"`;

export async function dailySummary(
  db: EntityManager,
  companyId: string,
  query: DailyReportQuery,
) {
  const period = reportingPeriod(query);
  const departmentId =
    query.departmentId === undefined ? null : id(query.departmentId);
  const [organization]: ReportOrganization[] = await db.query(
    `SELECT COALESCE(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name, 'subcategoryName', s.name)
        ORDER BY s.name, lower(d.name), d.id), '[]'::jsonb) AS departments
     FROM public.departments d LEFT JOIN public.subcategories s ON s.company_id = d.company_id AND s.id = d.subcategory_id
     WHERE d.company_id = $1`,
    [companyId],
  );
  const department = organization.departments.find(
    ({ id }) => id === departmentId,
  );
  if (departmentId && !department)
    throw new BadRequestException(
      'Choose a department from the selected company.',
    );

  const reschedules = await reschedulesAvailable(db);
  const [summary] = period
    ? await db.query(
        historicalSummary(
          reschedules,
          publishedProgressTable(await hasDailyDrafts(db)),
        ),
        [companyId, period.startDate, period.endDate, departmentId],
      )
    : await db.query(
        liveSummary(await taskDeletionAvailable(db), reschedules),
        [companyId, departmentId],
      );
  return {
    ...summary,
    ...organization,
    period,
    departmentName: department?.name ?? null,
  };
}
