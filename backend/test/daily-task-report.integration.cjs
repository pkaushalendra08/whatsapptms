'use strict';

// node -r ts-node/register/transpile-only test/daily-task-report.integration.cjs --disposable
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const {
  mkdtemp,
  realpath,
  rm,
  unlink,
  writeFile,
} = require('node:fs/promises');
const path = require('node:path');
const { mock } = require('node:test');
const { DataSource } = require('typeorm');

const day = '2025-01-10';
const oldest = '2023-01-01T00:00:00Z';
const beforeDay = '2025-01-09T18:29:59.999999Z';
const start = '2025-01-09T18:30:00Z';
const morning = '2025-01-10T03:00:00Z';
const mid = '2025-01-10T08:00:00Z';
const late = '2025-01-10T16:00:00Z';
const last = '2025-01-10T18:29:59.999999Z';
const end = '2025-01-10T18:30:00Z';
const photoOrigin = 'https://tms.example.test';
const driveLink = (id) =>
  `https://drive.google.com/file/d/${id}/view?resourcekey=0-${id}%2Dkey&usp=sharing`;
const picture = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

// Relevant PostgreSQL fixture columns only. This suite never runs migrations.
const fixtureSchema = `
  CREATE TYPE public.application_role AS ENUM ('ADMIN', 'EMPLOYEE', 'SUPERVISOR');
  CREATE TYPE public.work_status AS ENUM ('IN_PROGRESS', 'COMPLETED');
  CREATE TYPE public.progress_kind AS ENUM ('IN_PROGRESS', 'PROGRESS', 'COMPLETED', 'INCOMPLETE');
  CREATE TYPE public.task_origin AS ENUM ('WEB', 'WHATSAPP');
  CREATE TYPE public.wa_direction AS ENUM ('INBOUND', 'OUTBOUND');
  CREATE TYPE public.wa_kind AS ENUM ('INBOUND_MESSAGE', 'REPLY');
  CREATE TYPE public.wa_state AS ENUM ('PROCESSED', 'QUEUED', 'SENDING', 'SUBMITTED', 'FAILED', 'UNCERTAIN');
  CREATE TABLE public.companies (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, whatsapp_prefix text UNIQUE NOT NULL,
    timezone text NOT NULL DEFAULT 'Asia/Kolkata', allows_subcategories boolean NOT NULL,
    is_active boolean NOT NULL DEFAULT true
  );
  CREATE TABLE public.subcategories (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, code text UNIQUE NOT NULL
  );
  CREATE TABLE public.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), display_name text NOT NULL, email text UNIQUE NOT NULL,
    role public.application_role NOT NULL, is_active boolean NOT NULL DEFAULT true,
    auth_version integer NOT NULL DEFAULT 1, is_shared_team_account boolean NOT NULL DEFAULT false,
    password_hash text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), whatsapp_number text UNIQUE
  );
  CREATE TABLE public.revoked_web_sessions (fingerprint text PRIMARY KEY);
  CREATE TABLE public.employees (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, name text NOT NULL,
    is_active boolean NOT NULL DEFAULT true, whatsapp_number text
  );
  CREATE TABLE public.company_memberships (
    company_id uuid NOT NULL, user_id uuid NOT NULL, employee_id uuid,
    role public.application_role NOT NULL, is_active boolean NOT NULL DEFAULT true,
    PRIMARY KEY (company_id, user_id)
  );
  CREATE TABLE public.departments (id uuid PRIMARY KEY, company_id uuid NOT NULL, name text NOT NULL);
  CREATE TABLE public.employee_departments (company_id uuid, employee_id uuid, department_id uuid);
  CREATE TABLE public.supervisor_departments (company_id uuid, supervisor_user_id uuid, department_id uuid);
  CREATE TABLE public.tasks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, shop_id uuid,
    department_id uuid, title text NOT NULL, description text NOT NULL, status public.work_status NOT NULL,
    created_at timestamptz NOT NULL, started_at timestamptz, completed_at timestamptz, due_at timestamptz,
    reference_id text NOT NULL, target_quantity numeric, quantity_unit text, assigned_by uuid,
    original_assigner_user_id uuid, created_by_user_id uuid NOT NULL
  );
  CREATE TABLE public.task_assignments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, task_id uuid NOT NULL,
    employee_id uuid NOT NULL, assigned_by_user_id uuid NOT NULL, assigned_at timestamptz NOT NULL,
    status public.work_status NOT NULL DEFAULT 'IN_PROGRESS', unassigned_at timestamptz
  );
  CREATE TABLE public.task_assignment_history (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, task_id uuid NOT NULL,
    action text NOT NULL, actor_user_id uuid, actor_name text, occurred_at timestamptz NOT NULL,
    new_assignees jsonb NOT NULL, previous_assignees jsonb NOT NULL
  );
  CREATE TABLE public.task_progress_updates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, assignment_id uuid NOT NULL,
    kind public.progress_kind NOT NULL, source public.task_origin NOT NULL, recorded_by_user_id uuid,
    note text, occurred_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL, employee_name text,
    department_id uuid, quantity_done numeric, photo_bytes bytea, photo_mime text,
    photo_drive_file_id text, photo_drive_web_view_link text, photo_size_bytes integer, photo_sha256 text,
    CHECK (((photo_bytes IS NOT NULL) OR (photo_drive_file_id IS NOT NULL)) = (photo_mime IS NOT NULL))
  );
  CREATE TABLE public.task_comments (
    company_id uuid NOT NULL, task_id uuid NOT NULL, author_user_id uuid NOT NULL, content text NOT NULL
  );
  CREATE TABLE public.whatsapp_messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, provider_channel_id text NOT NULL,
    direction public.wa_direction NOT NULL, kind public.wa_kind NOT NULL, state public.wa_state NOT NULL,
    inbound_event_key text, outbound_intent_key text, provider_message_id text, peer_number text NOT NULL,
    employee_id uuid, owner_user_id uuid, provider_occurred_at timestamptz, related_message_id uuid,
    content jsonb NOT NULL DEFAULT '{}'::jsonb, last_error_code text, lease_token uuid, lease_until timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(), attempt_count integer NOT NULL DEFAULT 0,
    CHECK ((direction = 'INBOUND') = (inbound_event_key IS NOT NULL)),
    CHECK ((direction = 'OUTBOUND') = (outbound_intent_key IS NOT NULL)),
    CHECK ((state = 'SENDING') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
    CHECK (state <> 'SUBMITTED' OR provider_message_id IS NOT NULL)
  );
  CREATE UNIQUE INDEX fixture_wa_inbound ON public.whatsapp_messages (provider_channel_id, inbound_event_key)
    WHERE direction = 'INBOUND';
  CREATE UNIQUE INDEX fixture_wa_outbound ON public.whatsapp_messages (company_id, outbound_intent_key)
    WHERE direction = 'OUTBOUND';
  CREATE UNIQUE INDEX fixture_wa_provider_message ON public.whatsapp_messages (provider_channel_id, provider_message_id)
    WHERE direction = 'OUTBOUND' AND provider_message_id IS NOT NULL;
`;

function pdfPhotoLinks(pdf) {
  const content = pdf.toString('latin1');
  const targets = Array.from(
    content.matchAll(/\/URI \(([^)\r\n]+)\)/g),
    ([, url]) => url,
  );
  assert.equal(
    (content.match(/\/Subtype \/Link\b/g) ?? []).length,
    targets.length,
  );
  return targets.sort();
}

