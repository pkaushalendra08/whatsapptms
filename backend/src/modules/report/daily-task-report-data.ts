import {
  dailyDraftsAvailable,
  publishedProgressTable,
} from '../task/task-daily-draft';
import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { temporaryAssignmentSupervisor } from '../task/task-visibility';
import { unfrozenAssignment } from '../task/task-reschedule-visibility';

export type DailyTaskReportCode = 'PSA' | 'PDC' | 'AN';

export type DailyTaskReportScope = {
  code: DailyTaskReportCode;
  companyId: string;
  companyName: string;
  shopId: string | null;
};

type ReportUpdate = {
  personName: string;
  note: string | null;
  photoUpdateId: string | null;
  photoWebViewLink?: string;
};

export type DailyTaskHierarchyUpdate = ReportUpdate & {
  id: string;
  reviewItemId: string | null;
  assignmentId: string;
  role: 'EMPLOYEE' | 'SUPERVISOR' | 'ADMIN';
  employeeName: string | null;
  occurredAt: string;
  stage: string | null;
  kind:
    | 'PROGRESS'
    | 'COMPLETED'
    | 'SUPERVISOR_UPDATE'
    | 'SUPERVISOR_REJECTED'
    | 'ADMIN_REJECTED';
};

export type DailyTaskReportTask = {
  id: string;
  title: string;
  description: string;
  status: string;
  originalAssigner: string | null;
  originalAssigneeNames: string[];
  assignmentChains: string[][];
  temporaryAssignments?: {
    name: string;
    supervisorName: string | null;
    status: 'IN_PROGRESS' | 'COMPLETED';
    archived: boolean;
    historical: boolean;
  }[];
  updates: ReportUpdate[];
  hierarchyUpdates?: DailyTaskHierarchyUpdate[];
  updateText: string;
};

export type DailyTaskReportData = Pick<
  DailyTaskReportScope,
  'code' | 'companyId' | 'companyName'
> & {
  reportDate: string;
  tasks: DailyTaskReportTask[];
};

type OriginalAssignee = { employeeId: string; name: string };
type Forward = {
  sourceId: string;
  sourceEmployeeId: string;
  sourceName: string;
  recipientId: string;
  recipientName: string;
};

type ReportTaskRow = Omit<
  DailyTaskReportTask,
  'originalAssigneeNames' | 'assignmentChains' | 'updateText'
> & {
  frozenWork?: 'ALL' | 'SOME' | null;
  originals: OriginalAssignee[];
  forwards: Forward[];
};

type Queryable = Pick<EntityManager, 'query'>;

export function parseDailyTaskReportCode(value: unknown): DailyTaskReportCode {
  if (value === 'PSA' || value === 'PDC' || value === 'AN') return value;
  throw new BadRequestException('Choose report code PSA, PDC or AN.');
}

export function parseDailyTaskReportDate(value: unknown): string {
  if (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !value.startsWith('0000')
  ) {
    const day = new Date(`${value}T00:00:00Z`);
    if (
      Number.isFinite(day.valueOf()) &&
      day.toISOString().slice(0, 10) === value
    )
      return value;
  }
  throw new BadRequestException(
    'Enter a valid report date in YYYY-MM-DD format.',
  );
}

export async function resolveDailyTaskReportScope(
  db: Queryable,
  code: DailyTaskReportCode,
  allowedCompanyIds: readonly string[],
): Promise<DailyTaskReportScope | undefined> {
  const shopCode = code === 'AN' ? null : code;
  const [scope]: Omit<DailyTaskReportScope, 'code'>[] = await db.query(
    `SELECT c.id AS "companyId", c.name AS "companyName", shop.id AS "shopId"
     FROM public.companies c
     LEFT JOIN public.subcategories shop ON shop.company_id = c.id AND shop.code = $3::text
     WHERE c.whatsapp_prefix = $1 AND c.id = ANY($2::uuid[]) AND c.is_active
       AND (CASE WHEN $3::text IS NULL THEN NOT c.allows_subcategories
              ELSE c.allows_subcategories AND shop.id IS NOT NULL END)`,
    [code === 'AN' ? 'AN' : 'PARAS SAREE ART', allowedCompanyIds, shopCode],
  );
  return scope && { ...scope, code };
}

