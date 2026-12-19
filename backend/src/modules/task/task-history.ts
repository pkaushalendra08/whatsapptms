import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { WorkScope } from '../core/core.service';
import { supervisedEmployee } from '../core/supervisor-scope';
import { maxCompletionPhotoBytes } from './completion-photo';
import { taskQueryString } from './task-validation';
import {
  forwardingHistoryFrom,
  temporaryAssignmentSupervisor,
} from './task-visibility';

export type HistoryPageQuery = {
  page?: string;
  perPage?: string;
  pageSize?: string;
};

type TaskPhoto =
  | { bytes: Buffer; mime: string; driveFileId: null; size: null; sha256: null }
  | {
      bytes: null;
      mime: string;
      driveFileId: string;
      size: number;
      sha256: string;
    };

export function hasForwardedTaskAssignment(
  company: string,
  task: string,
  matchingAssignment: string,
) {
  return `EXISTS (
    SELECT 1 ${forwardingHistoryFrom(company, task)}
    AND ${matchingAssignment}
  )`;
}

export async function forwardedTaskAssignments(
  manager: EntityManager,
  company: string,
  task: string,
  submittedEmployeeIds: string[] = [],
) {
  const rows: {
    assignmentId: string;
    employeeId: string;
    name: string;
    active: boolean;
    retiredSourceEmployeeId: string | null;
  }[] = await manager.query(
    `SELECT DISTINCT recipient.id AS "assignmentId", recipient.employee_id AS "employeeId",
       employee.name, recipient.unassigned_at IS NULL AS active,
       CASE WHEN source.unassigned_at IS NOT NULL THEN source.employee_id END AS "retiredSourceEmployeeId"
     ${forwardingHistoryFrom('$1', '$2')}
       AND (recipient.unassigned_at IS NULL OR recipient.employee_id = ANY($3::uuid[])
         OR source.employee_id = ANY($3::uuid[]))
     ORDER BY employee.name, recipient.id`,
    [company, task, submittedEmployeeIds],
  );
  return {
    active: rows
      .filter((row) => row.active)
      .map(({ assignmentId, employeeId, name }) => ({
        assignmentId,
        employeeId,
        name,
      })),
    removedEmployeeIds: new Set([
      ...rows.filter((row) => !row.active).map((row) => row.employeeId),
      ...rows.flatMap(({ retiredSourceEmployeeId }) =>
        retiredSourceEmployeeId ? [retiredSourceEmployeeId] : [],
      ),
    ]),
  };
}