async function verifyHierarchyTaskReport({
  call,
  company,
  otherCompany,
  floor,
  stock,
  storeLeads,
  adminSession,
  login,
  loginPassword,
  upgraded,
  hierarchy,
}) {
  const PDFDocument = require('pdfkit');
  const {
    readDailyTaskReportData,
    resolveDailyTaskReportScope,
  } = require('../src/modules/report/daily-task-report-data.ts');
  const {
    localDate,
    yesterday,
    foreignAdmin,
    combined,
    forwarded,
    direct,
    retained,
    overnightTask,
    aliceItem,
    bobItem,
    directItem,
    directCoworkerItem,
    firstRejection,
    adminRemark,
    forwardedRemark,
    directRemark,
    optionalMessage,
    photo,
  } = hierarchy;
  const ownerCall = (
    method,
    route,
    actor = adminSession,
    companyId = company.id,
  ) => call(method, route, actor, companyId);

  async function createWorker(name, email, departmentId = floor.id) {
    const { body } = await ownerCall('post', '/employees')
      .send({
        name,
        roles: ['EMPLOYEE'],
        loginEnabled: true,
        loginEmail: email,
        password: loginPassword,
        organizationDepartmentIds: [departmentId],
      })
      .expect(201);
    return { id: body.id, session: await login(email) };
  }

  async function createTask(title, departmentId, employeeId) {
    const { body } = await ownerCall('post', '/tasks')
      .send({
        title,
        departmentId,
        assignedEmployeeIds: [employeeId],
      })
      .expect(201);
    return body;
  }

  async function note(task, actor, message, action = 'PROGRESS') {
    await ownerCall('post', `/tasks/${task.id}/progress`, actor)
      .send({
        action,
        note: message,
        requestKey: randomUUID(),
      })
      .expect(201);
  }

  const worker = await createWorker(
    'PDF Employee Only',
    'pdf-only-worker@tms.invalid',
  );
  const employeeOnly = await createTask(
    'PDF Employee-only completion',
    floor.id,
    worker.id,
  );
  const employeeOnlyNote = 'Employee-only report completion';
  await note(employeeOnly, worker.session, employeeOnlyNote, 'COMPLETED');
  await ownerCall('post', '/tasks/daily-update/submit', worker.session)
    .send({ localDate })
    .expect(200);

  const pendingWorker = await createWorker(
    'PDF Pending Employee',
    'pdf-pending-worker@tms.invalid',
  );
  const unsubmitted = await createTask(
    'PDF Employee update before submission',
    floor.id,
    pendingWorker.id,
  );
  const unsubmittedNote = 'Employee Working before daily submission';
  await note(unsubmitted, pendingWorker.session, unsubmittedNote);
  const { body: pendingDay } = await ownerCall(
    'get',
    '/tasks/daily-update',
    pendingWorker.session,
  ).expect(200);
  assert.equal(pendingDay.receipt, null);
  const pendingEvidence = pendingDay.latestUpdates.find(
    ({ taskId }) => taskId === unsubmitted.id,
  );
  assert.ok(pendingEvidence);
  assert.equal(pendingEvidence.status, 'PROGRESS');
  const markersByLine = new Map([
    [0, 'LongStripStartMark'],
    [23, 'LongStripMiddleMark'],
    [46, 'LongStripEndMark'],
  ]);
  const continuationMarkers = [...markersByLine.values()];
  const longNote = Array.from({ length: 47 }, (_, index) => {
    const step = String(index + 1).padStart(2, '0');
    const marker = markersByLine.get(index);
    return marker
      ? `${marker} Review step ${step}.`
      : `Review step ${step} retains original detail.`;
  }).join('\n');
  assert.ok(longNote.length <= 2000);
  await note(unsubmitted, pendingWorker.session, longNote);

  const legacy = await createTask(
    'PDF legacy progress',
    floor.id,
    storeLeads[0].leader.id,
  );
  const legacyNote = 'Legacy report progress note';
  await note(legacy, storeLeads[0].session, legacyNote);
  const otherShop = await createTask(
    'PDF different shop progress',
    stock.id,
    storeLeads[1].leader.id,
  );
  const otherShopNote = 'PDC-only report progress note';
  await note(otherShop, storeLeads[1].session, otherShopNote);
  const retainedReportNote = 'PDC supervisor daily report note';
  await ownerCall('post', '/tasks/hierarchy/updates', storeLeads[1].session)
    .send({ taskId: otherShop.id, message: retainedReportNote, requestKey: randomUUID() }).expect(200);
  const photoWorker = await createWorker(
    'PDC PDF Evidence',
    'pdf-pdc-evidence@tms.invalid',
    stock.id,
  );
  const fallbackTask = await createTask(
    'PDC PDF photo fallback',
    stock.id,
    photoWorker.id,
  );
  const fallbackNote = 'PDC original with Drive photo';
  await ownerCall(
    'post',
    `/tasks/${fallbackTask.id}/progress`,
    photoWorker.session,
  )
    .field('action', 'PROGRESS')
    .field('note', fallbackNote)
    .field('requestKey', randomUUID())
    .attach('photo', photo, {
      filename: 'report-fallback.png',
      contentType: 'image/png',
    })
    .expect(201);
  await ownerCall('post', '/tasks/daily-update/submit', photoWorker.session)
    .send({ localDate })
    .expect(200);

  const read = async (code, date = localDate) => {
    const scope = await resolveDailyTaskReportScope(upgraded, code, [
      company.id,
      otherCompany.id,
    ]);
    assert.ok(scope);
    return readDailyTaskReportData(upgraded, scope, date);
  };
  const byTask = (report, task) => {
    const row = report.tasks.find(({ id }) => id === task.id);
    assert.ok(row, `Expected ${task.title} in ${report.code} report`);
    return row;
  };
  function update(row, role, kind, message, reviewItemId) {
    const matches = (row.hierarchyUpdates ?? []).filter(
      (entry) =>
        entry.role === role &&
        entry.kind === kind &&
        entry.note === message &&
        (reviewItemId === undefined || entry.reviewItemId === reviewItemId),
    );
    assert.equal(
      matches.length,
      1,
      `${row.title} should contain one ${role} ${kind} for ${message}`,
    );
    return matches[0];
  }

  const draftRow = byTask(await read('PSA'), unsubmitted);
  assert.deepEqual(draftRow.updates, []);
  assert.ok(!draftRow.hierarchyUpdates?.length);
  for (const [code, task, lead] of [['PSA', legacy, storeLeads[0]], ['PDC', otherShop, storeLeads[1]]]) {
    const supervisorDraft = byTask(await read(code), task);
    assert.deepEqual(supervisorDraft.updates, []);
    assert.ok(!supervisorDraft.hierarchyUpdates?.length);
    await ownerCall('post', '/tasks/hierarchy/report', lead.session)
      .send({ localDate, requestKey: randomUUID() }).expect(200);
  }
  await ownerCall('post', '/tasks/daily-update/submit', pendingWorker.session)
    .send({ localDate }).expect(200);
  const current = await read('PSA');
  const combinedRow = byTask(current, combined);
  const alice = update(
    combinedRow,
    'EMPLOYEE',
    'COMPLETED',
    aliceItem.note,
    aliceItem.id,
  );
  const bob = update(
    combinedRow,
    'EMPLOYEE',
    'COMPLETED',
    bobItem.note,
    bobItem.id,
  );
  assert.equal(alice.employeeName, aliceItem.employeeName);
  assert.equal(bob.employeeName, bobItem.employeeName);
  assert.equal(alice.photoUpdateId, aliceItem.progressUpdateId);
  assert.equal(bob.photoUpdateId, bobItem.progressUpdateId);
  assert.notEqual(alice.assignmentId, bob.assignmentId);
  const supervisorNote = update(
    combinedRow,
    'SUPERVISOR',
    'SUPERVISOR_UPDATE',
    optionalMessage,
    bobItem.id,
  );
  const supervisorReject = update(
    combinedRow,
    'SUPERVISOR',
    'SUPERVISOR_REJECTED',
    firstRejection,
    aliceItem.id,
  );
  const adminReject = update(
    combinedRow,
    'ADMIN',
    'ADMIN_REJECTED',
    adminRemark,
    bobItem.id,
  );
  assert.equal(supervisorNote.employeeName, bob.employeeName);
  assert.equal(supervisorReject.employeeName, alice.employeeName);
  assert.equal(adminReject.employeeName, bob.employeeName);
  assert.equal(supervisorReject.stage, 'EMPLOYEE_REWORK');
  assert.equal(adminReject.stage, 'SUPERVISOR_REWORK');
  assert.ok(
    !combinedRow.updates.some(
      ({ note }) => note === alice.note || note === bob.note,
    ),
  );

  const forwardedRow = byTask(current, forwarded);
  const forwardedEvidence = update(
    forwardedRow,
    'EMPLOYEE',
    'COMPLETED',
    'Forwarded employee original',
  );
  assert.deepEqual(forwardedRow.assignmentChains, [
    ['Hierarchy supervisor', forwardedEvidence.employeeName],
  ]);
  update(
    forwardedRow,
    'ADMIN',
    'ADMIN_REJECTED',
    forwardedRemark,
    forwardedEvidence.reviewItemId,
  );
  update(
    byTask(current, retained),
    'SUPERVISOR',
    'SUPERVISOR_UPDATE',
    'Supervisor retained task evidence',
    null,
  );

  const directRow = byTask(current, direct);
  update(directRow, 'EMPLOYEE', 'COMPLETED', directItem.note, directItem.id);
  update(
    directRow,
    'EMPLOYEE',
    'PROGRESS',
    directCoworkerItem.note,
    directCoworkerItem.id,
  );
  const directReject = update(
    directRow,
    'ADMIN',
    'ADMIN_REJECTED',
    directRemark,
    directItem.id,
  );
  assert.equal(directReject.stage, 'EMPLOYEE_REWORK');
  assert.ok(
    directRow.hierarchyUpdates.every(({ role }) => role !== 'SUPERVISOR'),
  );

  const employeeOnlyRow = byTask(current, employeeOnly);
  assert.equal(employeeOnlyRow.status, 'COMPLETED');
  assert.equal(employeeOnlyRow.hierarchyUpdates.length, 1);
  assert.equal(
    update(employeeOnlyRow, 'EMPLOYEE', 'COMPLETED', employeeOnlyNote).stage,
    'ADMIN_REVIEW',
  );
  const unsubmittedRow = byTask(current, unsubmitted);
  const pendingUpdate = update(
    unsubmittedRow,
    'EMPLOYEE',
    'PROGRESS',
    unsubmittedNote,
    null,
  );
  assert.equal(pendingUpdate.id, pendingEvidence.updateId);
  assert.equal(pendingUpdate.stage, null);
  assert.equal(
    Date.parse(pendingUpdate.occurredAt),
    Date.parse(pendingEvidence.recordedAt),
  );
  assert.notEqual(
    update(unsubmittedRow, 'EMPLOYEE', 'PROGRESS', longNote).id,
    pendingUpdate.id,
  );
  assert.ok(
    !unsubmittedRow.updates.some(({ note }) => note === unsubmittedNote),
  );
  assert.match(byTask(current, legacy).updateText, new RegExp(legacyNote));
  assert.ok(!current.tasks.some(({ id }) => id === otherShop.id));
  const otherShopReport = await read('PDC');
  update(byTask(otherShopReport, otherShop), 'SUPERVISOR', 'SUPERVISOR_UPDATE', retainedReportNote);
  assert.ok(!otherShopReport.tasks.some(({ id }) => id === combined.id));
  assert.match(
    byTask(otherShopReport, otherShop).updateText,
    new RegExp(otherShopNote),
  );
  const fallbackEvidence = update(
    byTask(otherShopReport, fallbackTask),
    'EMPLOYEE',
    'PROGRESS',
    fallbackNote,
  );
  assert.ok(fallbackEvidence.photoUpdateId);
  assert.match(
    fallbackEvidence.photoWebViewLink,
    /^https:\/\/drive\.google\.com\//,
  );
  assert.ok(!(await read('AN')).tasks.some(({ id }) => id === combined.id));

  const prior = byTask(await read('PSA', yesterday), overnightTask);
  const older = update(prior, 'EMPLOYEE', 'PROGRESS', 'Yesterday’s original');
  assert.equal(older.stage, 'SUPERVISOR_REVIEW');
  assert.ok(
    prior.hierarchyUpdates.every(({ kind }) => kind !== 'SUPERVISOR_REJECTED'),
  );
  assert.ok(
    prior.hierarchyUpdates.every(
      ({ note }) => note !== 'Coworker Done on the next Kolkata day',
    ),
  );
  const overnight = byTask(current, overnightTask);
  const fresh = update(
    overnight,
    'EMPLOYEE',
    'PROGRESS',
    'Fresh evidence after rejection',
  );
  assert.notEqual(fresh.reviewItemId, older.reviewItemId);
  update(
    overnight,
    'SUPERVISOR',
    'SUPERVISOR_REJECTED',
    'Current day needs a fresh progress note',
    older.reviewItemId,
  );
  const nextCoworker = update(
    overnight,
    'EMPLOYEE',
    'COMPLETED',
    'Coworker Done on the next Kolkata day',
  );
  assert.notEqual(fresh.assignmentId, nextCoworker.assignmentId);
  assert.equal(nextCoworker.stage, 'ADMIN_REVIEW');
  assert.deepEqual(
    overnight.hierarchyUpdates.filter(
      ({ reviewItemId }) => reviewItemId === nextCoworker.reviewItemId,
    ),
    [nextCoworker],
  );

  const pdfRequest = (code = 'PSA', actor = adminSession) =>
    ownerCall('get', `/reports/daily-task-report/${code}`, actor).query({
      date: localDate,
    });
  await pdfRequest('PSA', { bearer: '' }).expect(401);
  await pdfRequest('PSA', worker.session).expect(403);
  await pdfRequest('PSA', foreignAdmin).expect(403);

  const previousPhotoOrigin = process.env.REPORT_PHOTO_ORIGIN;
  process.env.REPORT_PHOTO_ORIGIN = photoOrigin;
  const markerPages = new Map();
  const originalText = PDFDocument.prototype.text;
  const drawText = mock.method(
    PDFDocument.prototype,
    'text',
    function (value, ...args) {
      for (const marker of continuationMarkers) {
        if (typeof value === 'string' && value.includes(marker))
          markerPages.set(marker, this.page);
      }
      return originalText.call(this, value, ...args);
    },
  );
  let pdf;
  try {
    pdf = await pdfRequest()
      .expect(200)
      .expect('Content-Type', /application\/pdf/)
      .expect('Cache-Control', 'private, no-store')
      .expect(
        'Content-Disposition',
        new RegExp(`PSA.*${localDate}.*\\.pdf`, 'i'),
      );
    const printed = drawText.mock.calls
      .map(({ arguments: [value] }) => value)
      .join(' ')
      .replace(/\s+/g, ' ');
    for (const text of [
      'IN PROGRESS',
      'COMPLETED TODAY',
      'Assigned to / Forwarded to',
      'Comments / Updates',
      aliceItem.note,
      bobItem.note,
      optionalMessage,
      adminRemark,
      directRemark,
      employeeOnlyNote,
      unsubmittedNote,
      legacyNote,
    ])
      assert.ok(printed.includes(text), `Expected PDF to print ${text}`);
    assert.ok(!printed.includes(otherShopNote));
    for (const marker of continuationMarkers)
      assert.equal(printed.split(marker).length - 1, 1, marker);
    assert.notEqual(
      markerPages.get(continuationMarkers[0]),
      markerPages.get(continuationMarkers[2]),
    );
    const hasLegacyBytes = otherShopReport.tasks.some(({ updates }) =>
      updates.some(
        ({ photoUpdateId, photoWebViewLink }) =>
          photoUpdateId && !photoWebViewLink,
      ),
    );
    if (!hasLegacyBytes) {
      delete process.env.REPORT_PHOTO_ORIGIN;
      const fallbackPdf = await pdfRequest('PDC')
        .expect(200)
        .expect('Content-Type', /application\/pdf/);
      assert.ok(
        pdfPhotoLinks(fallbackPdf.body).includes(
          fallbackEvidence.photoWebViewLink,
        ),
      );
    }
  } finally {
    drawText.mock.restore();
    if (previousPhotoOrigin === undefined)
      delete process.env.REPORT_PHOTO_ORIGIN;
    else process.env.REPORT_PHOTO_ORIGIN = previousPhotoOrigin;
  }

  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  const links = pdfPhotoLinks(pdf.body);
  for (const [task, item] of [
    [combined, aliceItem],
    [combined, bobItem],
    [direct, directItem],
  ]) {
    const route = `/reports/photos/${company.id}/${task.id}/${item.progressUpdateId}`;
    assert.equal(
      links.filter((href) => href === `${photoOrigin}/api${route}`).length,
      1,
    );
    await ownerCall('get', route, foreignAdmin).expect(403);
    const photoResponse = await ownerCall('get', route)
      .expect(200)
      .expect('Content-Type', 'image/png');
    assert.deepEqual(photoResponse.body, photo);
  }

  if (process.env.TMS_DISPOSABLE_REPORT_PDF) {
    const approvedDirectory = await realpath(
      path.resolve(__dirname, '..', '..', '.local'),
    );
    const output = path.resolve(process.env.TMS_DISPOSABLE_REPORT_PDF);
    assert.equal(await realpath(path.dirname(output)), approvedDirectory);
    assert.equal(path.extname(output).toLowerCase(), '.pdf');
    await writeFile(output, pdf.body, { flag: 'wx' });
  }
  console.log(
    'PASS: Daily PDF hierarchy strips, independent review evidence, authorization, and original photo links.',
  );
}