const photoUpdateId = `CASE
  WHEN p.photo_drive_file_id IS NOT NULL AND p.photo_drive_web_view_link IS NOT NULL THEN p.id
  WHEN p.photo_drive_file_id IS NULL AND p.kind = 'COMPLETED' AND p.photo_bytes IS NOT NULL THEN p.id
END`;

// Some migrated direct items have no independent receipt event for the reroute.
// When a later write obscures the reroute date, suppress the ambiguous stage.
const hierarchyProjection = (reporting: boolean, progressTable: string) => {
  const workerName = reporting
    ? `CASE WHEN a.employee_id IS NULL THEN e.name || ' for ' || p.employee_name || ' (Temporary)'
         ELSE COALESCE(p.employee_name, e.name) END`
    : 'COALESCE(p.employee_name, e.name)';
  return `
  , hierarchy_activity AS (
    SELECT h.company_id, h.task_id, h.assignment_id, h.item_id
    FROM tasks_in_scope t
    JOIN public.task_hierarchy_events h ON h.company_id = t.company_id AND h.task_id = t.id
    CROSS JOIN bounds
    WHERE h.item_id IS NOT NULL AND h.occurred_at >= bounds.day_start AND h.occurred_at < bounds.day_end
      AND h.event_type IN ('EMPLOYEE_UPDATE_RECEIVED', 'SUPERVISOR_UPDATE', 'SUPERVISOR_REJECTED',
        'SUPERVISOR_APPROVED', 'ADMIN_REJECTED', 'REVIEW_SUPERSEDED')
  ), hierarchy_messages AS (
    SELECT h.company_id, h.task_id, h.assignment_id, h.item_id, h.id, h.actor_user_id,
           h.actor_role, h.event_type, h.message, h.occurred_at
    FROM tasks_in_scope t
    JOIN public.task_hierarchy_events h ON h.company_id = t.company_id AND h.task_id = t.id
    CROSS JOIN bounds
    WHERE h.occurred_at < bounds.day_end AND h.message ~ '[^[:space:]]'
      AND ((h.actor_role = 'SUPERVISOR' AND h.event_type IN ('SUPERVISOR_UPDATE', 'SUPERVISOR_REJECTED'))
        OR (h.actor_role = 'ADMIN' AND h.event_type = 'ADMIN_REJECTED'))
      AND (h.item_id IS NOT NULL OR h.event_type <> 'SUPERVISOR_UPDATE' OR EXISTS (
        SELECT 1 FROM public.task_hierarchy_events sent
        WHERE sent.company_id = h.company_id AND sent.assignment_id = h.assignment_id AND sent.item_id IS NULL
          AND sent.actor_user_id = h.actor_user_id AND sent.local_date = h.local_date AND sent.message = h.message
          AND sent.event_type = 'SUPERVISOR_REPORT_SUBMITTED' AND sent.supervisor_report_id IS NOT NULL
          AND sent.occurred_at >= h.occurred_at AND sent.occurred_at < bounds.day_end
      ))
  ), hierarchy_cycles AS (
    SELECT i.company_id, i.task_id, i.assignment_id, i.id AS review_item_id,
      p.id AS progress_update_id, p.kind::text AS kind, p.recorded_at,
      ${workerName} AS employee_name, p.note,
      ${photoUpdateId} AS photo_update_id,
      CASE WHEN p.photo_drive_file_id IS NOT NULL THEN p.photo_drive_web_view_link END AS photo_link,
      CASE WHEN i.updated_at < bounds.day_end THEN i.stage
           WHEN recorded_stage.stage = 'SUPERVISOR_REVIEW'
             AND i.admin_user_id = a.assigned_by_user_id AND i.supervisor_user_id IS NULL
             AND i.supervisor_report_id IS NULL THEN NULL
           ELSE recorded_stage.stage END AS stage
    FROM tasks_in_scope t
    JOIN public.task_hierarchy_items i ON i.company_id = t.company_id AND i.task_id = t.id
    JOIN public.task_assignments a ON a.company_id = i.company_id AND a.task_id = i.task_id AND a.id = i.assignment_id
    ${
      reporting
        ? `LEFT JOIN public.temporary_reporting_submissions submitted ON submitted.company_id = i.company_id
      AND submitted.task_id = i.task_id AND submitted.assignment_id = i.assignment_id
      AND submitted.hierarchy_item_id = i.id AND submitted.progress_update_id = i.progress_update_id
      AND submitted.submitted_by_user_id = i.employee_user_id
    LEFT JOIN public.company_memberships collector ON collector.company_id = submitted.company_id
      AND collector.user_id = submitted.submitted_by_user_id`
        : ''
    }
    JOIN public.employees e ON e.company_id = a.company_id AND e.id = ${reporting ? 'COALESCE(a.employee_id, collector.employee_id)' : 'a.employee_id'}
    JOIN public.task_progress_updates p ON p.company_id = i.company_id AND p.assignment_id = i.assignment_id
      AND p.id = i.progress_update_id AND p.recorded_by_user_id = i.employee_user_id
    CROSS JOIN bounds
    LEFT JOIN LATERAL (
      SELECT h.stage
      FROM public.task_hierarchy_events h
      WHERE h.company_id = i.company_id AND h.task_id = i.task_id AND h.assignment_id = i.assignment_id
        AND h.item_id = i.id AND h.stage IS NOT NULL AND h.occurred_at < bounds.day_end
        AND h.event_type NOT IN ('SUPERVISOR_REPORT_SUBMITTED', 'RETURNED_TO_SUPERVISOR')
      ORDER BY h.occurred_at DESC, h.item_revision DESC NULLS LAST, h.id DESC LIMIT 1
    ) recorded_stage ON true
    WHERE p.source = 'WEB' AND p.kind IN ('COMPLETED', 'PROGRESS') AND p.recorded_at < bounds.day_end
      AND (i.local_date = $3::date OR p.recorded_at >= bounds.day_start OR EXISTS (
        SELECT 1 FROM hierarchy_activity activity
        WHERE activity.company_id = i.company_id AND activity.task_id = i.task_id
          AND activity.assignment_id = i.assignment_id AND activity.item_id = i.id
      ))
  ), employee_quick_updates AS (
    SELECT a.task_id, a.id AS assignment_id, p.id, p.kind::text AS kind,
           ${workerName} AS employee_name, p.note, p.recorded_at,
           ${photoUpdateId} AS photo_update_id,
           CASE WHEN p.photo_drive_file_id IS NOT NULL THEN p.photo_drive_web_view_link END AS photo_link
    FROM tasks_in_scope t
    JOIN public.task_assignments a ON a.company_id = t.company_id AND a.task_id = t.id
    JOIN ${progressTable} p ON p.company_id = a.company_id AND p.assignment_id = a.id
    JOIN public.company_memberships member ON member.company_id = a.company_id
      AND member.user_id = p.recorded_by_user_id AND member.role = 'EMPLOYEE'
      AND (member.employee_id = a.employee_id${
        reporting
          ? ` OR (a.assignment_type = 'TEMPORARY' AND EXISTS (
        SELECT 1 FROM public.temporary_reporting_responsibilities r
        WHERE r.company_id = a.company_id AND r.assignment_id = a.id
      ))`
          : ''
      })
    JOIN public.employees e ON e.company_id = a.company_id AND e.id = member.employee_id
    CROSS JOIN bounds
    WHERE p.source = 'WEB' AND p.kind IN ('COMPLETED', 'PROGRESS')
      AND p.recorded_at >= bounds.day_start AND p.recorded_at < bounds.day_end
      AND NOT EXISTS (
        SELECT 1 FROM public.task_hierarchy_items i WHERE i.company_id = a.company_id AND i.task_id = a.task_id
          AND i.assignment_id = a.id AND i.progress_update_id = p.id
      )
  ), hierarchy_rows AS (
    SELECT cycle.task_id, cycle.assignment_id, cycle.review_item_id, cycle.progress_update_id AS id,
           'EMPLOYEE' AS role, cycle.employee_name AS person_name, cycle.employee_name, cycle.note,
           cycle.recorded_at AS occurred_at, cycle.recorded_at AS cycle_at, cycle.stage, cycle.kind,
           cycle.photo_update_id, cycle.photo_link
    FROM hierarchy_cycles cycle
    UNION ALL
    SELECT p.task_id, p.assignment_id, NULL, p.id, 'EMPLOYEE', p.employee_name, p.employee_name, p.note,
           p.recorded_at, p.recorded_at, NULL, p.kind, p.photo_update_id, p.photo_link
    FROM employee_quick_updates p
    UNION ALL
    SELECT h.task_id, h.assignment_id, h.item_id, h.id, h.actor_role::text,
           COALESCE(CASE WHEN author.is_shared_team_account THEN person.name ELSE author.display_name END,
             person.name, author.display_name), cycle.employee_name, h.message,
           h.occurred_at, COALESCE(cycle.recorded_at, h.occurred_at), cycle.stage, h.event_type,
           NULL, NULL
    FROM hierarchy_messages h
    JOIN public.company_memberships membership ON membership.company_id = h.company_id AND membership.user_id = h.actor_user_id
    JOIN public.users author ON author.id = membership.user_id
    LEFT JOIN public.employees person ON person.company_id = membership.company_id AND person.id = membership.employee_id
    LEFT JOIN hierarchy_cycles cycle ON cycle.company_id = h.company_id AND cycle.task_id = h.task_id
      AND cycle.assignment_id = h.assignment_id AND cycle.review_item_id = h.item_id
    CROSS JOIN bounds
    WHERE cycle.review_item_id IS NOT NULL OR (h.item_id IS NULL AND h.assignment_id IS NOT NULL
      AND h.event_type = 'SUPERVISOR_UPDATE' AND h.occurred_at >= bounds.day_start)
  ), hierarchy_by_task AS (
    SELECT task_id, jsonb_agg(
      jsonb_build_object('id', id, 'reviewItemId', review_item_id, 'assignmentId', assignment_id,
        'role', role, 'personName', person_name, 'employeeName', employee_name, 'note', note,
        'occurredAt', occurred_at, 'stage', stage, 'kind', kind, 'photoUpdateId', photo_update_id)
      || jsonb_strip_nulls(jsonb_build_object('photoWebViewLink', photo_link))
      ORDER BY lower(COALESCE(employee_name, person_name)), assignment_id, cycle_at, review_item_id,
        occurred_at, (role <> 'EMPLOYEE'), id
    ) AS updates
    FROM hierarchy_rows GROUP BY task_id
  )`;
};