export async function recordAssignmentChange(
  manager: EntityManager,
  company: string,
  task: string,
  actor: string,
  previous: string[],
  next: string[],
  previousDepartment: string | null,
  forwarding?: { assignmentId: string; sourceAssignmentId: string } & (
    | { employeeId: string; temporaryEmployeeId?: never }
    | { employeeId?: never; temporaryEmployeeId: string }
  ),
  temporary = { previous: [] as string[], next: [] as string[] },
) {
  if (
    previous.length === next.length &&
    previous.every((employee) => next.includes(employee)) &&
    temporary.previous.length === temporary.next.length &&
    temporary.previous.every((employee) => temporary.next.includes(employee))
  )
    return;
  const assignee = `jsonb_build_object('id', e.id, 'name', e.name)`;
  const nextAssignee = forwarding?.employeeId
    ? `${assignee} || CASE WHEN e.id = $7::uuid THEN jsonb_build_object('forwarding', jsonb_build_object(
        'assignmentId', $8::uuid, 'sourceAssignmentId', $9::uuid
      )) ELSE '{}'::jsonb END`
    : assignee;
  const includeTemporary =
    temporary.previous.length > 0 || temporary.next.length > 0;
  const previousTemporary = forwarding ? '$10' : '$7';
  const nextTemporary = forwarding ? '$11' : '$8';
  const previousRoster = `COALESCE(roster.previous, '[]'::jsonb)${includeTemporary ? " || COALESCE(temporary_roster.previous, '[]'::jsonb)" : ''}`;
  const nextRoster = `COALESCE(roster.next, '[]'::jsonb)${includeTemporary ? " || COALESCE(temporary_roster.next, '[]'::jsonb)" : ''}`;
  const temporaryRecord =
    "jsonb_build_object('assignmentType', 'TEMPORARY', 'temporaryEmployeeId', te.id, 'name', te.name)";
  const nextTemporaryRecord = forwarding?.temporaryEmployeeId
    ? `${temporaryRecord} || CASE WHEN te.id = $7::uuid THEN jsonb_build_object('forwarding', jsonb_build_object(
        'assignmentId', $8::uuid, 'sourceAssignmentId', $9::uuid
      )) ELSE '{}'::jsonb END`
    : temporaryRecord;
  await manager.query(
    `INSERT INTO public.task_assignment_history (
       company_id, task_id, action, actor_user_id, actor_name, occurred_at,
       previous_assignees, new_assignees, previous_department_id, department_id, department_name
     )
     SELECT t.company_id, t.id, CASE WHEN cardinality($4::uuid[]) = 0${includeTemporary ? ` AND cardinality(${previousTemporary}::uuid[]) = 0` : ''} THEN 'INITIAL' ELSE 'CHANGED' END,
       u.id, u.display_name, clock_timestamp(), ${previousRoster}, ${nextRoster},
       $6, t.department_id, d.name
     FROM public.tasks t
     JOIN public.users u ON u.id = $3

     LEFT JOIN public.departments d ON d.company_id = t.company_id AND d.id = t.department_id
     CROSS JOIN LATERAL (
       SELECT jsonb_agg(${assignee} ORDER BY lower(e.name), e.id)
         FILTER (WHERE e.id = ANY($4)) AS previous,
         jsonb_agg(${nextAssignee} ORDER BY lower(e.name), e.id)
         FILTER (WHERE e.id = ANY($5)) AS next
       FROM public.employees e WHERE e.company_id = t.company_id AND e.id = ANY($4::uuid[] || $5::uuid[])
     ) roster
     ${
       includeTemporary
         ? `CROSS JOIN LATERAL (
       SELECT jsonb_agg(${temporaryRecord} ORDER BY lower(te.name), te.id)
         FILTER (WHERE te.id = ANY(${previousTemporary}::uuid[])) AS previous,
         jsonb_agg(${nextTemporaryRecord} ORDER BY lower(te.name), te.id)
         FILTER (WHERE te.id = ANY(${nextTemporary}::uuid[])) AS next
       FROM public.temporary_employees te WHERE te.company_id = t.company_id
         AND te.id = ANY(${previousTemporary}::uuid[] || ${nextTemporary}::uuid[])
     ) temporary_roster`
         : ''
     }
     WHERE t.company_id = $1 AND t.id = $2`,
    [
      company,
      task,
      actor,
      previous,
      next,
      previousDepartment,
      ...(forwarding
        ? [
            forwarding.employeeId ?? forwarding.temporaryEmployeeId,
            forwarding.assignmentId,
            forwarding.sourceAssignmentId,
          ]
        : []),
      ...(includeTemporary ? [temporary.previous, temporary.next] : []),
    ],
  );
}

const employeeInScope = `(e.id = $3::uuid OR (${supervisedEmployee('e', '$4')}))`;
const internalProgressVisibility = `CASE WHEN $4::uuid[] IS NOT NULL THEN
      p.department_id = ANY($4) OR (p.department_id IS NULL AND ${employeeInScope})
    ELSE $3::uuid IS NULL OR a.employee_id = $3 END`;
const progressFrom = `FROM public.task_assignments a
  JOIN public.task_progress_updates p ON p.company_id = a.company_id AND p.assignment_id = a.id
  JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id
  WHERE a.company_id = $1 AND a.task_id = $2
    AND p.kind IN ('PROGRESS', 'COMPLETED', 'INCOMPLETE')
    AND (${internalProgressVisibility})`;

const mixedProgressFrom = `FROM public.task_assignments a
  JOIN public.task_progress_updates p ON p.company_id = a.company_id AND p.assignment_id = a.id
  JOIN public.tasks task ON task.company_id = a.company_id AND task.id = a.task_id
  LEFT JOIN public.employees e ON e.company_id = a.company_id AND e.id = a.employee_id
  LEFT JOIN public.temporary_employees te ON te.company_id = a.company_id AND te.id = a.temporary_employee_id
  LEFT JOIN public.users recorder ON recorder.id = p.recorded_by_user_id
  WHERE a.company_id = $1 AND a.task_id = $2
    AND p.kind IN ('PROGRESS', 'COMPLETED', 'INCOMPLETE')
    AND ((e.id IS NOT NULL AND (${internalProgressVisibility})) OR
      (te.id IS NOT NULL AND p.source = 'WEB' AND ($3::uuid IS NULL OR (
        p.department_id = ANY($4::uuid[]) AND EXISTS (
          SELECT 1 FROM public.company_memberships owner WHERE owner.company_id = a.company_id
            AND owner.user_id = ${temporaryAssignmentSupervisor('a', 'task', { at: 'a.unassigned_at', department: 'te.department_id', includeTemporaryHandoff: true })}
            AND owner.employee_id = $3
        )
      ))))`;

