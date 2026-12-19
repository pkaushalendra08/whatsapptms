import type { MigrationInterface, QueryRunner } from 'typeorm';

export class StageEmployeeDailyUpdates1795055400059 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error('Stage employee updates in a transaction.');
    await runner.query(`
      ALTER TABLE public.task_progress_updates ADD COLUMN daily_draft boolean NOT NULL DEFAULT false;

      -- Adopt the open reporting day and older active assignments closed by a daily
      -- update. That writer used one observed timestamp for the evidence and completion.
      UPDATE public.task_progress_updates p SET daily_draft = true
      FROM public.task_assignments a, public.company_memberships m
      WHERE a.company_id = p.company_id AND a.id = p.assignment_id
        AND m.company_id = p.company_id AND m.user_id = p.recorded_by_user_id AND m.role = 'EMPLOYEE'
        AND p.source = 'WEB' AND p.kind IN ('PROGRESS', 'COMPLETED')
        AND ((p.recorded_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date OR (
          a.unassigned_at IS NULL AND a.status = 'COMPLETED' AND p.note IS NOT NULL
          AND (p.recorded_at AT TIME ZONE 'Asia/Kolkata')::date = (a.completed_at AT TIME ZONE 'Asia/Kolkata')::date
          AND EXISTS (SELECT 1 FROM public.task_progress_updates done
            WHERE done.company_id = a.company_id AND done.assignment_id = a.id AND done.kind = 'COMPLETED'
              AND done.source = 'WEB' AND done.recorded_by_user_id = m.user_id AND done.note IS NOT NULL
              AND done.occurred_at = done.recorded_at AND done.recorded_at = a.completed_at)
        ))
        AND NOT EXISTS (SELECT 1 FROM public.employee_daily_task_submissions r
          WHERE r.company_id = m.company_id AND r.employee_id = m.employee_id
            AND r.local_date = (p.recorded_at AT TIME ZONE 'Asia/Kolkata')::date
            AND a.task_id = ANY(r.eligible_task_ids) AND p.recorded_at <= r.submitted_at)
        AND NOT EXISTS (SELECT 1 FROM public.task_hierarchy_items i
          JOIN public.task_progress_updates submitted ON submitted.company_id = i.company_id AND submitted.id = i.progress_update_id
          WHERE i.company_id = p.company_id AND i.assignment_id = p.assignment_id AND i.employee_user_id = m.user_id
            AND i.local_date = (p.recorded_at AT TIME ZONE 'Asia/Kolkata')::date AND submitted.recorded_at >= p.recorded_at);

      WITH reopened AS (
        UPDATE public.task_assignments a SET status = 'IN_PROGRESS', completed_at = NULL, updated_at = now()
        FROM public.task_progress_updates p
        WHERE p.company_id = a.company_id AND p.assignment_id = a.id AND p.daily_draft AND p.kind = 'COMPLETED'
          AND p.recorded_at = a.completed_at AND a.unassigned_at IS NULL
        RETURNING a.company_id, a.task_id
      )
      UPDATE public.tasks t SET status = 'IN_PROGRESS', completed_at = NULL, updated_at = now()
      FROM reopened WHERE t.company_id = reopened.company_id AND t.id = reopened.task_id AND t.status = 'COMPLETED';

      -- Supervisor saves used separate clocks for evidence and assignment completion.
      -- Preserve submitted work, including submissions made through a same-day follow-up.
      WITH adopted AS (
        UPDATE public.task_progress_updates p SET daily_draft = true
        FROM public.task_assignments a, public.company_memberships m
        WHERE p.company_id = a.company_id AND p.assignment_id = a.id AND a.unassigned_at IS NULL
          AND m.company_id = a.company_id AND m.employee_id = a.employee_id AND m.role = 'SUPERVISOR'
          AND m.user_id = p.recorded_by_user_id AND p.source = 'WEB'
          AND p.kind IN ('PROGRESS','COMPLETED','INCOMPLETE')
          AND (p.recorded_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date
          AND NOT EXISTS (
            SELECT 1 FROM public.supervisor_task_reports r WHERE r.company_id = a.company_id
              AND r.supervisor_user_id = m.user_id AND r.local_date = (p.recorded_at AT TIME ZONE 'Asia/Kolkata')::date
              AND (r.submitted_at >= p.recorded_at OR EXISTS (
                SELECT 1 FROM public.task_hierarchy_events h WHERE h.company_id = r.company_id
                  AND h.supervisor_report_id = r.id AND h.assignment_id = a.id AND h.item_id IS NULL
                  AND h.event_type = 'SUPERVISOR_REPORT_SUBMITTED' AND h.occurred_at >= p.recorded_at
              ))
          )
        RETURNING p.company_id, p.assignment_id, p.kind, p.recorded_at
      ), reopened AS (
        UPDATE public.task_assignments a SET status = 'IN_PROGRESS', completed_at = NULL, updated_at = now()
        FROM adopted p WHERE a.company_id = p.company_id AND a.id = p.assignment_id AND p.kind = 'COMPLETED'
          AND a.status = 'COMPLETED' AND p.recorded_at <= a.completed_at
          AND NOT EXISTS (SELECT 1 FROM public.task_progress_updates newer
            WHERE newer.company_id = a.company_id AND newer.assignment_id = a.id AND newer.kind = 'COMPLETED'
              AND newer.recorded_at > p.recorded_at)
        RETURNING a.company_id, a.task_id
      )
      UPDATE public.tasks t SET status = 'IN_PROGRESS', completed_at = NULL, updated_at = now()
      FROM reopened WHERE t.company_id = reopened.company_id AND t.id = reopened.task_id AND t.status = 'COMPLETED';
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error('Revert staged updates in a transaction.');
    await runner.query(
      'LOCK TABLE public.task_progress_updates IN ACCESS EXCLUSIVE MODE',
    );
    const [state] = await runner.query(
      'SELECT EXISTS (SELECT 1 FROM public.task_progress_updates WHERE daily_draft) AS pending',
    );
    if (state?.pending !== false)
      throw new Error('Preserve pending daily updates before reverting.');
    await runner.query(
      'ALTER TABLE public.task_progress_updates DROP COLUMN daily_draft',
    );
  }
}
