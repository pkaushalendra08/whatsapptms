'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { DataSource } = require('typeorm');
const { activeMigrations } = require('../src/database/neon-cli.ts');
const {
  CreateTaskHierarchyReview1795055400047,
} = require('../src/database/migration/1795055400047-CreateTaskHierarchyReview.ts');
const {
  EnableDirectTaskHierarchyReview1795055400048,
} = require('../src/database/migration/1795055400048-EnableDirectTaskHierarchyReview.ts');
const {
  readMigrationLedger,
} = require('../src/database/baseline-reconciliation.ts');

async function applyMigrationRange(source, start, end) {
  const staged = new DataSource({
    ...source.options,
    migrations: activeMigrations.slice(0, end),
  });
  await staged.initialize();
  try {
    assert.deepEqual(
      (await staged.runMigrations({ transaction: 'all' })).map(({ name }) => name),
      activeMigrations.slice(start, end).map(({ name }) => name),
    );
  } finally {
    await staged.destroy();
  }
}

module.exports = async function verifyTaskProgressMigrations(options) {
  assert.equal(options.host, '127.0.0.1');
  assert.equal(options.url, undefined);
  assert.equal(options.ssl, false);
  assert.match(options.database, /^tms_progress_upgrade(?:_\d+)?$/);
  const source = new DataSource({
    ...options,
    extra: { ...options.extra, options: '-c timezone=UTC' },
    migrations: activeMigrations,
  });
  try {
    await source.initialize();
    assert.deepEqual(
      (await readMigrationLedger(source)).map(({ name }) => name),
      activeMigrations.slice(0, 3).map(({ name }) => name),
    );
    const [company, otherCompany] = await source.query(`
      INSERT INTO public.companies (name, whatsapp_prefix, timezone)
      VALUES ('Migration Company', 'MIGRATION', 'Asia/Kolkata'),
        ('Other Company', 'OTHER', 'Asia/Kolkata')
      RETURNING id`);
    const [admin, supervisor, employee, coworker, outsider] =
      await source.query(`
      INSERT INTO public.users (email, display_name, password_hash, role)
      VALUES ('admin@migration.invalid', 'Admin', 'unused', 'ADMIN'),
        ('supervisor@migration.invalid', 'Supervisor', 'unused', 'SUPERVISOR'),
        ('employee@migration.invalid', 'Employee', 'unused', 'EMPLOYEE'),
        ('coworker@migration.invalid', 'Coworker', 'unused', 'EMPLOYEE'),
        ('outsider@migration.invalid', 'Outside Admin', 'unused', 'ADMIN')
      RETURNING id`);
    [supervisor.roster, employee.roster, coworker.roster] = (
      await source.query(
        `
        INSERT INTO public.employees (company_id, name)
        VALUES ($1, 'Supervisor'), ($1, 'Employee'), ($1, 'Coworker') RETURNING id`,
        [company.id],
      )
    ).map(({ id }) => id);
    await source.query(
      `
      INSERT INTO public.company_memberships (company_id, user_id, role, employee_id)
      VALUES ($1, $2, 'ADMIN', NULL), ($1, $3, 'SUPERVISOR', $4),
        ($1, $5, 'EMPLOYEE', $6), ($1, $7, 'EMPLOYEE', $8), ($9, $10, 'ADMIN', NULL)`,
      [
        company.id,
        admin.id,
        supervisor.id,
        supervisor.roster,
        employee.id,
        employee.roster,
        coworker.id,
        coworker.roster,
        otherCompany.id,
        outsider.id,
      ],
    );

    const task = async (reference, status, createdAt, priority = null) =>
      (
        await source.query(
          `
        INSERT INTO public.tasks (company_id, created_by_user_id, origin, title,
          reference_id, status, created_at, started_at, updated_at, priority)
        VALUES ($1, $2, 'WEB', $3, $3, $4::public.work_status, $5,
          CASE WHEN $4::public.work_status = 'IN_PROGRESS' THEN $5::timestamptz END, $5, $6) RETURNING id`,
          [company.id, admin.id, reference, status, createdAt, priority],
        )
      )[0].id;
    const assign = async (
      taskId,
      assignee,
      assigner,
      status,
      assignedAt,
      completedAt,
      unassignedAt,
    ) =>
      (
        await source.query(
          `
        INSERT INTO public.task_assignments (company_id, task_id, employee_id,
          assigned_by_user_id, status, assigned_at, started_at, completed_at, unassigned_at, updated_at)
        VALUES ($1, $2, $3, $4, $5::public.work_status, $6,
          CASE WHEN $5::public.work_status::text <> 'PENDING' THEN $6::timestamptz END, $7, $8, $6) RETURNING id`,
          [
            company.id,
            taskId,
            assignee.roster,
            assigner.id,
            status,
            assignedAt,
            completedAt,
            unassignedAt,
          ],
        )
      )[0].id;
    const history = (taskId, sourceId, recipientId) =>
      source.query(
        `
      INSERT INTO public.task_assignment_history
        (company_id, task_id, action, actor_user_id, occurred_at, previous_assignees, new_assignees)
      VALUES ($1, $2, 'CHANGED', $3, '2025-01-03',
        jsonb_build_array(jsonb_build_object('id', $4::uuid)),
        jsonb_build_array(jsonb_build_object('id', $4::uuid), jsonb_build_object(
          'id', $5::uuid, 'forwarding', jsonb_build_object(
            'sourceAssignmentId', $6::uuid, 'assignmentId', $7::uuid))))`,
        [
          company.id,
          taskId,
          supervisor.id,
          supervisor.roster,
          employee.roster,
          sourceId,
          recipientId,
        ],
      );

    const legacy = await task('TSK-MIG001', 'PENDING', '2025-01-01', 'LOW');
    const pendingActive = await assign(
      legacy,
      employee,
      admin,
      'PENDING',
      '2025-01-02',
    );
    const pendingRemoved = await assign(
      legacy,
      coworker,
      admin,
      'PENDING',
      '2025-01-01',
      null,
      '2025-01-03',
    );
    const orphan = await task('TSK-MIG002', 'PENDING', '2025-01-01', 'MEDIUM');
    const forwardedWithColead = await task(
      'TSK-MIG003',
      'IN_PROGRESS',
      '2025-01-01',
      'HIGH',
    );
    const lead = await assign(
      forwardedWithColead,
      supervisor,
      admin,
      'IN_PROGRESS',
      '2025-01-01',
    );
    const recipient = await assign(
      forwardedWithColead,
      employee,
      supervisor,
      'COMPLETED',
      '2025-01-02',
      '2025-01-04',
    );
    const colead = await assign(
      forwardedWithColead,
      coworker,
      admin,
      'IN_PROGRESS',
      '2025-01-01',
    );
    await history(forwardedWithColead, lead, recipient);
    const closeOnHandoff = await task(
      'TSK-MIG004',
      'IN_PROGRESS',
      '2025-01-01',
      'CRITICAL',
    );
    const closingLead = await assign(
      closeOnHandoff,
      supervisor,
      admin,
      'IN_PROGRESS',
      '2025-01-01',
    );
    const closingRecipient = await assign(
      closeOnHandoff,
      employee,
      supervisor,
      'COMPLETED',
      '2025-01-02',
      '2025-01-04',
    );
    await history(closeOnHandoff, closingLead, closingRecipient);
    const removedForward = await task(
      'TSK-MIG005',
      'IN_PROGRESS',
      '2025-01-01',
    );
    const remainingLead = await assign(
      removedForward,
      supervisor,
      admin,
      'IN_PROGRESS',
      '2025-01-01',
    );
    const removedRecipient = await assign(
      removedForward,
      employee,
      supervisor,
      'IN_PROGRESS',
      '2025-01-02',
      null,
      '2025-01-05',
    );
    await history(removedForward, remainingLead, removedRecipient);
    const falseForward = await task('TSK-MIG006', 'IN_PROGRESS', '2025-01-01');
    const uninvolvedLead = await assign(
      falseForward,
      supervisor,
      admin,
      'IN_PROGRESS',
      '2025-01-01',
    );
    await history(falseForward, uninvolvedLead, recipient);
    const [start] = await source.query(
      `
      INSERT INTO public.task_progress_updates (company_id, assignment_id, kind,
        source, recorded_by_user_id, client_request_key, occurred_at)
      VALUES ($1, $2, 'STARTED', 'WEB', $3, $4, '2025-01-02') RETURNING id`,
      [company.id, lead, supervisor.id, randomUUID()],
    );
    const legacyPhotoBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const [legacyPhoto] = await source.query(
      `INSERT INTO public.task_progress_updates (company_id, assignment_id,
        kind, source, recorded_by_user_id, occurred_at, photo_bytes, photo_mime)
      VALUES ($1, $2, 'COMPLETED', 'WEB', $3, '2025-01-04', $4, 'image/jpeg')
      RETURNING id`,
      [company.id, recipient, employee.id, legacyPhotoBytes],
    );
    const evidence = () =>
      source.query(
        `
      SELECT kind, to_jsonb(p) - ARRAY[
        'kind', 'photo_drive_file_id', 'photo_drive_web_view_link', 'photo_size_bytes', 'photo_sha256'
      ] AS details FROM public.task_progress_updates p WHERE id = $1`,
        [start.id],
      );
    const before = await evidence();
    const assignmentHistory = () =>
      source.query(
        'SELECT to_jsonb(h) AS record FROM public.task_assignment_history h ORDER BY id',
      );
    const oldHistory = await assignmentHistory();
    const directPublishedTask = await task('TSK-MIG007', 'IN_PROGRESS', '2025-01-01');
    const directPublishedAssignment = await assign(
      directPublishedTask, employee, admin, 'IN_PROGRESS', '2025-01-02',
    );
    const reportedDirectTask = await task('TSK-MIG008', 'IN_PROGRESS', '2025-01-01');
    const reportedDirectAssignment = await assign(
      reportedDirectTask, employee, admin, 'IN_PROGRESS', '2025-01-02',
    );

    const hierarchyMigrationIndex = activeMigrations.indexOf(
      CreateTaskHierarchyReview1795055400047,
    );
    const directMigrationIndex = activeMigrations.indexOf(
      EnableDirectTaskHierarchyReview1795055400048,
    );
    assert.ok(hierarchyMigrationIndex > 3);
    assert.equal(directMigrationIndex, hierarchyMigrationIndex + 1);
    await applyMigrationRange(source, 3, hierarchyMigrationIndex);
    const receipt = () => source.query(
      `SELECT to_jsonb(r) AS saved FROM public.employee_daily_task_submissions r
       WHERE company_id = $1 AND employee_id = $2`,
      [company.id, employee.roster],
    );
    await source.query(
      `INSERT INTO public.employee_daily_task_submissions
         (company_id, employee_id, local_date, submitted_at, eligible_task_count,
          updated_task_count, eligible_task_ids)
       VALUES ($1, $2, '2025-01-04', '2025-01-04T13:00:00+05:30', 4, 4, $3::uuid[])`,
      [company.id, employee.roster, [forwardedWithColead, legacy, directPublishedTask, reportedDirectTask]],
    );
    const originalReceipt = await receipt();
    await applyMigrationRange(source, hierarchyMigrationIndex, directMigrationIndex);
    assert.deepEqual(await receipt(), originalReceipt);
    assert.deepEqual(await assignmentHistory(), oldHistory);
    assert.equal(before[0].kind, 'STARTED');
    assert.deepEqual(await evidence(), [
      { kind: 'IN_PROGRESS', details: before[0].details },
    ]);
    assert.deepEqual(
      await source.query(
        `SELECT photo_bytes, photo_mime, photo_drive_file_id,
           photo_drive_web_view_link, photo_size_bytes, photo_sha256
         FROM public.task_progress_updates WHERE id = $1`,
        [legacyPhoto.id],
      ),
      [
        {
          photo_bytes: legacyPhotoBytes,
          photo_mime: 'image/jpeg',
          photo_drive_file_id: null,
          photo_drive_web_view_link: null,
          photo_size_bytes: null,
          photo_sha256: null,
        },
      ],
    );

    const driveId = 'mock-drive-id';
    const driveLink = `https://drive.google.com/file/d/${driveId}/view?usp=sharing`;
    const digest = createHash('sha256').update(legacyPhotoBytes).digest('hex');
    const insertDrivePhoto = ({
      fileId = driveId,
      link = driveLink,
      bytes = null,
      size = legacyPhotoBytes.length,
      sha256 = digest,
      mime = 'image/jpeg',
      note = 'Photo evidence',
    } = {}) =>
      source.query(
        `INSERT INTO public.task_progress_updates (company_id, assignment_id,
        kind, source, recorded_by_user_id, occurred_at, note, photo_bytes,
        photo_mime, photo_drive_file_id, photo_drive_web_view_link, photo_size_bytes, photo_sha256)
      VALUES ($1, $2, 'PROGRESS', 'WEB', $3, '2025-01-05', $4, $5, $6, $7, $8, $9, $10)
      RETURNING photo_bytes, photo_drive_file_id, photo_drive_web_view_link, photo_size_bytes, photo_sha256`,
        [
          company.id,
          colead,
          coworker.id,
          note,
          bytes,
          mime,
          fileId,
          link,
          size,
          sha256,
        ],
      );
    for (const invalid of [
      { fileId: null },
      { link: null },
      { size: null },
      { sha256: null },
      { mime: null },
      { bytes: legacyPhotoBytes },
      { link: 'https://drive.google.com.example.test/file/d/id/view' },
      { size: 2097153 },
      { note: null },
    ]) {
      await assert.rejects(insertDrivePhoto(invalid), { code: '23514' });
    }
    assert.deepEqual(await insertDrivePhoto(), [
      {
        photo_bytes: null,
        photo_drive_file_id: driveId,
        photo_drive_web_view_link: driveLink,
        photo_size_bytes: legacyPhotoBytes.length,
        photo_sha256: digest,
      },
    ]);
    await assert.rejects(insertDrivePhoto(), { code: '23505' });

    const requestKey = randomUUID();
    const reserve = (organization, operation, fileId) =>
      source.query(
        `INSERT INTO public.task_progress_photo_uploads (company_id, assignment_id,
        operation_key, client_request_key, submission_sha256, drive_file_id)
      VALUES ($1, $2, $3, $4, $5, $6)`,
        [organization, colead, operation, requestKey, digest, fileId],
      );
    await assert.rejects(
      reserve(otherCompany.id, 'cross-company', 'other-file'),
      { code: '23503' },
    );
    await reserve(company.id, 'one-operation', 'reserved-file');
    await assert.rejects(
      reserve(company.id, 'second-operation', 'second-file'),
      { code: '23505' },
    );

    const enums = await source.query(`
      SELECT t.typname, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typnamespace = 'public'::regnamespace AND t.typname IN ('work_status', 'progress_kind')
      GROUP BY t.typname ORDER BY t.typname`);
    assert.deepEqual(enums, [
      {
        typname: 'progress_kind',
        labels: ['IN_PROGRESS', 'PROGRESS', 'COMPLETED', 'INCOMPLETE'],
      },
      { typname: 'work_status', labels: ['IN_PROGRESS', 'COMPLETED'] },
    ]);
    const assignments = new Map(
      (
        await source.query(`
      SELECT id, status, started_at = assigned_at AS starts_on_assignment,
        updated_at = assigned_at AS keeps_update_time, unassigned_at IS NOT NULL AS retired,
        (unassigned_at AT TIME ZONE 'UTC')::date::text AS removed_date
      FROM public.task_assignments
    `)
      ).map((row) => [row.id, row]),
    );
    for (const id of [pendingActive, pendingRemoved]) {
      assert.equal(assignments.get(id).status, 'IN_PROGRESS');
      assert.equal(assignments.get(id).starts_on_assignment, true);
      assert.equal(assignments.get(id).keeps_update_time, true);
    }
    assert.equal(assignments.get(pendingRemoved).removed_date, '2025-01-03');
    for (const id of [lead, closingLead, removedRecipient])
      assert.equal(assignments.get(id).retired, true);
    for (const id of [
      recipient,
      colead,
      closingRecipient,
      remainingLead,
      uninvolvedLead,
    ])
      assert.equal(assignments.get(id).retired, false);

    const tasks = new Map(
      (
        await source.query(`
      SELECT id, status, priority, is_important,
        (started_at AT TIME ZONE 'UTC')::date::text AS start_date,
        (completed_at AT TIME ZONE 'UTC')::date::text AS done_date,
        updated_at = created_at AS keeps_update_time
      FROM public.tasks
    `)
      ).map((row) => [row.id, row]),
    );
    assert.equal(tasks.get(legacy).status, 'IN_PROGRESS');
    assert.equal(tasks.get(legacy).start_date, '2025-01-02');
    assert.equal(tasks.get(orphan).start_date, '2025-01-01');
    assert.equal(tasks.get(forwardedWithColead).status, 'IN_PROGRESS');
    assert.equal(tasks.get(forwardedWithColead).done_date, null);
    assert.equal(tasks.get(closeOnHandoff).status, 'COMPLETED');
    assert.equal(tasks.get(closeOnHandoff).start_date, '2025-01-01');
    assert.equal(tasks.get(closeOnHandoff).done_date, '2025-01-04');
    assert.deepEqual(
      [legacy, orphan, forwardedWithColead, closeOnHandoff, removedForward, falseForward]
        .map((id) => tasks.get(id).priority),
      ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL', null, null],
    );
    for (const row of tasks.values()) {
      assert.equal(row.keeps_update_time, true);
      assert.equal(row.is_important, false);
    }
    await assert.rejects(
      source.query("UPDATE public.tasks SET status = 'PENDING' WHERE id = $1", [
        legacy,
      ]),
      { code: '22P02' },
    );
    await assert.rejects(
      source.query('UPDATE public.tasks SET started_at = NULL WHERE id = $1', [
        legacy,
      ]),
      { code: '23514' },
    );

    const comment = (organization, target, author, content) =>
      source.query(
        `
      INSERT INTO public.task_comments (company_id, task_id, author_user_id, content)
      VALUES ($1, $2, $3, $4) RETURNING id, created_at`,
        [organization, target, author, content],
      );
    const [saved] = await comment(
      company.id,
      legacy,
      supervisor.id,
      'Verified handoff',
    );
    assert.ok(saved.id);
    assert.ok(saved.created_at);
    await assert.rejects(
      comment(company.id, legacy, outsider.id, 'Cross-company author'),
      { code: '23503' },
    );
    await assert.rejects(
      comment(otherCompany.id, legacy, outsider.id, 'Cross-company task'),
      { code: '23503' },
    );
    await assert.rejects(comment(company.id, legacy, supervisor.id, ' \n\t'), {
      code: '23514',
    });
    await assert.rejects(
      comment(company.id, legacy, supervisor.id, 'x'.repeat(2001)),
      { code: '23514' },
    );

    const insertItem = (taskId, assignmentId, progressId) => source.query(
      `INSERT INTO public.task_hierarchy_items
         (company_id, task_id, assignment_id, progress_update_id, employee_user_id,
          supervisor_user_id, admin_user_id, local_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '2025-01-04')
       RETURNING id, stage, revision`,
      [company.id, taskId, assignmentId, progressId, employee.id, supervisor.id, admin.id],
    );
    await assert.rejects(insertItem(forwardedWithColead, recipient, start.id), {
      code: '23503', constraint: 'fk_task_hierarchy_item_progress',
    });
    await assert.rejects(insertItem(legacy, recipient, legacyPhoto.id), {
      code: '23503', constraint: 'fk_task_hierarchy_item_assignment',
    });
    const [item] = await insertItem(forwardedWithColead, recipient, legacyPhoto.id);
    assert.equal(item.stage, 'WAITING');
    assert.equal(item.revision, 1);
    await assert.rejects(insertItem(forwardedWithColead, recipient, legacyPhoto.id), {
      code: '23505',
    });
    const report = () => source.query(
      `INSERT INTO public.supervisor_task_reports
         (company_id, supervisor_user_id, local_date, request_key)
       VALUES ($1, $2, '2025-01-04', $3) RETURNING id`,
      [company.id, supervisor.id, randomUUID()],
    );
    const [submittedReport] = await report();
    await assert.rejects(report(), { code: '23505' });
    const hierarchyEvent = (taskId, actor, remark, assignmentId = recipient) => source.query(
      `INSERT INTO public.task_hierarchy_events
         (company_id, task_id, assignment_id, item_id, actor_user_id, actor_role, event_type, message)
       VALUES ($1, $2, $3, $4, $5, 'SUPERVISOR', 'SUPERVISOR_REJECTED', $6)
       RETURNING id`,
      [company.id, taskId, assignmentId, item.id, actor, remark],
    );
    await assert.rejects(hierarchyEvent(forwardedWithColead, supervisor.id, 'Revise evidence', colead), {
      code: '23503', constraint: 'fk_task_hierarchy_event_item',
    });
    await assert.rejects(hierarchyEvent(forwardedWithColead, outsider.id, 'Revise evidence'), {
      code: '23503', constraint: 'fk_task_hierarchy_event_actor',
    });
    await assert.rejects(hierarchyEvent(forwardedWithColead, supervisor.id, ' \n'), {
      code: '23514',
    });
    const [rejection] = await hierarchyEvent(forwardedWithColead, supervisor.id, 'Revise evidence');
    await assert.rejects(
      source.query('UPDATE public.task_hierarchy_events SET message = $2 WHERE id = $1', [
        rejection.id, 'Replacement remark',
      ]),
      { code: '42501' },
    );
    await assert.rejects(
      source.query('DELETE FROM public.supervisor_task_reports WHERE id = $1', [submittedReport.id]),
      { code: '42501' },
    );

    const legacyReview = async (taskId, assignmentId, stage, supervisorId, reportId = null) => {
      const [progress] = await source.query(
        `INSERT INTO public.task_progress_updates (company_id, assignment_id, kind, source,
           recorded_by_user_id, occurred_at, recorded_at, note)
         VALUES ($1, $2, 'PROGRESS', 'WEB', $3, $4, $4, 'Original Employee evidence') RETURNING id`,
        [company.id, assignmentId, employee.id, '2025-01-04T10:00:00+05:30'],
      );
      const [review] = await source.query(
        `INSERT INTO public.task_hierarchy_items (company_id, task_id, assignment_id, employee_user_id,
           local_date, progress_update_id, stage, supervisor_user_id, admin_user_id, supervisor_report_id)
         VALUES ($1, $2, $3, $4, '2025-01-04', $5, $6, $7, $8, $9) RETURNING id`,
        [company.id, taskId, assignmentId, employee.id, progress.id, stage, supervisorId, admin.id, reportId],
      );
      return { ...review, taskId, assignmentId, stage, progressId: progress.id };
    };
    const waitingSupervisor = await legacyReview(forwardedWithColead, recipient, 'WAITING', supervisor.id);
    const waitingDirect = await legacyReview(legacy, pendingActive, 'WAITING', null);
    const publishedDirect = await legacyReview(directPublishedTask, directPublishedAssignment, 'SUPERVISOR_REVIEW', supervisor.id);
    const reportedDirect = await legacyReview(reportedDirectTask, reportedDirectAssignment, 'ADMIN_REVIEW', supervisor.id, submittedReport.id);
    const savedEvent = async (review, supervisorDecision = false) => {
      const [record] = await source.query(
        `INSERT INTO public.task_hierarchy_events (company_id, task_id, assignment_id, item_id,
           actor_user_id, actor_role, event_type, stage, supervisor_report_id, local_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '2025-01-04') RETURNING id`,
        [company.id, review.taskId, review.assignmentId, review.id,
          supervisorDecision ? supervisor.id : employee.id,
          supervisorDecision ? 'SUPERVISOR' : 'EMPLOYEE',
          supervisorDecision ? 'SUPERVISOR_APPROVED' : 'EMPLOYEE_UPDATE_RECEIVED',
          review.stage, supervisorDecision ? submittedReport.id : null],
      );
      return record.id;
    };
    const historicalIds = [rejection.id, await savedEvent(publishedDirect), await savedEvent(reportedDirect, true)];
    const savedHistory = () => source.query(
      `SELECT to_jsonb(h) - 'photo_bytes' - 'photo_mime' AS saved
       FROM public.task_hierarchy_events h WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [historicalIds],
    );
    const reviewRequestKey = randomUUID();
    await source.query(
      `INSERT INTO public.task_hierarchy_requests (company_id, actor_user_id, request_key, operation, fingerprint, response)
       VALUES ($1, $2, $3, 'supervisor-report', 'fixture', '{"submitted":true}')`,
      [company.id, supervisor.id, reviewRequestKey],
    );
    const savedLedger = () => source.query(
      'SELECT to_jsonb(r) AS saved FROM public.task_hierarchy_requests r WHERE request_key = $1',
      [reviewRequestKey],
    );
    const savedReport = () => source.query(
      'SELECT to_jsonb(r) AS saved FROM public.supervisor_task_reports r WHERE id = $1',
      [submittedReport.id],
    );
    const savedAssignmentHistory = () => source.query(
      'SELECT to_jsonb(h) AS saved FROM public.task_assignment_history h WHERE company_id = $1 ORDER BY id',
      [company.id],
    );
    const [legacyAssignmentBefore] = await source.query(
      'SELECT to_jsonb(a) AS saved FROM public.task_assignments a WHERE id = $1',
      [pendingActive],
    );
    const assignmentHistoryBefore = await savedAssignmentHistory();
    const [historyBefore, ledgerBefore, reportBefore] = await Promise.all([savedHistory(), savedLedger(), savedReport()]);
    await assert.rejects(source.query(
      "UPDATE public.task_hierarchy_items SET stage = 'ADMIN_REVIEW' WHERE id = $1",
      [waitingDirect.id],
    ), { code: '23514', constraint: 'ck_hierarchy_admin_handoff' });

    // Legacy completions include a submitted report and an employee who missed yesterday's submission.
    const [{ observed, yesterday }] = await source.query("SELECT statement_timestamp()::text AS observed, (statement_timestamp() - interval '1 day')::text AS yesterday");
    const pendingDone = await task('TSK-DFT001', 'IN_PROGRESS', observed);
    const reportedDone = await task('TSK-DFT002', 'IN_PROGRESS', observed);
    const missedDone = await task('TSK-DFT003', 'IN_PROGRESS', yesterday);
    for (const [taskId, completedAt] of [[pendingDone, observed], [reportedDone, observed], [missedDone, yesterday]]) {
      await source.query(`UPDATE public.tasks SET status = 'COMPLETED', completed_at = $2 WHERE id = $1`, [taskId, completedAt]);
      await source.query(`WITH a AS (
        INSERT INTO public.task_assignments (company_id, task_id, employee_id, assigned_by_user_id, status, assigned_at, started_at, completed_at)
        VALUES ($1,$2,$3,$4,'COMPLETED',$5,$5,$5) RETURNING id
      ) INSERT INTO public.task_progress_updates (company_id, assignment_id, kind, source, recorded_by_user_id, note, occurred_at, recorded_at)
        SELECT $1, id, 'COMPLETED', 'WEB', $6, 'Done', $5, $5 FROM a`,
      [company.id, taskId, employee.roster, supervisor.id, completedAt, employee.id]);
    }
    await source.query(`INSERT INTO public.employee_daily_task_submissions
      (company_id,employee_id,local_date,submitted_at,eligible_task_count,updated_task_count,eligible_task_ids)
      VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'Asia/Kolkata')::date,$3,1,1,$4)`,
    [company.id, employee.roster, observed, [reportedDone]]);
    const receiptsBeforeUpgrade = await receipt();
    const [{ beforeReport, atReport, afterReport }] = await source.query(`SELECT
      day_start + interval '1 hour' AS "beforeReport", day_start + interval '2 hours' AS "atReport",
      day_start + interval '3 hours' AS "afterReport" FROM
      (SELECT date_trunc('day', now(), 'Asia/Kolkata') AS day_start) clock`);
    await source.query(`INSERT INTO public.supervisor_task_reports
      (company_id,supervisor_user_id,local_date,request_key,submitted_at)
      VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'Asia/Kolkata')::date,$4,$3)`,
    [company.id, supervisor.id, atReport, randomUUID()]);
    const retainedDone = [];
    for (const [reference, time] of [['TSK-DFT004', beforeReport], ['TSK-DFT005', afterReport]]) {
      const finished = new Date(time.getTime() + 5);
      const taskId = await task(reference, 'IN_PROGRESS', time);
      const assignmentId = await assign(taskId, supervisor, admin, 'COMPLETED', time, finished, null);
      await source.query("UPDATE public.tasks SET status = 'COMPLETED', completed_at = $2 WHERE id = $1", [taskId, finished]);
      await source.query(`INSERT INTO public.task_progress_updates
        (company_id, assignment_id, kind, source, recorded_by_user_id, occurred_at, recorded_at)
        VALUES ($1,$2,'COMPLETED','WEB',$3,$4,$4)`, [company.id, assignmentId, supervisor.id, time]);
      retainedDone.push(taskId);
    }
    assert.deepEqual((await source.runMigrations({ transaction: 'all' })).map(({ name }) => name),
      activeMigrations.slice(directMigrationIndex).map(({ name }) => name));
    const migrated = await source.query(`SELECT t.status, a.status AS assignment, p.daily_draft
      FROM public.tasks t JOIN public.task_assignments a ON a.company_id = t.company_id AND a.task_id = t.id
      JOIN public.task_progress_updates p ON p.company_id = a.company_id AND p.assignment_id = a.id
      WHERE t.id = ANY($1::uuid[]) ORDER BY t.reference_id`, [[pendingDone, reportedDone, missedDone, ...retainedDone]]);
    assert.deepEqual(migrated, [
      { status: 'IN_PROGRESS', assignment: 'IN_PROGRESS', daily_draft: true },
      { status: 'COMPLETED', assignment: 'COMPLETED', daily_draft: false },
      { status: 'IN_PROGRESS', assignment: 'IN_PROGRESS', daily_draft: true },
      { status: 'COMPLETED', assignment: 'COMPLETED', daily_draft: false },
      { status: 'IN_PROGRESS', assignment: 'IN_PROGRESS', daily_draft: true },
    ]);
    assert.deepEqual(await source.runMigrations({ transaction: 'all' }), []);
    const reviewedItems = new Map((await source.query(
      `SELECT id, progress_update_id, stage, revision, supervisor_user_id, supervisor_report_id
       FROM public.task_hierarchy_items WHERE company_id = $1`,
      [company.id],
    )).map(({ id, ...record }) => [id, record]));
    for (const [review, stage, revision, supervisorId, reportId] of [
      [waitingSupervisor, 'SUPERVISOR_REVIEW', 2, supervisor.id, null],
      [waitingDirect, 'ADMIN_REVIEW', 2, null, null],
      [publishedDirect, 'ADMIN_REVIEW', 2, null, null],
      [reportedDirect, 'ADMIN_REVIEW', 1, supervisor.id, submittedReport.id],
    ]) {
      assert.deepEqual(reviewedItems.get(review.id), {
        progress_update_id: review.progressId, stage, revision,
        supervisor_user_id: supervisorId, supervisor_report_id: reportId,
      });
    }
    assert.equal(reviewedItems.get(item.id).stage, 'WAITING');
    const publishedEvents = await source.query(
      `SELECT item_id, recipient_user_id, stage FROM public.task_hierarchy_events
       WHERE event_type = 'EMPLOYEE_UPDATE_RECEIVED' AND item_id = ANY($1::uuid[])`,
      [[waitingSupervisor.id, waitingDirect.id, publishedDirect.id]],
    );
    assert.equal(publishedEvents.length, 3);
    assert.deepEqual(publishedEvents.find(({ item_id }) => item_id === waitingSupervisor.id), {
      item_id: waitingSupervisor.id, recipient_user_id: supervisor.id, stage: 'SUPERVISOR_REVIEW',
    });
    assert.deepEqual(publishedEvents.find(({ item_id }) => item_id === waitingDirect.id), {
      item_id: waitingDirect.id, recipient_user_id: admin.id, stage: 'ADMIN_REVIEW',
    });
    await assert.rejects(source.query(
      "UPDATE public.task_hierarchy_items SET stage = 'SUPERVISOR_REWORK' WHERE id = $1",
      [waitingDirect.id],
    ), { code: '23514', constraint: 'ck_hierarchy_review_route' });
    assert.deepEqual(await savedHistory(), historyBefore);
    const [{ preserved }] = await source.query(
      `SELECT count(*)::int AS preserved FROM public.task_hierarchy_events
       WHERE id = ANY($1::uuid[]) AND photo_bytes IS NULL AND photo_mime IS NULL`,
      [historicalIds],
    );
    assert.equal(preserved, historicalIds.length);
    assert.deepEqual(await savedLedger(), ledgerBefore);
    assert.deepEqual(await savedReport(), reportBefore);
    assert.deepEqual(await receipt(), receiptsBeforeUpgrade);
    assert.deepEqual(await savedAssignmentHistory(), assignmentHistoryBefore);
    const [legacyAssignmentAfter] = await source.query(
      `SELECT to_jsonb(a) - 'assignment_type' - 'temporary_employee_id' - 'rescheduled_due_at' AS saved,
        assignment_type, temporary_employee_id, rescheduled_due_at FROM public.task_assignments a WHERE id = $1`,
      [pendingActive],
    );
    assert.deepEqual(legacyAssignmentAfter, {
      ...legacyAssignmentBefore,
      assignment_type: 'INTERNAL',
      temporary_employee_id: null,
      rescheduled_due_at: null,
    });

    const [department, otherDepartment] = await source.query(
      `INSERT INTO public.departments (company_id, name)
       VALUES ($1, 'Temporary Test'), ($2, 'Temporary Test') RETURNING id`,
      [company.id, otherCompany.id],
    );
    const createTemporaryEmployee = async (companyId, departmentId, actorId, name) => (
      await source.query(
        `INSERT INTO public.temporary_employees (company_id, department_id, created_by_user_id, name)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [companyId, departmentId, actorId, name],
      )
    )[0].id;
    const temporaryId = await createTemporaryEmployee(company.id, department.id, admin.id, 'Anil Singh');
    assert.notEqual(temporaryId, await createTemporaryEmployee(company.id, department.id, admin.id, 'Anil Singh'));
    const outsideTempId = await createTemporaryEmployee(otherCompany.id, otherDepartment.id, outsider.id, 'Anil Singh');
    await assert.rejects(
      createTemporaryEmployee(company.id, otherDepartment.id, admin.id, 'Wrong Department'),
      { code: '23503', constraint: 'fk_temporary_employees_department' },
    );
    await assert.rejects(
      createTemporaryEmployee(company.id, department.id, admin.id, ' '),
      { code: '23514', constraint: 'ck_temporary_employees_name' },
    );

    const assignTemporary = (type, temporaryEmployeeId, employeeId = null) => source.query(
      `INSERT INTO public.task_assignments
        (company_id, task_id, assigned_by_user_id, assignment_type, temporary_employee_id, employee_id,
         status, assigned_at, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'IN_PROGRESS', statement_timestamp(), statement_timestamp())`,
      [company.id, legacy, admin.id, type, temporaryEmployeeId, employeeId],
    );
    for (const target of [outsideTempId, randomUUID()]) {
      await assert.rejects(assignTemporary('TEMPORARY', target), {
        code: '23503', constraint: 'fk_assignments_temporary_employee',
      });
    }
    for (const [type, target, employeeId] of [
      ['INTERNAL', temporaryId, null], ['INTERNAL', null, null],
      ['TEMPORARY', temporaryId, employee.roster], ['TEMPORARY', null, null],
    ]) {
      await assert.rejects(assignTemporary(type, target, employeeId), {
        code: '23514', constraint: 'ck_assignments_assignee',
      });
    }
    await assignTemporary('TEMPORARY', temporaryId);
    await assert.rejects(assignTemporary('TEMPORARY', temporaryId), {
      code: '23505', constraint: 'uq_assignments_current_temporary_employee',
    });
    await source.query(
      `UPDATE public.temporary_employees SET is_active = false,
        archived_at = clock_timestamp(), archived_by_user_id = $2 WHERE id = $1`,
      [temporaryId, admin.id],
    );
    const [{ temporary_employee_id: savedTemporaryId }] = await source.query(
      `SELECT temporary_employee_id FROM public.task_assignments
       WHERE company_id = $1 AND task_id = $2 AND assignment_type = 'TEMPORARY'`,
      [company.id, legacy],
    );
    assert.equal(savedTemporaryId, temporaryId);

    const [security] = await source.query(`
      SELECT (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public') AS policies,
        (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND (c.relrowsecurity OR c.relforcerowsecurity)) AS flagged`);
    assert.deepEqual(security, { policies: 0, flagged: 0 });
    console.log(
      'PASS: task status and forwarding upgrades, comments, frozen receipts, hierarchy review upgrades, and temporary employee assignment constraints.',
    );
  } finally {
    if (source.isInitialized) await source.destroy();
  }
};
