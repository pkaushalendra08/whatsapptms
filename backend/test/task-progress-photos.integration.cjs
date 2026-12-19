'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { ServiceUnavailableException } = require('@nestjs/common');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ZcAAAAASUVORK5CYII=',
  'base64',
);
const mime = 'image/png';
const sha256 = createHash('sha256').update(png).digest('hex');

function createDriveFixture() {
  const files = new Map();
  const reserved = [];
  const uploads = [];
  const downloads = [];
  let unavailable = false;

  const service = {
    reservePhotoFileId: async () => {
      const id = 'fixture-photo-' + randomUUID();
      reserved.push(id);
      return id;
    },
    uploadTaskPhoto: async (fileId, photo) => {
      assert.ok(reserved.includes(fileId));
      uploads.push(fileId);
      if (unavailable) {
        unavailable = false;
        throw new ServiceUnavailableException('Fixture Drive upload failed.');
      }
      const existing = files.get(fileId);
      if (existing) assert.deepEqual(existing, photo);
      files.set(fileId, photo);
      return {
        fileId,
        webViewLink: `https://drive.google.com/file/d/${fileId}/view?usp=sharing`,
      };
    },
    readTaskPhoto: async (fileId, metadata) => {
      downloads.push(fileId);
      const photo = files.get(fileId);
      assert.ok(photo);
      assert.deepEqual(metadata, {
        mime: photo.mime,
        size: photo.bytes.length,
        sha256: photo.sha256,
      });
      return photo.bytes;
    },
  };
  return {
    service,
    files,
    reserved,
    uploads,
    downloads,
    failOnce() {
      unavailable = true;
    },
  };
}