const includesViewer = `jsonb_build_array(jsonb_build_object('id', $3::uuid))`;
const assignmentsFrom = `FROM public.task_assignment_history h
  WHERE h.company_id = $1 AND h.task_id = $2
    AND (CASE WHEN $4::uuid[] IS NOT NULL THEN
      (h.previous_department_id IS NULL OR h.previous_department_id = ANY($4))
      AND (h.department_id IS NULL OR h.department_id = ANY($4))
      AND (
        h.department_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM jsonb_to_recordset(h.previous_assignees || h.new_assignees) AS person(id uuid)
          JOIN public.employees e ON e.company_id = h.company_id AND e.id = person.id
          WHERE ${employeeInScope}
            AND ((h.previous_assignees @> jsonb_build_array(jsonb_build_object('id', e.id))) <>
                 (h.new_assignees @> jsonb_build_array(jsonb_build_object('id', e.id))))
        )
      )
    ELSE $3::uuid IS NULL OR
      ((h.previous_assignees @> ${includesViewer}) <> (h.new_assignees @> ${includesViewer}))
    END)`;

function displayRoster(
  roster: 'previous_assignees' | 'new_assignees',
  department: 'previous_department_id' | 'department_id',
  includeTemporary: boolean,
) {
  const responsible = includeTemporary
    ? `AND $3::uuid = (
    SELECT owner.employee_id
    FROM public.task_assignments historical
    JOIN public.tasks task ON task.company_id = historical.company_id AND task.id = historical.task_id
    LEFT JOIN public.company_memberships owner ON owner.company_id = historical.company_id
      AND owner.user_id = ${temporaryAssignmentSupervisor('historical', 'task', { at: 'LEAST(h.occurred_at, historical.unassigned_at)', department: `h.${department}` })}
    WHERE historical.company_id = h.company_id AND historical.task_id = h.task_id
      AND historical.temporary_employee_id = person."temporaryEmployeeId" AND historical.assigned_at <= h.occurred_at
    ORDER BY historical.assigned_at DESC, historical.id DESC LIMIT 1
  )`
    : '';
  return `(SELECT COALESCE(jsonb_agg(CASE WHEN person."temporaryEmployeeId" IS NULL
       THEN jsonb_build_object('id', person.id, 'name', COALESCE(person.name, e.name))
       ELSE jsonb_build_object('id', person."temporaryEmployeeId", 'name', person.name,
         'assignmentType', 'TEMPORARY', 'temporaryEmployeeId', person."temporaryEmployeeId")
       END ORDER BY lower(COALESCE(person.name, e.name)), COALESCE(person.id, person."temporaryEmployeeId")), '[]'::jsonb)
     FROM jsonb_to_recordset(h.${roster}) AS person(id uuid, name text, "temporaryEmployeeId" uuid)
     LEFT JOIN public.employees e ON e.company_id = h.company_id AND e.id = person.id
     WHERE (e.id IS NOT NULL AND CASE WHEN $4::uuid[] IS NOT NULL THEN h.${department} IS NOT NULL OR ${employeeInScope}
       ELSE $3::uuid IS NULL OR person.id = $3 END)
       OR (person."temporaryEmployeeId" IS NOT NULL AND CASE WHEN $4::uuid[] IS NOT NULL
         THEN h.${department} = ANY($4) ${responsible} ELSE $3::uuid IS NULL END))`;
}