async function verifyWhatsAppReports(
  db,
  core,
  { admin, estateAdmin, saree, estate, psa, pdc, psaPhotoLinks, pdcPhotoLinks },
) {
  const { ReportService } = require('../src/modules/report/report.service.ts');
  const {
    WhatsAppDashboardAccessService,
  } = require('../src/modules/whatsapp/whatsapp-dashboard-access.service.ts');
  const {
    WhatsAppReportService,
  } = require('../src/modules/whatsapp/whatsapp-report.service.ts');
  const {
    beginReportDocumentSend,
    claimReportDelivery,
    recordReportMedia,
  } = require('../src/modules/whatsapp/whatsapp-report-ledger.ts');
  const channel = '123456';
  const number = '+919000000001';
  const estateNumber = '+919000000002';
  const uploads = [];
  const documents = [];
  const replies = [];
  let failUpload = false;
  let uncertainSend = false;
  let revokeDuringUpload = false;
  const meta = {
    async uploadPdf(pdf, filename) {
      uploads.push({ pdf, filename });
      if (revokeDuringUpload) {
        await db.query(
          'UPDATE public.company_memberships SET is_active = false WHERE company_id = $1 AND user_id = $2',
          [saree.id, admin.id],
        );
      }
      return failUpload
        ? { state: 'FAILED', code: 'META_UPLOAD_FAILURE' }
        : { state: 'UPLOADED', mediaId: String(1000000 + uploads.length) };
    },
    async sendDocument(to, mediaId, filename, caption) {
      documents.push({ to, mediaId, filename, caption });
      return uncertainSend
        ? { state: 'UNCERTAIN', code: 'META_TRANSPORT_ERROR' }
        : {
            state: 'SUBMITTED',
            messageId: 'wamid.fixture-doc-' + documents.length,
          };
    },
  };
  const outboundReplies = {
    async deliverText(event, message) {
      replies.push({ number: event.number, message });
      return { state: 'SUBMITTED', submittedParts: 1, totalParts: 1 };
    },
  };
  const newReceiver = () =>
    new WhatsAppReportService(
      core,
      new WhatsAppDashboardAccessService(core),
      new ReportService(core),
      meta,
      outboundReplies,
    );
  const first = newReceiver();
  const second = newReceiver();
  const event = (messageId, code, sender = number) => ({
    channel,
    messageId: 'wamid.' + messageId,
    number: sender,
    timestamp: Date.parse(start),
    body: `${code} REPORT`,
  });
  const ledger = async ({ messageId }) =>
    (
      await db.query(
        `SELECT outbound.company_id, outbound.owner_user_id, outbound.state, outbound.attempt_count,
        outbound.content, outbound.provider_message_id, outbound.last_error_code,
        inbound.state AS inbound_state, inbound.content AS inbound_content
     FROM public.whatsapp_messages inbound
     JOIN public.whatsapp_messages outbound ON outbound.company_id = inbound.company_id
       AND outbound.related_message_id = inbound.id AND outbound.direction = 'OUTBOUND'
     WHERE inbound.provider_channel_id = $1 AND inbound.inbound_event_key = $2 AND inbound.direction = 'INBOUND'`,
        [channel, messageId],
      )
    )[0];

  await db.query('UPDATE public.users SET whatsapp_number = $2 WHERE id = $1', [
    admin.id,
    number,
  ]);
  await db.query('UPDATE public.users SET whatsapp_number = $2 WHERE id = $1', [
    estateAdmin.id,
    estateNumber,
  ]);
  process.env.WHATSAPP_PHONE_NUMBER_ID = channel;
  mock.timers.enable({ apis: ['Date'], now: Date.parse(start) });
  try {
    const psaEvent = event('psa-report', 'PSA');
    await Promise.all([
      first.receive(psaEvent, 'PSA'),
      second.receive(psaEvent, 'PSA'),
    ]);
    await first.receive(psaEvent, 'PSA');
    assert.equal(uploads.length, 1);
    assert.equal(documents.length, 1);
    assert.ok(uploads[0].pdf.subarray(0, 5).equals(Buffer.from('%PDF-')));
    assert.deepEqual(pdfPhotoLinks(uploads[0].pdf), psaPhotoLinks);
    assert.match(uploads[0].filename, /PSA.*2025-01-10.*\.pdf/i);
    assert.deepEqual(documents[0], {
      to: number,
      mediaId: '1000001',
      filename: uploads[0].filename,
      caption: `PSA Daily Report generated for ${day}.`,
    });
    const psaDelivery = await ledger(psaEvent);
    assert.equal(psaDelivery.company_id, saree.id);
    assert.equal(psaDelivery.owner_user_id, admin.id);
    assert.equal(psaDelivery.content.shopId, psa.id);
    assert.equal(psaDelivery.content.reportDate, day);
    assert.equal(psaDelivery.inbound_content.reportDate, day);
    assert.equal(psaDelivery.inbound_state, 'PROCESSED');
    assert.equal(psaDelivery.state, 'SUBMITTED');
    assert.equal(psaDelivery.attempt_count, 1);
    assert.equal(psaDelivery.provider_message_id, 'wamid.fixture-doc-1');

    for (const [code, company, shop] of [
      ['PDC', saree.id, pdc.id],
      ['AN', estate.id, null],
    ]) {
      const command = event(`${code}-report`, code);
      await first.receive(command, code);
      const row = await ledger(command);
      assert.equal(row.state, 'SUBMITTED');
      assert.equal(row.company_id, company);
      assert.equal(row.content.shopId, shop);
      assert.equal(
        documents.at(-1).caption,
        `${code} Daily Report generated for ${day}.`,
      );
      assert.deepEqual(
        pdfPhotoLinks(uploads.at(-1).pdf),
        code === 'PDC' ? pdcPhotoLinks : [],
      );
    }
    assert.deepEqual(
      replies,
      [],
      'Successful reports send only the document with its caption.',
    );

    const outsideCompany = event('membership-denied', 'PSA', estateNumber);
    await first.receive(outsideCompany, 'PSA');
    assert.equal(await ledger(outsideCompany), undefined);
    assert.equal(replies.at(-1).number, estateNumber);
    assert.equal(uploads.length, 3);

    failUpload = true;
    const uploadFailure = event('upload-failure', 'PSA');
    await first.receive(uploadFailure, 'PSA');
    const failedRow = await ledger(uploadFailure);
    assert.equal(failedRow.state, 'FAILED');
    assert.equal(failedRow.last_error_code, 'REPORT_MEDIA_UPLOAD_FAILED');
    assert.equal(documents.length, 3);

    failUpload = false;
    uncertainSend = true;
    const unknown = event('uncertain-document', 'PDC');
    await first.receive(unknown, 'PDC');
    await second.receive(unknown, 'PDC');
    const uncertainRow = await ledger(unknown);
    assert.equal(uncertainRow.state, 'UNCERTAIN');
    assert.equal(uncertainRow.provider_message_id, null);
    assert.equal(uncertainRow.attempt_count, 1);
    assert.equal(uploads.length, 5);
    assert.equal(documents.length, 4);

    uncertainSend = false;
    const scope = {
      companyId: saree.id,
      ownerUserId: admin.id,
      authVersion: 1,
      code: 'PSA',
      shopId: psa.id,
    };
    const beforeMidnight = Date.parse(end) - 1000;
    const abandoned = (id) => ({
      ...event(id, 'PSA'),
      timestamp: beforeMidnight,
    });
    const reserve = (request) =>
      db.transaction((manager) =>
        claimReportDelivery(manager, request, scope, day),
      );
    const expire = ({ id }) =>
      db.query(
        "UPDATE public.whatsapp_messages SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
        [id],
      );
    const preSendEvent = abandoned('interrupted-before-send');
    const preSendClaim = await reserve(preSendEvent);
    assert.ok(preSendClaim);
    await expire(preSendClaim);

    const sentEvent = abandoned('interrupted-after-send-start');
    const sentClaim = await reserve(sentEvent);
    assert.ok(sentClaim);
    assert.ok(await recordReportMedia(db, sentClaim, '9999999'));
    assert.ok(await beginReportDocumentSend(db, sentClaim));
    await expire(sentClaim);

    mock.timers.setTime(Date.parse(end) + 1000);
    await first.receive(preSendEvent, 'PSA');
    const reclaimed = await ledger(preSendEvent);
    assert.equal(reclaimed.state, 'SUBMITTED');
    assert.equal(reclaimed.content.reportDate, day);
    assert.equal(reclaimed.attempt_count, 2);
    assert.match(uploads.at(-1).filename, /2025-01-10/);
    assert.equal(
      documents.at(-1).caption,
      `PSA Daily Report generated for ${day}.`,
    );
    await first.receive(sentEvent, 'PSA');
    assert.equal((await ledger(sentEvent)).state, 'UNCERTAIN');
    assert.equal(uploads.length, 6);
    assert.equal(documents.length, 5);

    revokeDuringUpload = true;
    const revokedEvent = abandoned('membership-revoked-before-send');
    await first.receive(revokedEvent, 'PSA');
    const revoked = await ledger(revokedEvent);
    assert.equal(revoked.state, 'FAILED');
    assert.equal(revoked.last_error_code, 'REPORT_SCOPE_UNAVAILABLE');
    assert.equal(uploads.length, 7);
    assert.equal(documents.length, 5);
  } finally {
    mock.timers.reset();
  }
}