const temporaryProjection = (reporting: boolean, progressTable: string) => `
  , temporary_roster AS (
    SELECT DISTINCT ON (a.task_id, a.temporary_employee_id)
      a.task_id, a.temporary_employee_id,
      COALESCE(snapshot.name, te.name) AS name,
      COALESCE(CASE WHEN supervisor.is_shared_team_account THEN staff.name END,
        supervisor.display_name) AS "supervisorName",
      CASE WHEN a.completed_at < bounds.day_end THEN 'COMPLETED' ELSE 'IN_PROGRESS' END AS status,
      COALESCE(te.archived_at < bounds.day_end, false) AS archived,
      COALESCE(a.unassigned_at < bounds.day_end, false) AS historical
    FROM tasks_in_scope t
    JOIN public.task_assignments a ON a.company_id = t.company_id AND a.task_id = t.id
      AND a.assignment_type = 'TEMPORARY'
    JOIN public.temporary_employees te ON te.company_id = a.company_id AND te.id = a.temporary_employee_id
    CROSS JOIN bounds
    LEFT JOIN public.users supervisor ON supervisor.id = ${temporaryAssignmentSupervisor(
      'a',
      't',
      {
        at: "(bounds.day_end - interval '1 microsecond')",
        department: 'te.department_id',
      },
    )}
    LEFT JOIN public.company_memberships membership ON membership.company_id = a.company_id AND membership.user_id = supervisor.id
    LEFT JOIN public.employees staff ON staff.company_id = membership.company_id AND staff.id = membership.employee_id
    LEFT JOIN LATERAL (
      SELECT person.entry->>'name' AS name
      FROM public.task_assignment_history h
      CROSS JOIN LATERAL jsonb_array_elements(h.new_assignees) AS person(entry)
      WHERE h.company_id = a.company_id AND h.task_id = a.task_id AND h.actor_user_id = a.assigned_by_user_id
        AND h.occurred_at >= a.assigned_at AND h.occurred_at < bounds.day_end
        AND person.entry->>'temporaryEmployeeId' = a.temporary_employee_id::text
      ORDER BY h.occurred_at, h.id LIMIT 1
    ) snapshot ON true
    WHERE a.assigned_at < bounds.day_end
    ORDER BY a.task_id, a.temporary_employee_id, a.assigned_at DESC, a.id
  ), temporary_by_task AS (
    SELECT task_id, jsonb_agg(to_jsonb(temporary_roster) - 'task_id' - 'temporary_employee_id'
      ORDER BY lower(name), temporary_employee_id) AS assignments
    FROM temporary_roster GROUP BY task_id
  ), latest_temporary_notes AS (
    SELECT DISTINCT ON (a.task_id, a.temporary_employee_id)
      a.task_id, a.temporary_employee_id, p.id, p.recorded_at,
      ${
        reporting
          ? `CASE WHEN submitted.progress_update_id IS NOT NULL THEN ${photoUpdateId} END AS photo_update_id,
      CASE WHEN submitted.progress_update_id IS NOT NULL THEN p.photo_drive_web_view_link END AS photo_link,`
          : ''
      }
      COALESCE(CASE WHEN recorder.is_shared_team_account THEN staff.name END, recorder.display_name)
        || ' for ' || COALESCE(p.employee_name, te.name) || ' (Temporary)' AS "personName",
      CASE WHEN p.kind = 'INCOMPLETE' THEN concat_ws(E'\\n', 'Incomplete: ' || p.incomplete_reason,
        CASE WHEN p.note IS DISTINCT FROM p.incomplete_reason THEN p.note END)
        ELSE p.note END AS note
    FROM tasks_in_scope t
    JOIN public.task_assignments a ON a.company_id = t.company_id AND a.task_id = t.id
      AND a.assignment_type = 'TEMPORARY'
    JOIN public.temporary_employees te ON te.company_id = a.company_id AND te.id = a.temporary_employee_id
    JOIN ${progressTable} p ON p.company_id = a.company_id AND p.assignment_id = a.id
    JOIN public.users recorder ON recorder.id = p.recorded_by_user_id
    ${
      reporting
        ? `LEFT JOIN public.temporary_reporting_submissions submitted ON submitted.company_id = a.company_id
      AND submitted.assignment_id = a.id AND submitted.progress_update_id = p.id AND submitted.supervisor_report_id IS NOT NULL
      AND submitted.submitted_at < ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'`
        : ''
    }
    LEFT JOIN public.company_memberships membership ON membership.company_id = a.company_id AND membership.user_id = recorder.id
    LEFT JOIN public.employees staff ON staff.company_id = membership.company_id AND staff.id = membership.employee_id
    CROSS JOIN bounds
    WHERE p.source = 'WEB' AND p.kind IN ('COMPLETED', 'PROGRESS', 'INCOMPLETE')
      AND p.recorded_at >= bounds.day_start AND p.recorded_at < bounds.day_end
      AND (p.note ~ '[^[:space:]]' OR p.incomplete_reason ~ '[^[:space:]]')
    ORDER BY a.task_id, a.temporary_employee_id, p.recorded_at DESC, p.id DESC
  )`;

const reportTasks = (
  hierarchyAvailable: boolean,
  temporaryAvailable: boolean,
  reportingAvailable: boolean,
  reschedules: boolean,
  progressTable: string,
) => `
  WITH bounds AS (
    SELECT $3::date::timestamp AT TIME ZONE 'Asia/Kolkata' AS day_start,
           ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata' AS day_end
  ), tasks_in_scope AS (
    SELECT t.id, t.company_id, t.title, t.description, t.status, t.department_id,
           t.created_at, t.original_assigner_user_id
    FROM public.tasks t CROSS JOIN bounds
    WHERE t.company_id = $1
      AND (t.shop_id = $2::uuid OR ($2::uuid IS NULL AND t.shop_id IS NULL))
      AND (t.status <> 'COMPLETED' OR
           (t.completed_at >= bounds.day_start AND t.completed_at < bounds.day_end))
  )${hierarchyAvailable ? hierarchyProjection(reportingAvailable, progressTable) : ''}${temporaryAvailable ? temporaryProjection(reportingAvailable, progressTable) : ''}, eligible_updates AS (
    SELECT a.task_id, a.employee_id, p.id, p.recorded_at,
           COALESCE(p.employee_name, e.name) AS "personName",
           CASE WHEN p.note ~ '[^[:space:]]' THEN p.note END AS note,
           ${photoUpdateId} AS "photoUpdateId",
           CASE WHEN p.photo_drive_file_id IS NOT NULL THEN p.photo_drive_web_view_link END AS "photoWebViewLink"
    FROM tasks_in_scope t
    JOIN public.task_assignments a ON a.company_id = t.company_id AND a.task_id = t.id
    JOIN ${progressTable} p ON p.company_id = a.company_id AND p.assignment_id = a.id
    JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id
    CROSS JOIN bounds
    WHERE p.source = 'WEB' AND p.kind IN ('COMPLETED', 'PROGRESS')
      AND p.recorded_at >= bounds.day_start AND p.recorded_at < bounds.day_end
      AND (p.note ~ '[^[:space:]]' OR p.photo_mime IS NOT NULL)
  ), latest_text AS (
    SELECT DISTINCT ON (task_id, employee_id) * FROM eligible_updates
    WHERE note IS NOT NULL ORDER BY task_id, employee_id, recorded_at DESC, id DESC
  ), latest_photo AS (
    SELECT DISTINCT ON (task_id, employee_id) * FROM eligible_updates
    WHERE "photoUpdateId" IS NOT NULL ORDER BY task_id, employee_id, recorded_at DESC, id DESC
  ), report_updates AS (
    SELECT COALESCE(n.task_id, p.task_id) AS task_id,
           COALESCE(n.employee_id, p.employee_id) AS employee_id,
           COALESCE(n.id, p.id) AS id,
           COALESCE(n.recorded_at, p.recorded_at) AS recorded_at,
           COALESCE(n."personName", p."personName") AS "personName",
           n.note, p."photoUpdateId", p."photoWebViewLink"
    FROM latest_text n FULL JOIN latest_photo p ON p.id = n.id
    ${
      temporaryAvailable
        ? `UNION ALL
    SELECT task_id, temporary_employee_id, id, recorded_at, "personName", note, ${reportingAvailable ? 'photo_update_id, photo_link' : 'NULL::uuid, NULL::text'}
    FROM latest_temporary_notes`
        : ''
    }
  ), updates_by_task AS (
    SELECT task_id, jsonb_agg(
      jsonb_build_object('personName', "personName", 'note', note, 'photoUpdateId', "photoUpdateId")
      || jsonb_strip_nulls(jsonb_build_object('photoWebViewLink', "photoWebViewLink"))
      ORDER BY lower("personName"), employee_id, recorded_at DESC, id DESC
    ) AS updates
    FROM report_updates legacy${
      hierarchyAvailable
        ? `
    WHERE NOT EXISTS (
      SELECT 1 FROM hierarchy_rows represented WHERE represented.task_id = legacy.task_id
        AND represented.role = 'EMPLOYEE' AND represented.id = legacy.id
    )`
        : ''
    }
    GROUP BY task_id
  )
  SELECT t.id, t.title, t.description, t.status,
    ${
      reschedules
        ? `(SELECT CASE count(*) FILTER (WHERE NOT (${unfrozenAssignment('work', 'snapshot.as_of')}))
             WHEN 0 THEN NULL WHEN count(*) THEN 'ALL' ELSE 'SOME' END
       FROM public.task_assignments work
       CROSS JOIN (SELECT LEAST(day_end - interval '1 microsecond', statement_timestamp()) AS as_of FROM bounds) snapshot
       WHERE work.company_id = t.company_id AND work.task_id = t.id
         AND work.assigned_at <= snapshot.as_of
         AND (work.unassigned_at IS NULL OR work.unassigned_at > snapshot.as_of)
         AND (work.completed_at IS NULL OR work.completed_at > snapshot.as_of)) AS "frozenWork",`
        : ''
    }
    COALESCE(initial.actor_name, assigner.display_name) AS "originalAssigner",
    COALESCE(originals.roster, '[]'::jsonb) AS originals,
    COALESCE(forwards.edges, '[]'::jsonb) AS forwards,
    ${temporaryAvailable ? 'temporary_by_task.assignments AS "temporaryAssignments",' : ''}
    COALESCE(updates_by_task.updates, '[]'::jsonb) AS updates${
      hierarchyAvailable
        ? ', hierarchy_by_task.updates AS "hierarchyUpdates"'
        : ''
    }
  FROM tasks_in_scope t
  ${temporaryAvailable ? 'LEFT JOIN temporary_by_task ON temporary_by_task.task_id = t.id' : ''}
  LEFT JOIN updates_by_task ON updates_by_task.task_id = t.id${
    hierarchyAvailable
      ? '\n  LEFT JOIN hierarchy_by_task ON hierarchy_by_task.task_id = t.id'
      : ''
  }
  LEFT JOIN LATERAL (
    SELECT h.id, h.actor_user_id, h.actor_name, h.new_assignees
    FROM public.task_assignment_history h
    WHERE h.company_id = t.company_id AND h.task_id = t.id AND h.action = 'INITIAL'
      AND (t.original_assigner_user_id IS NULL OR h.actor_user_id = t.original_assigner_user_id)
    ORDER BY h.occurred_at, h.id LIMIT 1
  ) initial ON true
  LEFT JOIN public.users assigner ON assigner.id = COALESCE(t.original_assigner_user_id, initial.actor_user_id)
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(to_jsonb(person) ORDER BY lower(person.name), person."employeeId") AS roster
    FROM (
      SELECT e.id AS "employeeId", COALESCE(entry->>'name', e.name) AS name
      FROM jsonb_array_elements(initial.new_assignees) AS roster(entry)
      JOIN public.employees e ON e.company_id = t.company_id AND e.id::text = entry->>'id'
      UNION ALL
      SELECT e.id, e.name FROM public.task_assignments a
      JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id
      WHERE initial.id IS NULL AND a.company_id = t.company_id AND a.task_id = t.id
        AND a.assigned_at = t.created_at AND a.assigned_by_user_id = t.original_assigner_user_id
    ) person
  ) originals ON true
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(to_jsonb(edge) ORDER BY edge.occurred_at, edge."sourceId", edge."recipientId") AS edges
    FROM (
      SELECT DISTINCT ON (source.id, recipient.id) h.occurred_at,
        source.id AS "sourceId", source.employee_id AS "sourceEmployeeId",
        COALESCE(previous.entry->>'name', source_employee.name) AS "sourceName",
        recipient.id AS "recipientId", COALESCE(next.entry->>'name', recipient_employee.name) AS "recipientName"
      FROM public.task_assignment_history h
      CROSS JOIN LATERAL jsonb_array_elements(h.new_assignees) AS next(entry)
      JOIN public.task_assignments recipient ON recipient.company_id = h.company_id AND recipient.task_id = h.task_id
        AND recipient.assigned_by_user_id = h.actor_user_id
        AND recipient.id::text = next.entry #>> '{forwarding,assignmentId}'
        AND recipient.employee_id::text = next.entry->>'id'
      JOIN public.task_assignments source ON source.company_id = h.company_id AND source.task_id = h.task_id
        AND source.id <> recipient.id AND source.assigned_at <= recipient.assigned_at
        AND source.id::text = next.entry #>> '{forwarding,sourceAssignmentId}'
      JOIN public.company_memberships forwarder ON forwarder.company_id = h.company_id
        AND forwarder.user_id = h.actor_user_id AND forwarder.employee_id = source.employee_id
      JOIN public.employees source_employee ON source_employee.company_id = source.company_id AND source_employee.id = source.employee_id
      JOIN public.employees recipient_employee ON recipient_employee.company_id = recipient.company_id AND recipient_employee.id = recipient.employee_id
      CROSS JOIN LATERAL jsonb_array_elements(h.previous_assignees) AS previous(entry)
      WHERE h.company_id = t.company_id AND h.task_id = t.id AND h.action = 'CHANGED'
        AND previous.entry->>'id' = source.employee_id::text
        AND NOT (h.previous_assignees @> jsonb_build_array(jsonb_build_object('id', recipient.employee_id)))
      ORDER BY source.id, recipient.id, h.occurred_at, h.id
    ) edge
  ) forwards ON true
  ORDER BY t.created_at, t.id`;

function assignmentChains(
  originals: OriginalAssignee[],
  forwards: Forward[],
): string[][] {
  const children = new Map<string, Forward[]>();
  const recipients = new Set<string>();
  for (const forward of forwards) {
    const outgoing = children.get(forward.sourceId) ?? [];
    outgoing.push(forward);
    children.set(forward.sourceId, outgoing);
    recipients.add(forward.recipientId);
  }

  const originalsById = new Map(
    originals.map((person) => [person.employeeId, person.name]),
  );
  const chains: string[][] = [];
  const coveredOriginals = new Set<string>();
  const visitedRoots = new Set<string>();
  function visit(assignmentId: string, names: string[], seen: Set<string>) {
    const outgoing = children.get(assignmentId);
    if (!outgoing) {
      chains.push(names);
      return;
    }
    seen.add(assignmentId);
    for (const forward of outgoing) {
      if (!seen.has(forward.recipientId))
        visit(forward.recipientId, [...names, forward.recipientName], seen);
    }
    seen.delete(assignmentId);
  }

  for (const forward of forwards) {
    if (recipients.has(forward.sourceId) || visitedRoots.has(forward.sourceId))
      continue;
    coveredOriginals.add(forward.sourceEmployeeId);
    visitedRoots.add(forward.sourceId);
    visit(
      forward.sourceId,
      [originalsById.get(forward.sourceEmployeeId) ?? forward.sourceName],
      new Set(),
    );
  }
  return [
    ...originals
      .filter((person) => !coveredOriginals.has(person.employeeId))
      .map((person) => [person.name]),
    ...chains,
  ];
}

export async function readDailyTaskReportData(
  db: Queryable,
  { code, companyId, companyName, shopId }: DailyTaskReportScope,
  reportDate: string,
): Promise<DailyTaskReportData> {
  const [schema]: {
    hierarchyAvailable: boolean;
    temporaryAvailable: boolean;
    reportingAvailable: boolean;
    reschedules: boolean;
    dailyDrafts: boolean;
  }[] = await db.query(`
    SELECT to_regclass('public.task_hierarchy_items') IS NOT NULL
      AND to_regclass('public.task_hierarchy_events') IS NOT NULL AS "hierarchyAvailable",
      to_regclass('public.temporary_employees') IS NOT NULL AS "temporaryAvailable",
      to_regclass('public.temporary_reporting_submissions') IS NOT NULL AS "reportingAvailable",
      to_regclass('public.task_reschedule_requests') IS NOT NULL AS reschedules,
      ${dailyDraftsAvailable} AS "dailyDrafts"
  `);
  const rows: ReportTaskRow[] = await db.query(
    reportTasks(
      schema?.hierarchyAvailable === true,
      schema?.temporaryAvailable === true,
      schema?.reportingAvailable === true,
      schema?.reschedules === true,
      publishedProgressTable(schema?.dailyDrafts === true),
    ),
    [companyId, shopId, reportDate],
  );
  return {
    code,
    companyId,
    companyName,
    reportDate,
    tasks: rows.map(
      ({
        originals,
        forwards,
        hierarchyUpdates,
        temporaryAssignments,
        frozenWork,
        ...task
      }) => ({
        ...task,
        originalAssigneeNames: originals.map((person) => person.name),
        assignmentChains: assignmentChains(originals, forwards),
        ...(hierarchyUpdates?.length ? { hierarchyUpdates } : {}),
        ...(temporaryAssignments?.length ? { temporaryAssignments } : {}),
        updateText:
          task.updates
            .flatMap(({ personName, note }) =>
              note === null ? [] : [`${personName}: ${note}`],
            )
            .join('\n') ||
          (frozenWork === 'ALL'
            ? 'Frozen - no update required'
            : frozenWork === 'SOME' && !hierarchyUpdates?.length
              ? 'No update for active assignments'
              : 'No Update'),
      }),
    ),
  };
}
