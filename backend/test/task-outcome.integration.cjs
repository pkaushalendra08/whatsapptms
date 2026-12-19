'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = async function verifyTaskOutcomes({
  call,
  adminSession,
  sharedSession,
  company,
  otherCompany,
  unauthorized,
  storeA,
  floor,
  staff,
  storeLeads,
  upgraded,
}) {
  const request = (
    method,
    path,
    session = adminSession,
    selected = company.id,
  ) => call(method, path, session, selected);
  const draft = (assignedEmployeeIds) => ({
    title: 'Task outcome fixture',
    dueDate: '2030-01-09',

    departmentId: floor.id,
    assignedEmployeeIds,
  });
  const create = async (ids) =>
    (await request('post', '/tasks').send(draft(ids)).expect(201)).body;
  const [firstLead, secondLead] = storeLeads;
  const task = await create([staff.id]);
  const path = '/tasks/' + task.id;
  const send = (body, session = sharedSession, selected = company.id) =>
    request('post', path + '/progress', session, selected).send(body);
  const history = async (base, session = adminSession) =>
    (await request('get', base + '/updates?perPage=100', session).expect(200))
      .body.items;
  const taskState = () =>
    upgraded.query(
      'SELECT id, title, status, started_at::text, completed_at, updated_at::text FROM public.tasks WHERE id = $1',
      [task.id],
    );
  const assignmentState = () =>
    upgraded.query(
      'SELECT id, status, assigned_at::text, started_at::text, completed_at, updated_at::text FROM public.task_assignments WHERE task_id = $1',
      [task.id],
    );

  await request('post', '/tasks')
    .send({ ...draft([staff.id]), status: 'COMPLETED' })
    .expect(400);
  await request('patch', path)
    .send({ ...draft([staff.id]), status: 'COMPLETED' })
    .expect(400);
  await send({ action: 'COMPLETED', status: 'COMPLETED' }).expect(400);
  await send({ action: 'PENDING' }).expect(400);
  await send({ action: ['INCOMPLETE'] }).expect(400);
  await send({ action: 'STARTED', note: 'Unexpected remark' }).expect(400);
  await send({ action: 'PROGRESS', note: 'Validate request key', requestKey: 'invalid' }).expect(400);
  await send({ action: 'PROGRESS', note: 'Protected update' }, adminSession).expect(403);
  await send({ action: 'PROGRESS', note: 'Protected update' }, secondLead.session).expect(404);
  await send({ action: 'PROGRESS', note: 'Protected update' }, sharedSession, otherCompany.id).expect(404);
  await send({ action: 'PROGRESS', note: 'Protected update' }, sharedSession, unauthorized.id).expect(403);

  assert.equal(task.status, 'IN_PROGRESS');
  const started = await Promise.all([taskState(), assignmentState()]);
  const [[parent], [assignment]] = started;
  assert.equal(assignment.status, 'IN_PROGRESS');
  assert.ok(assignment.assigned_at);
  assert.equal(assignment.started_at, assignment.assigned_at);
  assert.equal(parent.started_at, assignment.started_at);
  await send({ action: 'STARTED', requestKey: randomUUID() }).expect(400);
  await send({ action: 'STARTED' }).expect(400);
  assert.deepEqual(await Promise.all([taskState(), assignmentState()]), started);
  assert.deepEqual(await history(path), []);

  await send({ action: 'PROGRESS' }).expect(400);
  await send({ action: 'COMPLETED', incompleteReason: 'Wrong outcome' }).expect(
    400,
  );
  for (const reason of [
    undefined,
    null,
    '',
    ' \t\n ',
    '…!?',
    'N/A',
    17,
    ['Missing'],
    'Bad\0reason',
    'x'.repeat(2001),
  ]) {
    const invalid = await send({
      action: 'INCOMPLETE',
      incompleteReason: reason,
    }).expect(400);
    assert.match(invalid.body.message, /reason for the incomplete outcome/);
  }

  const before = await Promise.all([taskState(), assignmentState()]);
  const first = await send({
    action: 'INCOMPLETE',
    incompleteReason: '  Materials were missing.  ',
  }).expect(201);
  assert.equal(first.body.status, 'IN_PROGRESS');
  const repeat = {
    action: 'INCOMPLETE',
    incompleteReason: 'सामग्री उपलब्ध नहीं थी',
    note: 'Checked the stockroom twice.',
    quantityDone: '3.5',
  };
  await Promise.all([send(repeat).expect(201), send(repeat).expect(201)]);
  assert.deepEqual(await Promise.all([taskState(), assignmentState()]), before);

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ZcAAAAASUVORK5CYII=',
    'base64',
  );
  const photoKey = randomUUID();
  const withPhoto = (reason) =>
    request('post', path + '/progress', sharedSession)
      .field('action', 'INCOMPLETE')
      .field('quantityDone', '')
      .field('note', 'Loader was locked.')
      .field('incompleteReason', reason)
      .field('requestKey', photoKey)
      .attach('photo', png, {
        filename: 'blocked.png',
        contentType: 'image/png',
      });
  await Promise.all([
    withPhoto('Access was blocked.').expect(201),
    withPhoto('Access was blocked.').expect(201),
  ]);
  await withPhoto('Changed reason.').expect(409);
  await request('post', path + '/progress', sharedSession)
    .field('action', 'PROGRESS')
    .field('note', 'An update with a photo')
    .attach('photo', png, { filename: 'blocked.png', contentType: 'image/png' })
    .expect(400);
  await send({ action: 'PROGRESS', quantityDone: 3 }).expect(400);
  await send({
    action: 'PROGRESS',
    note: 'Will continue when the materials arrive.',
    quantityDone: 4,
  }).expect(201);
  const entries = await history(path, sharedSession);
  assert.equal(
    entries.filter(({ action }) => action === 'INCOMPLETE').length,
    4,
  );
  assert.equal(
    entries.filter(
      ({ incompleteReason }) => incompleteReason === repeat.incompleteReason,
    ).length,
    2,
  );
  assert.ok(
    entries.some(
      ({ incompleteReason }) => incompleteReason === 'Materials were missing.',
    ),
  );
  const evidence = entries.find(({ hasPhoto }) => hasPhoto);
  assert.deepEqual(
    [
      evidence.action,
      evidence.incompleteReason,
      evidence.note,
      evidence.employeeId,
      evidence.employeeName,
    ],
    [
      'INCOMPLETE',
      'Access was blocked.',
      'Loader was locked.',
      staff.id,
      staff.name,
    ],
  );
  assert.ok(Number.isFinite(Date.parse(evidence.recordedAt)));
  await assert.rejects(
    upgraded.query(
      'UPDATE public.task_progress_updates SET incomplete_reason = NULL WHERE id = $1',
      [evidence.id],
    ),
    { code: '23514' },
  );
  const photo = path + '/updates/' + evidence.id + '/photo';
  for (const viewer of [adminSession, firstLead.session, sharedSession]) {
    assert.deepEqual(
      (await request('get', photo, viewer).expect(200)).body,
      png,
    );
  }

  const replacement = (
    await request('post', '/employees')
      .send({
        name: 'Outcome Replacement',
        loginEnabled: false,
        roles: ['EMPLOYEE'],
        organizationDepartmentIds: [floor.id],
      })
      .expect(201)
  ).body;
  await request('patch', path, firstLead.session)
    .send(draft([replacement.id]))
    .expect(200);
  await send({
    action: 'INCOMPLETE',
    incompleteReason: 'No longer assigned',
  }).expect(404);
  await request('get', photo, sharedSession).expect(404);
  assert.deepEqual(
    (await request('get', photo, firstLead.session).expect(200)).body,
    png,
  );
  assert.ok(
    (await history(path, firstLead.session)).some(
      ({ id, incompleteReason }) =>
        id === evidence.id && incompleteReason === evidence.incompleteReason,
    ),
  );
  assert.equal(
    (await request('get', path + '/assignment-history').expect(200)).body.total,
    2,
  );

  const own = await create([firstLead.leader.id]);
  const ownPath = '/tasks/' + own.id;
  const ownProgress = (body) =>
    request('post', ownPath + '/progress', firstLead.session).send(body);
  await ownProgress({
    action: 'INCOMPLETE',
    incompleteReason: 'Area was inaccessible.',
  }).expect(201);
  const competing = [
    { action: 'COMPLETED', note: 'The area was opened.' },
    { action: 'COMPLETED', note: 'Alternative completion.' },
  ];
  const responses = await Promise.all(
    competing.map((body) => ownProgress(body)),
  );
  assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 409]);
  assert.match(
    responses.find(({ status }) => status === 409).body.message,
    /completed with different details/,
  );
  const winner = competing[responses.findIndex(({ status }) => status === 201)];
  const replay = await ownProgress(winner).expect(201);
  assert.equal(replay.body.status, 'COMPLETED');
  const final = await history(ownPath);
  assert.deepEqual(
    final.map(({ action }) => action),
    ['COMPLETED', 'INCOMPLETE'],
  );
  assert.equal(final[0].note, winner.note);
  assert.equal(final[0].incompleteReason, null);
  for (const body of [
    { action: 'PROGRESS', note: 'Too late' },
    { action: 'INCOMPLETE', incompleteReason: 'Too late to record' },
  ]) {
    const denied = await ownProgress(body).expect(409);
    assert.match(denied.body.message, /already completed/);
  }
  await request('patch', ownPath)
    .send(draft([replacement.id]))
    .expect(409);

  const raceTask = await create([staff.id]);
  const racePath = '/tasks/' + raceTask.id;
  const raceProgress = (body) =>
    request('post', racePath + '/progress', sharedSession).send(body);
  const completeRequest = {
    action: 'COMPLETED',
    note: 'Completed after restoring access.',
    requestKey: randomUUID(),
  };
  const [outcome, completed] = await Promise.all([
    raceProgress({
      action: 'INCOMPLETE',
      incompleteReason: 'Access was initially blocked.',
    }),
    raceProgress(completeRequest).expect(201),
  ]);
  assert.ok([201, 409].includes(outcome.status), JSON.stringify(outcome.body));
  assert.equal(completed.body.status, 'COMPLETED');
  assert.equal(
    (await raceProgress(completeRequest).expect(201)).body.status,
    'COMPLETED',
  );
  assert.deepEqual(
    (await history(racePath, sharedSession)).map(({ action }) => action),
    outcome.status === 201 ? ['COMPLETED', 'INCOMPLETE'] : ['COMPLETED'],
  );
  console.log(
    'PASS: incomplete reason, remarks, photos, status transitions, replay and concurrency, and history after reassignment.',
  );
};