async function runSuite(db) {
  const { Test } = require('@nestjs/testing');
  const request = require('supertest');
  const {
    hashPassword,
    issueSessionToken,
  } = require('../src/modules/auth/credentials.ts');
  const { CoreService } = require('../src/modules/core/core.service.ts');
  const { ReportModule } = require('../src/modules/report/report.module.ts');
  const {
    resolveDailyTaskReportScope,
    readDailyTaskReportData,
  } = require('../src/modules/report/daily-task-report-data.ts');
  await db.query(fixtureSchema);
  const queryOne = async (sql, values) => (await db.query(sql, values))[0];
  const company = (name, prefix, hasShops) =>
    queryOne(
      'INSERT INTO public.companies (name, whatsapp_prefix, allows_subcategories) VALUES ($1, $2, $3) RETURNING id',
      [name, prefix, hasShops],
    );
  const shop = (companyId, code) =>
    queryOne(
      'INSERT INTO public.subcategories (company_id, code) VALUES ($1, $2) RETURNING id',
      [companyId, code],
    );
  const saree = await company('Paras Saree Art', 'PARAS SAREE ART', true);
  const estate = await company('Paras Real Estate', 'AN', false);
  const psa = await shop(saree.id, 'PSA');
  const pdc = await shop(saree.id, 'PDC');
  const fixturePassword = randomBytes(18).toString('hex');
  const passwordHash = await hashPassword(fixturePassword);
  const user = (email, name, role) =>
    queryOne(
      'INSERT INTO public.users (email, display_name, role, password_hash) VALUES ($1, $2, $3, $4) RETURNING id, email',
      [`${email}@report.test`, name, role, passwordHash],
    );
  const member = (companyId, userId, role, employeeId = null) =>
    db.query(
      'INSERT INTO public.company_memberships (company_id, user_id, role, employee_id) VALUES ($1, $2, $3, $4)',
      [companyId, userId, role, employeeId],
    );
  const admin = await user('owner', 'Original owner', 'ADMIN');
  const estateAdmin = await user('estate-owner', 'Estate owner', 'ADMIN');
  await member(saree.id, admin.id, 'ADMIN');
  await member(estate.id, admin.id, 'ADMIN');
  await member(estate.id, estateAdmin.id, 'ADMIN');
  const worker = async (email, name, role) => {
    const employee = await queryOne(
      'INSERT INTO public.employees (company_id, name) VALUES ($1, $2) RETURNING id',
      [saree.id, name],
    );
    const account = await user(email, name, role);
    await member(saree.id, account.id, role, employee.id);
    return { employeeId: employee.id, userId: account.id, name };
  };
  const amit = await worker('amit', 'Amit', 'SUPERVISOR');
  const rahul = await worker('rahul', 'Rahul', 'EMPLOYEE');
  const otherRahul = await worker('other-rahul', 'Rahul', 'EMPLOYEE');
  const members = [saree.id, estate.id];
  const read = async (code, date = day, companyIds = members) => {
    const scope = await resolveDailyTaskReportScope(db, code, companyIds);
    assert.ok(scope, `Expected ${code} scope`);
    return readDailyTaskReportData(db, scope, date);
  };
  assert.deepEqual((await read('PDC')).tasks, []);
  assert.equal(
    await resolveDailyTaskReportScope(db, 'PSA', [estate.id]),
    undefined,
  );
  assert.equal(
    await resolveDailyTaskReportScope(db, 'AN', [saree.id]),
    undefined,
  );

  let nextReference = 0;
  const task = (companyId, shopId, title, completed = null) =>
    queryOne(
      `INSERT INTO public.tasks (company_id, shop_id, title, description, status, created_at, started_at,
       completed_at, reference_id, original_assigner_user_id, created_by_user_id)
     VALUES ($1, $2, $3, 'Description kept for the report',
       CASE WHEN $4::timestamptz IS NULL THEN 'IN_PROGRESS'::public.work_status ELSE 'COMPLETED'::public.work_status END,
       $5, $5, $4, $6, $7, $7) RETURNING id`,
      [
        companyId,
        shopId,
        title,
        completed,
        oldest,
        'TSK-' + String(++nextReference).padStart(6, '0'),
        admin.id,
      ],
    );
  const work = await task(saree.id, psa.id, 'Old open PSA task');
  const noUpdate = await task(saree.id, psa.id, 'No written updates');
  const driveWork = await task(saree.id, psa.id, 'Working photo evidence');
  const atStart = await task(
    saree.id,
    psa.id,
    'Completed at first midnight',
    start,
  );
  const lastToday = await task(
    saree.id,
    psa.id,
    'Completed just before next midnight',
    last,
  );
  const yesterday = await task(
    saree.id,
    psa.id,
    'Completed one microsecond before today',
    beforeDay,
  );
  const tomorrow = await task(
    saree.id,
    psa.id,
    'Completed on next midnight',
    end,
  );
  const pdcOnly = await task(saree.id, pdc.id, 'PDC task only', mid);
  const anOnly = await task(estate.id, null, 'AN task only');
  await task(saree.id, null, 'Unclassified Saree Art task');

  const assign = (taskId, employee, assignedBy, assignedAt, removedAt = null) =>
    queryOne(
      `INSERT INTO public.task_assignments (
       company_id, task_id, employee_id, assigned_by_user_id, assigned_at, unassigned_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        saree.id,
        taskId,
        employee.employeeId,
        assignedBy,
        assignedAt,
        removedAt,
      ],
    );
  const source = await assign(work.id, amit, admin.id, oldest, mid);
  const recipient = await assign(work.id, rahul, amit.userId, mid);
  const coassignee = await assign(work.id, otherRahul, admin.id, oldest);
  const noText = await assign(noUpdate.id, rahul, admin.id, oldest);
  const completedAtStart = await assign(atStart.id, rahul, admin.id, oldest);
  const driveWorker = await assign(driveWork.id, rahul, admin.id, oldest);
  const invalidDriveWorker = await assign(
    driveWork.id,
    otherRahul,
    admin.id,
    oldest,
  );
  const doneWithDrive = await assign(lastToday.id, rahul, admin.id, oldest);
  const pdcDriveWorker = await assign(pdcOnly.id, rahul, admin.id, oldest);
  await assign(noUpdate.id, amit, admin.id, oldest);
  const person = ({ employeeId: id, name }) => ({ id, name });
  const history = (action, actorId, actorName, at, previous, next) =>
    db.query(
      `INSERT INTO public.task_assignment_history (
       company_id, task_id, action, actor_user_id, actor_name, occurred_at, previous_assignees, new_assignees)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
      [
        saree.id,
        work.id,
        action,
        actorId,
        actorName,
        at,
        JSON.stringify(previous),
        JSON.stringify(next),
      ],
    );
  await history(
    'INITIAL',
    admin.id,
    'Original owner',
    oldest,
    [],
    [person(amit), person(otherRahul)],
  );
  await history(
    'CHANGED',
    amit.userId,
    'Amit',
    mid,
    [person(amit), person(otherRahul)],
    [
      person(otherRahul),
      {
        ...person(rahul),
        forwarding: {
          assignmentId: recipient.id,
          sourceAssignmentId: source.id,
        },
      },
    ],
  );

  const update = (assignment, by, at, note, options = {}) =>
    queryOne(
      `INSERT INTO public.task_progress_updates (
       company_id, assignment_id, recorded_by_user_id, kind, source, occurred_at, recorded_at, employee_name,
       note, quantity_done, photo_bytes, photo_mime, photo_drive_file_id, photo_drive_web_view_link,
       photo_size_bytes, photo_sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [
        saree.id,
        assignment.id,
        options.source === 'WHATSAPP' ? null : by.userId,
        options.kind ?? 'PROGRESS',
        options.source ?? 'WEB',
        at,
        by.name,
        note,
        options.quantity ?? null,
        options.photo ? picture : null,
        options.photo || options.driveId ? 'image/png' : null,
        options.driveId ?? null,
        options.driveId
          ? (options.viewLink ?? driveLink(options.driveId))
          : null,
        options.driveId ? picture.length : null,
        options.driveId ? 'f'.repeat(64) : null,
      ],
    );
  await update(source, amit, beforeDay, 'Yesterday update');
  await update(source, amit, start, 'Amit at the start of the day');
  await update(source, amit, morning, 'Amit latest while assigned');
  await update(recipient, rahul, late, 'Working with a newline\nSecond line');
  const photo = await update(recipient, rahul, last, null, {
    kind: 'COMPLETED',
    photo: true,
  });
  await update(
    coassignee,
    otherRahul,
    start,
    'Different employee with the same name',
  );
  await update(coassignee, otherRahul, mid, 'Incomplete text', {
    kind: 'INCOMPLETE',
    photo: true,
  });
  await update(coassignee, otherRahul, late, 'WhatsApp text', {
    source: 'WHATSAPP',
  });
  await update(coassignee, otherRahul, end, 'Tomorrow update');
  await update(noText, rahul, mid, null, { quantity: 2 });
  await update(noText, rahul, late, null, { kind: 'COMPLETED' });
  const photoWithText = await update(
    completedAtStart,
    rahul,
    start,
    'Done at midnight',
    {
      kind: 'COMPLETED',
      photo: true,
    },
  );
  await update(driveWorker, rahul, beforeDay, 'Photo from yesterday', {
    driveId: 'before-day',
  });
  await update(driveWorker, rahul, morning, 'First Working photo', {
    driveId: 'older-working',
  });
  const selectedDrivePhoto = await update(
    driveWorker,
    rahul,
    mid,
    'Latest Working photo',
    { driveId: 'selected-working' },
  );
  await update(driveWorker, rahul, late, 'Later text without a photo');
  await update(driveWorker, rahul, last, 'Incomplete photo is out of scope', {
    kind: 'INCOMPLETE',
    driveId: 'incomplete',
  });
  await update(driveWorker, rahul, end, 'Photo from tomorrow', {
    driveId: 'next-day',
  });
  await update(
    invalidDriveWorker,
    otherRahul,
    mid,
    'Unsafe URL remains unlinked',
    {
      driveId: 'unsafe',
      viewLink: 'https://drive.google.com.invalid/file/d/unsafe/view',
    },
  );
  const selectedDonePhoto = await update(
    doneWithDrive,
    rahul,
    last,
    'Done with a Drive photo',
    {
      kind: 'COMPLETED',
      driveId: 'selected-done',
    },
  );
  await update(pdcDriveWorker, rahul, mid, 'PDC Drive photo', {
    kind: 'COMPLETED',
    driveId: 'pdc-only',
  });
  await db.query(
    "UPDATE public.task_assignments SET status = 'COMPLETED' WHERE id = ANY($1::uuid[])",
    [
      [
        recipient.id,
        noText.id,
        completedAtStart.id,
        doneWithDrive.id,
        pdcDriveWorker.id,
      ],
    ],
  );
  await db.query(
    'INSERT INTO public.task_comments (company_id, task_id, author_user_id, content) VALUES ($1, $2, $3, $4)',
    [
      saree.id,
      noUpdate.id,
      rahul.userId,
      'Text from the separate general comments table',
    ],
  );

  const ids = ({ tasks }) => tasks.map(({ id }) => id).sort();
  const report = await read('PSA');
  assert.equal(report.companyName, 'Paras Saree Art');
  assert.equal(report.reportDate, day);
  assert.deepEqual(
    ids(report),
    [work.id, noUpdate.id, driveWork.id, atStart.id, lastToday.id].sort(),
  );
  assert.deepEqual(ids(await read('PDC')), [pdcOnly.id]);
  assert.deepEqual(ids(await read('AN')), [anOnly.id]);
  assert.ok(ids(await read('PSA', '2025-01-09')).includes(yesterday.id));
  const next = ids(await read('PSA', '2025-01-11'));
  assert.ok(next.includes(tomorrow.id));
  assert.ok(!next.includes(lastToday.id));
  const row = report.tasks.find(({ id }) => id === work.id);
  assert.equal(row.status, 'IN_PROGRESS');
  assert.equal(row.originalAssigner, 'Original owner');
  assert.equal(row.description, 'Description kept for the report');
  assert.ok(
    row.assignmentChains.some((chain) => chain.join(' → ') === 'Amit → Rahul'),
  );
  assert.deepEqual(row.originalAssigneeNames, ['Amit', 'Rahul']);
  const completedRow = report.tasks.find(({ id }) => id === atStart.id);
  assert.equal(completedRow.status, 'COMPLETED');
  assert.deepEqual(completedRow.updates, [
    {
      personName: 'Rahul',
      note: 'Done at midnight',
      photoUpdateId: photoWithText.id,
    },
  ]);
  assert.deepEqual(
    row.updates
      .filter(({ note }) => note !== null)
      .map(({ personName, note }) => [personName, note])
      .sort(),
    [
      ['Amit', 'Amit latest while assigned'],
      ['Rahul', 'Different employee with the same name'],
      ['Rahul', 'Working with a newline\nSecond line'],
    ],
  );
  assert.deepEqual(
    row.updates.filter(({ photoUpdateId }) => photoUpdateId !== null),
    [{ personName: 'Rahul', note: null, photoUpdateId: photo.id }],
  );
  assert.equal(
    report.tasks.find(({ id }) => id === noUpdate.id).updateText,
    'No Update',
  );
  const driveRow = report.tasks.find(({ id }) => id === driveWork.id);
  assert.deepEqual(
    driveRow.updates.filter(
      ({ photoUpdateId }) => photoUpdateId === selectedDrivePhoto.id,
    ),
    [
      {
        personName: 'Rahul',
        note: null,
        photoUpdateId: selectedDrivePhoto.id,
        photoWebViewLink: driveLink('selected-working'),
      },
    ],
  );
  assert.match(driveRow.updateText, /Later text without a photo/);
  assert.doesNotMatch(driveRow.updateText, /Working photo|Incomplete photo/);
  assert.deepEqual(report.tasks.find(({ id }) => id === lastToday.id).updates, [
    {
      personName: 'Rahul',
      note: 'Done with a Drive photo',
      photoUpdateId: selectedDonePhoto.id,
      photoWebViewLink: driveLink('selected-done'),
    },
  ]);

  const core = new CoreService();
  core.db = async () => db;
  const testing = await Test.createTestingModule({ imports: [ReportModule] })
    .overrideProvider(CoreService)
    .useValue(core)
    .compile();
  const app = testing.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  try {
    await app.init();
    const http = request(app.getHttpServer());
    const bearer = (userId) => 'Bearer ' + issueSessionToken(userId, 1);
    const authorize = (req, userId = admin.id) =>
      req.set('Authorization', bearer(userId));
    const pdfPath = '/api/reports/daily-task-report';
    const pdfRequest = (code, date = day) =>
      http.get(`${pdfPath}/${code}`).query({ date });
    await pdfRequest('PSA').expect(401);
    await authorize(pdfRequest('PSA'), estateAdmin.id).expect(403);
    await authorize(pdfRequest('PSA'), amit.userId).expect(403);
    await authorize(pdfRequest('ABC')).expect(400);
    await authorize(pdfRequest('PSA', '2025-02-30')).expect(400);
    const photoPath = `/api/reports/photos/${saree.id}/${work.id}/${photo.id}`;
    const psaPhotoLinks = [
      `${photoOrigin}${photoPath}`,
      `${photoOrigin}/api/reports/photos/${saree.id}/${atStart.id}/${photoWithText.id}`,
      driveLink('selected-working'),
      driveLink('selected-done'),
    ].sort();
    const pdcPhotoLinks = [driveLink('pdc-only')];
    const pdf = await authorize(pdfRequest('PSA'))
      .set('X-Company-Id', estate.id)
      .expect(200)
      .expect('Content-Type', /application\/pdf/)
      .expect('Cache-Control', 'private, no-store')
      .expect('Content-Disposition', /PSA.*2025-01-10.*\.pdf/i);
    assert.ok(Buffer.isBuffer(pdf.body));
    assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
    assert.deepEqual(pdfPhotoLinks(pdf.body), psaPhotoLinks);
    const pdcPdf = await authorize(pdfRequest('PDC')).expect(200);
    assert.deepEqual(pdfPhotoLinks(pdcPdf.body), pdcPhotoLinks);
    const emptyPdf = await authorize(pdfRequest('PDC', '2025-01-11'))
      .expect(200)
      .expect('Content-Type', /application\/pdf/);
    assert.equal(emptyPdf.body.subarray(0, 5).toString(), '%PDF-');

    const signIn = await http
      .get(photoPath)
      .expect(200)
      .expect('Content-Type', /html/)
      .expect('Cache-Control', 'private, no-store');
    assert.match(signIn.text, /<form method="post">/);
    await authorize(http.get(photoPath), estateAdmin.id).expect(403);
    await authorize(http.get(photoPath), rahul.userId).expect(403);
    await authorize(
      http.get(`/api/reports/photos/${saree.id}/${pdcOnly.id}/${photo.id}`),
    ).expect(404);
    await authorize(
      http.get(`/api/reports/photos/${estate.id}/${work.id}/${photo.id}`),
    ).expect(404);
    const served = await authorize(http.get(photoPath))
      .expect(200)
      .expect('Content-Type', 'image/png');
    assert.deepEqual(served.body, picture);
    const signedIn = await http
      .post(photoPath)
      .type('form')
      .send({ email: admin.email, password: fixturePassword })
      .expect(200)
      .expect('Content-Type', 'image/png');
    assert.deepEqual(signedIn.body, picture);
    await http
      .post(photoPath)
      .type('form')
      .send({ email: admin.email, password: 'wrong-password' })
      .expect(401)
      .expect('Content-Type', /html/);
    await verifyWhatsAppReports(db, core, {
      admin,
      estateAdmin,
      saree,
      estate,
      psa,
      pdc,
      psaPhotoLinks,
      pdcPhotoLinks,
    });
  } finally {
    await app.close();
  }
  console.log(
    'PASS: Daily Task Report SQL scope, evidence, PDF endpoint, protected photos and WhatsApp delivery with mocked Meta.',
  );
}

async function main() {
  assert.deepEqual(
    process.argv.slice(2),
    ['--disposable'],
    'Use the disposable local cluster.',
  );
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const bin = await import(
    '@embedded-postgres/' + platform + '-' + process.arch
  );
  const root = await realpath(path.resolve(__dirname, '..'));
  const directory = await mkdtemp(path.join(root, '.daily-task-report-pg-'));
  const cluster = path.join(directory, 'cluster');
  const passwordFile = path.join(directory, 'password');
  const port = randomInt(49152, 65536);
  const username = 'tms_report_fixture';
  const password = randomBytes(24).toString('hex');
  const childEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)),
  );
  const childOptions = { env: childEnv, windowsHide: true, encoding: 'utf8' };
  const db = new DataSource({
    type: 'postgres',
    host: '127.0.0.1',
    port,
    username,
    password,
    database: 'postgres',
    ssl: false,
    synchronize: false,
    migrationsRun: false,
    installExtensions: false,
    connectTimeoutMS: 5000,
  });
  let postgres;
  let log = '';
  try {
    await writeFile(passwordFile, password + '\n', { flag: 'wx' });
    const initialized = spawnSync(
      bin.initdb,
      [
        '--pgdata=' + cluster,
        '--auth=scram-sha-256',
        '--username=' + username,
        '--pwfile=' + passwordFile,
        '--encoding=UTF8',
        '--locale=C',
        '--no-sync',
      ],
      { ...childOptions, timeout: 120000 },
    );
    await unlink(passwordFile);
    if (initialized.error) throw initialized.error;
    assert.equal(initialized.status, 0, initialized.stderr);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`PostgreSQL startup timed out.\n${log}`)),
        15000,
      );
      postgres = spawn(
        bin.postgres,
        [
          '-D',
          cluster,
          '-p',
          String(port),
          '-c',
          'listen_addresses=127.0.0.1',
          '-c',
          'unix_socket_directories=',
        ],
        childOptions,
      );
      postgres.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      postgres.once('close', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Disposable PostgreSQL exited with ${code}.\n${log}`));
      });
      postgres.stderr.on('data', (data) => {
        log = (log + data).slice(-4000);
        if (log.includes('database system is ready to accept connections')) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    await db.initialize();
    // Route all application database access to the fresh fixture connection.
    const sourcePath = require.resolve('../src/database/data-source.ts');
    require.cache[sourcePath] = {
      id: sourcePath,
      filename: sourcePath,
      loaded: true,
      exports: { ensureDataSourceInitialized: async () => db },
    };
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    process.env.REPORT_PHOTO_ORIGIN = photoOrigin;
    await runSuite(db);
  } finally {
    if (db.isInitialized) await db.destroy();
    if (postgres?.pid && postgres.exitCode === null) {
      const stopped = spawnSync(
        bin.pg_ctl,
        ['-D', cluster, '-m', 'fast', 'stop'],
        childOptions,
      );
      assert.equal(stopped.status, 0, stopped.stderr);
    }
    const resolved = await realpath(directory);
    assert.equal(path.dirname(resolved), root);
    assert.ok(path.basename(resolved).startsWith('.daily-task-report-pg-'));
    await rm(resolved, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

async function verifyTemporaryTaskReport({
  call,
  company,
  floor,
  adminSession,
  storeLeads,
  upgraded,
}) {
  const PDFDocument = require('pdfkit');
  const {
    readDailyTaskReportData,
    resolveDailyTaskReportScope,
  } = require('../src/modules/report/daily-task-report-data.ts');
  const [{ localDate, previousDate }] = await upgraded.query(`
    SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS "localDate",
      ((now() AT TIME ZONE 'Asia/Kolkata')::date - 1)::text AS "previousDate"
  `);
  const [supervisor] = storeLeads;
  const [{ supervisorName }] = await upgraded.query(
    'SELECT display_name AS "supervisorName" FROM public.users WHERE id = $1',
    [supervisor.session.id],
  );
  const request = (method, route, actor = adminSession) =>
    call(method, route, actor, company.id);
  const name = 'PDF Temporary Consultant';
  const { body: person } = await request(
    'post',
    '/temporary-employees',
    supervisor.session,
  )
    .send({ name })
    .expect(201);
  async function assign(title, actor, assignedEmployeeIds) {
    const { body } = await request('post', '/tasks', actor)
      .send({
        title,
        departmentId: floor.id,
        assignedEmployeeIds,
        temporaryEmployeeIds: [person.id],
      })
      .expect(201);
    return body;
  }
  const open = await assign('PDF temporary work waiting', adminSession, [
    supervisor.leader.id,
  ]);
  const done = await assign('PDF temporary work completed', supervisor.session, []);
  const record = (task, payload) => request(
    'post',
    `/tasks/${task.id}/temporary-assignments/${task.temporaryEmployees[0].assignmentId}/progress`,
    supervisor.session,
  )
    .send({ ...payload, requestKey: randomUUID() })
    .expect(201);
  await record(open, { action: 'PROGRESS', note: 'Old temporary note' });
  const reason = 'Waiting for the seal';
  const waitingNote = 'Box is ready for pickup.';
  await record(open, { action: 'INCOMPLETE', incompleteReason: reason, note: waitingNote });
  const completedNote = 'Temporary delivery verified.';
  await record(done, { action: 'COMPLETED', note: completedNote });
  await request('patch', `/temporary-employees/${person.id}/archive`).expect(200);

  const read = async (code, date = localDate) => {
    const scope = await resolveDailyTaskReportScope(upgraded, code, [company.id]);
    assert.ok(scope);
    return readDailyTaskReportData(upgraded, scope, date);
  };
  const report = await read('PSA');
  const openRow = report.tasks.find(({ id }) => id === open.id);
  const doneRow = report.tasks.find(({ id }) => id === done.id);
  const assignment = { name, supervisorName, archived: true, historical: false };
  assert.deepEqual(openRow.temporaryAssignments, [{ ...assignment, status: 'IN_PROGRESS' }]);
  assert.deepEqual(doneRow.temporaryAssignments, [{ ...assignment, status: 'COMPLETED' }]);
  assert.equal(openRow.status, 'IN_PROGRESS');
  assert.equal(doneRow.status, 'COMPLETED');
  assert.deepEqual(openRow.assignmentChains, [[supervisorName]]);
  assert.equal(doneRow.originalAssigner, supervisorName);
  const progressActor = `${supervisorName} for ${name} (Temporary)`;
  assert.equal(openRow.updateText, `${progressActor}: Incomplete: ${reason}\n${waitingNote}`);
  assert.equal(doneRow.updateText, `${progressActor}: ${completedNote}`);
  const previous = await read('PSA', previousDate);
  assert.ok(!previous.tasks.some(({ id }) => id === done.id));
  assert.equal(previous.tasks.find(({ id }) => id === open.id)?.temporaryAssignments, undefined);
  const otherShop = await read('PDC');
  assert.ok(!otherShop.tasks.some(({ id }) => id === open.id || id === done.id));

  const previousPhotoOrigin = process.env.REPORT_PHOTO_ORIGIN;
  process.env.REPORT_PHOTO_ORIGIN = photoOrigin;
  const originalText = PDFDocument.prototype.text;
  const drawText = mock.method(PDFDocument.prototype, 'text', function (value, ...args) {
    return originalText.call(this, value, ...args);
  });
  try {
    await request('get', '/reports/daily-task-report/PSA')
      .query({ date: localDate })
      .expect(200)
      .expect('Content-Type', /application\/pdf/);
    const printed = drawText.mock.calls
      .map(({ arguments: [value] }) => value)
      .join(' ')
      .replace(/\s+/g, ' ');
    for (const text of [
      name, 'Archived', `Supervisor ${supervisorName}`, reason, waitingNote, completedNote,
    ]) assert.ok(printed.includes(text), `Expected PDF to print ${text}`);
  } finally {
    drawText.mock.restore();
    if (previousPhotoOrigin === undefined) delete process.env.REPORT_PHOTO_ORIGIN;
    else process.env.REPORT_PHOTO_ORIGIN = previousPhotoOrigin;
  }
  console.log('PASS: Temporary work, archived assignment names, Supervisor notes and Kolkata completion windows in Admin PDFs.');
}

module.exports = { verifyHierarchyTaskReport, verifyTemporaryTaskReport };