export async function taskHistoryPage(
  manager: EntityManager,
  scope: WorkScope,
  task: string,
  type: 'assignment' | 'progress',
  query: HistoryPageQuery,
  includeTemporary = false,
  draftViewer?: string,
) {
  const page = Number(taskQueryString(query.page, 'page') ?? 1);
  const requestedSize = taskQueryString(query.perPage, 'perPage');
  const alias = taskQueryString(query.pageSize, 'pageSize');
  const perPage = Number(requestedSize ?? alias ?? 25);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(perPage) ||
    perPage < 1 ||
    perPage > 100
  ) {
    throw new BadRequestException('Invalid history pagination.');
  }

  const assignment = type === 'assignment';
  const previousRoster =
    assignment &&
    displayRoster(
      'previous_assignees',
      'previous_department_id',
      includeTemporary,
    );
  const nextRoster =
    assignment &&
    displayRoster('new_assignees', 'department_id', includeTemporary);
  const from = assignment
    ? assignmentsFrom +
      (includeTemporary
        ? ` AND ($4::uuid[] IS NULL OR NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(h.previous_assignees || h.new_assignees) AS person(entry)
      WHERE person.entry ? 'temporaryEmployeeId'
    ) OR ${previousRoster} IS DISTINCT FROM ${nextRoster})`
        : '')
    : (includeTemporary ? mixedProgressFrom : progressFrom) +
      (draftViewer
        ? ' AND (NOT p.daily_draft OR (a.employee_id = $3 AND p.recorded_by_user_id = $7))'
        : '');
  const order = assignment
    ? 'h.occurred_at, h.id'
    : 'p.recorded_at DESC, p.id DESC';
  const itemOrder = assignment
    ? 'item."occurredAt", item.id'
    : 'item."recordedAt" DESC, item.id DESC';
  const fields = assignment
    ? `h.id, h.action, h.actor_user_id AS "actorId",
       COALESCE(h.actor_name, (SELECT u.display_name FROM public.users u WHERE u.id = h.actor_user_id)) AS "actorName",
       h.occurred_at AS "occurredAt", h.department_name AS "departmentName",
       ${previousRoster} AS "previousAssignees",
       ${nextRoster} AS "newAssignees"`
    : `p.id, p.kind AS action, p.note, p.incomplete_reason AS "incompleteReason", p.quantity_done::float8 AS "quantityDone",
       p.occurred_at AS "occurredAt", p.recorded_at AS "recordedAt", a.employee_id AS "employeeId",
       COALESCE(p.employee_name, e.name${includeTemporary ? ', te.name' : ''}) AS "employeeName", (p.photo_mime IS NOT NULL) AS "hasPhoto",
       p.photo_drive_web_view_link AS "photoWebViewLink",
       ${
         includeTemporary
           ? `CASE WHEN te.id IS NOT NULL THEN 'TEMPORARY' END AS "assignmentType",
       a.id AS "assignmentId", te.id AS "temporaryEmployeeId",
       CASE WHEN te.id IS NOT NULL THEN p.recorded_by_user_id END AS "actorId",
       CASE WHEN te.id IS NOT NULL THEN recorder.display_name END AS "actorName",
       CASE WHEN te.id IS NOT NULL THEN 'IN_PROGRESS' END AS "previousStatus",
       CASE WHEN te.id IS NOT NULL THEN CASE WHEN p.kind = 'COMPLETED' THEN 'COMPLETED' ELSE 'IN_PROGRESS' END END AS "newStatus",`
           : ''
       }
       (SELECT name FROM public.departments d WHERE d.company_id = p.company_id AND d.id = p.department_id) AS "departmentName"`;

  const [result] = await manager.query(
    `WITH counted AS (SELECT count(*)::int AS total ${from}),
      paging AS (SELECT total, LEAST($6::bigint, GREATEST(1, ceil(total::numeric / $5::int)))::int AS page FROM counted)
     SELECT paging.total, paging.page, $5::int AS "perPage", (paging.page::bigint * $5 < paging.total) AS "hasMore",
       COALESCE(jsonb_agg(to_jsonb(item) ORDER BY ${itemOrder}) FILTER (WHERE item.id IS NOT NULL), '[]'::jsonb) AS items
     FROM paging LEFT JOIN LATERAL (
       SELECT ${fields} ${from}
       ORDER BY ${order} LIMIT $5 OFFSET ((paging.page::bigint - 1) * $5)
     ) item ON true GROUP BY paging.total, paging.page`,
    [
      scope.companyId,
      task,
      scope.employeeId,
      scope.supervisorDepartmentIds ?? null,
      perPage,
      page,
      ...(draftViewer && !assignment ? [draftViewer] : []),
    ],
  );
  return result;
}

export async function taskHistoryPhoto(
  manager: EntityManager,
  scope: WorkScope,
  task: string,
  update: string,
  includeTemporary = false,
  draftViewer?: string,
): Promise<TaskPhoto> {
  const [photo]: {
    bytes: Buffer | null;
    mime: string | null;
    driveFileId: string | null;
    size: number | null;
    sha256: string | null;
  }[] = await manager.query(
    `SELECT p.photo_bytes AS bytes, p.photo_mime AS mime,
       p.photo_drive_file_id AS "driveFileId", p.photo_size_bytes AS size,
       p.photo_sha256 AS sha256
     ${includeTemporary ? mixedProgressFrom : progressFrom} AND p.id = $5
       ${draftViewer ? 'AND (NOT p.daily_draft OR (a.employee_id = $3 AND p.recorded_by_user_id = $6))' : ''}
       AND (p.photo_bytes IS NOT NULL OR p.photo_drive_file_id IS NOT NULL)`,
    [
      scope.companyId,
      task,
      scope.employeeId,
      scope.supervisorDepartmentIds ?? null,
      update,
      ...(draftViewer ? [draftViewer] : []),
    ],
  );
  if (photo?.mime) {
    if (photo.bytes && photo.driveFileId === null) {
      return {
        bytes: photo.bytes,
        mime: photo.mime,
        driveFileId: null,
        size: null,
        sha256: null,
      };
    }
    if (
      photo.bytes === null &&
      photo.driveFileId &&
      typeof photo.size === 'number' &&
      Number.isSafeInteger(photo.size) &&
      photo.size > 0 &&
      photo.size <= maxCompletionPhotoBytes &&
      typeof photo.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(photo.sha256)
    ) {
      return {
        bytes: null,
        mime: photo.mime,
        driveFileId: photo.driveFileId,
        size: photo.size,
        sha256: photo.sha256,
      };
    }
  }
  throw new NotFoundException('Photo not found.');
}