async function verifyTaskProgressPhotos({
  call,
  adminSession,
  loginPassword,
  login,
  company,
  otherCompany,
  floor,
  storeLeads,
  upgraded,
  drive,
}) {
  const request = (
    method,
    path,
    session = adminSession,
    selected = company.id,
  ) => call(method, path, session, selected);
  const email = 'progress-photo-employee@tms.invalid';
  const employee = (
    await request('post', '/employees')
      .send({
        name: 'Progress photo employee',
        roles: ['EMPLOYEE'],
        loginEnabled: true,
        loginEmail: email,
        password: loginPassword,
        organizationDepartmentIds: [floor.id],
      })
      .expect(201)
  ).body;
  const worker = await login(email);
  const [supervisor] = storeLeads;
  const draft = (title, assignee = employee.id) => ({
    title,
    description: 'Drive progress photo test',
    departmentId: floor.id,
    assignedEmployeeIds: [assignee],
  });
  const createTask = async (title, assignee) =>
    (await request('post', '/tasks').send(draft(title, assignee)).expect(201))
      .body;
  const updates = async (task, viewer = adminSession) =>
    (await request('get', `/tasks/${task.id}/updates`, viewer).expect(200)).body
      .items;
  const assignment = async (task) =>
    (
      await upgraded.query(
        'SELECT id, status FROM public.task_assignments WHERE company_id = $1 AND task_id = $2 AND unassigned_at IS NULL',
        [company.id, task.id],
      )
    )[0];
  const sendProgress = (
    task,
    payload,
    viewer = worker,
    selected = company.id,
  ) =>
    request('post', `/tasks/${task.id}/progress`, viewer, selected).send(
      payload,
    );
  const sendPhoto = (task, payload, options = {}) => {
    const {
      viewer = worker,
      selected = company.id,
      bytes = png,
      contentType = mime,
    } = options;
    const send = request(
      'post',
      `/tasks/${task.id}/progress`,
      viewer,
      selected,
    );
    for (const [name, value] of Object.entries(payload))
      send.field(name, value);
    return send.attach('photo', bytes, {
      filename: 'fixture.png',
      contentType,
    });
  };

  const task = await createTask('Done and Working with photos');
  const wrongTask = await createTask('Wrong photo task', supervisor.leader.id);
  const working = {
    action: 'PROGRESS',
    note: 'Working photo',
    requestKey: randomUUID(),
  };
  await sendPhoto(task, working, { viewer: { bearer: '' } }).expect(401);
  await sendPhoto(task, working, { viewer: adminSession }).expect(403);
  await sendPhoto(task, working, { selected: otherCompany.id }).expect(403);
  await sendPhoto(wrongTask, working).expect(404);
  await sendPhoto(task, {
    action: 'PROGRESS',
    requestKey: randomUUID(),
  }).expect(400);
  await sendPhoto(task, working, {
    bytes: Buffer.from('invalid image'),
  }).expect(400);
  await sendPhoto(task, working, { contentType: 'image/gif' }).expect(400);
  await sendPhoto(task, working, {
    bytes: Buffer.alloc(2 * 1024 * 1024 + 32),
  }).expect(413);
  assert.deepEqual(drive.reserved, []);
  assert.deepEqual(await updates(task), []);

  const sameRequest = await Promise.all([
    sendPhoto(task, working).expect(201),
    sendPhoto(task, working).expect(201),
  ]);
  assert.deepEqual(
    sameRequest.map(({ body }) => body.status),
    ['IN_PROGRESS', 'IN_PROGRESS'],
  );
  const workingUploads = drive.uploads.length;
  await sendPhoto(task, working).expect(201);
  await sendPhoto(task, { ...working, note: 'Changed request' }).expect(409);
  const workingHistory = await updates(task, worker);
  assert.equal(workingHistory.length, 1);
  const [workingUpdate] = workingHistory;
  assert.equal(workingUpdate.action, 'PROGRESS');
  assert.equal(workingUpdate.hasPhoto, true);
  assert.equal(workingUpdate.photoDriveFileId, undefined);
  assert.equal(workingUpdate.photoWebViewLink, `https://drive.google.com/file/d/${drive.uploads[0]}/view?usp=sharing`);
  assert.equal(drive.uploads.length, workingUploads);
  assert.equal(new Set(drive.uploads).size, 1);

  const photoPath = `/tasks/${task.id}/updates/${workingUpdate.id}/photo`;
  const stored = await request('get', photoPath, worker)
    .expect(200)
    .expect('Content-Type', mime);
  assert.deepEqual(stored.body, png);
  await request('get', photoPath, worker, otherCompany.id).expect(403);
  await request(
    'get',
    `/tasks/${wrongTask.id}/updates/${workingUpdate.id}/photo`,
  ).expect(404);
  assert.equal(drive.downloads.length, 1);
  const [metadata] = await upgraded.query(
    `SELECT photo_bytes, photo_mime, photo_drive_file_id, photo_drive_web_view_link,
            photo_size_bytes, photo_sha256 FROM public.task_progress_updates WHERE id = $1`,
    [workingUpdate.id],
  );
  assert.deepEqual(metadata, {
    photo_bytes: null,
    photo_mime: mime,
    photo_drive_file_id: drive.uploads[0],
    photo_drive_web_view_link: `https://drive.google.com/file/d/${drive.uploads[0]}/view?usp=sharing`,
    photo_size_bytes: png.length,
    photo_sha256: sha256,
  });

  const done = {
    action: 'COMPLETED',
    note: 'Done photo',
    requestKey: randomUUID(),
  };
  const completed = await sendPhoto(task, done).expect(201);
  assert.equal(completed.body.status, 'COMPLETED');
  const repeatedDone = { ...done, requestKey: randomUUID() };
  const completedAgain = await sendPhoto(task, repeatedDone).expect(201);
  assert.equal(completedAgain.body.status, 'COMPLETED');
  const completionUploads = drive.uploads.slice(workingUploads);
  assert.equal(completionUploads.length, 2);
  assert.equal(new Set(completionUploads).size, 2);

  const reopened = await sendProgress(task, {
    action: 'PROGRESS',
    note: 'Reopened after two attached completions',
  }).expect(201);
  assert.equal(reopened.body.status, 'IN_PROGRESS');
  for (const payload of [done, repeatedDone]) {
    assert.equal(
      (await sendPhoto(task, payload).expect(201)).body.status,
      'IN_PROGRESS',
    );
  }
  assert.equal(
    drive.uploads.length,
    workingUploads + completionUploads.length,
  );
  const history = await updates(task);
  assert.deepEqual(
    history.map(({ action, hasPhoto }) => [action, hasPhoto]),
    [
      ['PROGRESS', false],
      ['COMPLETED', true],
      ['COMPLETED', true],
      ['PROGRESS', true],
    ],
  );
  assert.equal(drive.files.size, 3);
  const uploadsAfterDone = drive.uploads.length;

  const textTask = await createTask('Done and Working without photos');
  await sendProgress(textTask, {
    action: 'PROGRESS',
    note: 'Text only',
    requestKey: randomUUID(),
  }).expect(201);
  await sendProgress(textTask, {
    action: 'COMPLETED',
    note: 'Text-only completion',
    requestKey: randomUUID(),
  }).expect(201);
  assert.deepEqual(
    (await updates(textTask)).map(({ hasPhoto }) => hasPhoto),
    [false, false],
  );
  assert.equal(drive.uploads.length, uploadsAfterDone);

  const legacyTask = await createTask('Legacy progress photo');
  const legacyAssignment = await assignment(legacyTask);
  const legacyReason = 'Materials were missing';
  const legacyKey = randomUUID();
  const [legacy] = await upgraded.query(
    `INSERT INTO public.task_progress_updates (
       company_id, assignment_id, kind, source, recorded_by_user_id, occurred_at,
       incomplete_reason, client_request_key, photo_bytes, photo_mime
     ) VALUES ($1, $2, 'INCOMPLETE', 'WEB', $3, clock_timestamp(), $4, $5, $6, $7)
     RETURNING id`,
    [
      company.id,
      legacyAssignment.id,
      worker.id,
      legacyReason,
      legacyKey,
      png,
      mime,
    ],
  );
  const legacyPath = `/tasks/${legacyTask.id}/updates/${legacy.id}/photo`;
  const legacyImage = await request('get', legacyPath, worker)
    .expect(200)
    .expect('Content-Type', mime);
  assert.deepEqual(legacyImage.body, png);
  const [legacyUpdate] = await updates(legacyTask);
  assert.equal(legacyUpdate.hasPhoto, true);
  assert.equal(legacyUpdate.photoWebViewLink, null);
  await sendPhoto(legacyTask, {
    action: 'INCOMPLETE',
    incompleteReason: legacyReason,
    requestKey: legacyKey,
  }).expect(201);
  assert.equal(drive.downloads.length, 1);
  assert.equal(drive.uploads.length, uploadsAfterDone);

  const retryTask = await createTask('Retry photo upload');
  const retry = {
    action: 'PROGRESS',
    note: 'Retry the same update',
    requestKey: randomUUID(),
  };
  drive.failOnce();
  await sendPhoto(retryTask, retry).expect(503);
  assert.deepEqual(await updates(retryTask), []);
  await sendProgress(retryTask, retry).expect(409);
  await sendPhoto(retryTask, retry).expect(201);
  assert.equal(drive.uploads.at(-1), drive.uploads.at(-2));
  assert.equal((await updates(retryTask)).length, 1);

  const persistenceTask = await createTask('Retry after database failure');
  const persistence = {
    action: 'COMPLETED',
    note: 'Fixture rejected persistence',
    requestKey: randomUUID(),
  };
  await upgraded.query(
    `ALTER TABLE public.task_progress_updates ADD CONSTRAINT ck_fixture_reject_progress_photo
     CHECK (note IS DISTINCT FROM 'Fixture rejected persistence') NOT VALID`,
  );
  try {
    await sendPhoto(persistenceTask, persistence).expect(500);
    assert.deepEqual(await updates(persistenceTask), []);
    assert.equal((await assignment(persistenceTask)).status, 'IN_PROGRESS');
    assert.ok(drive.files.has(drive.uploads.at(-1)));
  } finally {
    await upgraded.query(
      'ALTER TABLE public.task_progress_updates DROP CONSTRAINT ck_fixture_reject_progress_photo',
    );
  }
  await sendPhoto(persistenceTask, persistence).expect(201);
  assert.equal(drive.uploads.at(-1), drive.uploads.at(-2));
  assert.equal((await updates(persistenceTask)).length, 1);

  const retiredTask = await createTask('Inactive progress assignment');
  await request('patch', `/tasks/${retiredTask.id}`)
    .send(draft(retiredTask.title, supervisor.leader.id))
    .expect(200);
  const callsBeforeDeniedUpdate = drive.uploads.length;
  await sendPhoto(retiredTask, working).expect(404);
  assert.equal(drive.uploads.length, callsBeforeDeniedUpdate);

  const [reservations] = await upgraded.query(
    'SELECT count(*)::int AS total FROM public.task_progress_photo_uploads',
  );
  assert.equal(reservations.total, 0);
  console.log(
    'PASS: Task progress multipart photos, scoped legacy and Drive reads, and retry integrity.',
  );
}

module.exports = { createDriveFixture, verifyTaskProgressPhotos };
