'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const hierarchyPath = '/tasks/hierarchy';
const dailyPath = '/tasks/daily-update';
const photo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ZcAAAAASUVORK5CYII=',
  'base64',
);
const supervisorPhoto = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

const version = ({ id, revision }) => ({ itemId: id, revision });

module.exports = async function verifyTaskHierarchy({
  call,
  adminSession,
  company,
  otherCompany,
  floor,
  storeLeads,
  login,
  loginPassword,
  upgraded,
}) {
  const [department] = await upgraded.query(
    `INSERT INTO public.departments (company_id, name, subcategory_id)
     SELECT company_id, 'Hierarchy review fixture', subcategory_id
     FROM public.departments WHERE company_id = $1 AND id = $2
     RETURNING id`,
    [company.id, floor.id],
  );

  const request = (
    method,
    path,
    session = adminSession,
    companyId = company.id,
  ) => call(method, path, session, companyId);
  const readHierarchy = async (session, query = {}, companyId) =>
    (
      await request('get', hierarchyPath, session, companyId)
        .query(query)
        .expect(200)
    ).body;
  const review = (path, session, body, companyId) =>
    request('post', `${hierarchyPath}/${path}`, session, companyId).send(body);
  const daily = async (person, date) =>
    (
      await request('get', dailyPath, person.session)
        .query(date ? { date } : {})
        .expect(200)
    ).body;
  const submit = async (person, localDate) =>
    (
      await request('post', `${dailyPath}/submit`, person.session)
        .send({ localDate })
        .expect(200)
    ).body;
  const itemFor = (view, task, person) =>
    view.items.find(
      ({ taskId, employeeUserId }) =>
        taskId === task.id && employeeUserId === person.session.id,
    );
  const progress = (task, person, action, note) =>
    request('post', `/tasks/${task.id}/progress`, person.session).send({
      action,
      note,
      requestKey: randomUUID(),
    });
  const upload = (task, person, note, action = 'COMPLETED') =>
    request('post', `/tasks/${task.id}/progress`, person.session)
      .field('action', action)
      .field('note', note)
      .field('requestKey', randomUUID())
      .attach('photo', photo, {
        filename: 'hierarchy.png',
        contentType: 'image/png',
      });
  const readPhoto = (item, person) =>
    request('get', `${hierarchyPath}/items/${item.id}/photo`, person);
  const assignment = async (task, person) =>
    (
      await upgraded.query(
        `SELECT * FROM public.task_assignments
       WHERE company_id = $1 AND task_id = $2 AND employee_id = $3 AND unassigned_at IS NULL`,
        [company.id, task.id, person.id],
      )
    )[0];
  const evidence = (assignmentId) =>
    upgraded.query(
      `SELECT * FROM public.task_progress_updates
       WHERE company_id = $1 AND assignment_id = $2 ORDER BY recorded_at, id`,
      [company.id, assignmentId],
    );
  const eventCount = async (itemId, eventType) =>
    (
      await upgraded.query(
        `SELECT count(*)::int AS count FROM public.task_hierarchy_events
       WHERE company_id = $1 AND item_id = $2 AND event_type = $3`,
        [company.id, itemId, eventType],
      )
    )[0].count;

  async function createPerson(
    label,
    role = 'EMPLOYEE',
    departmentId = department.id,
  ) {
    const email = `hierarchy-${label}@tms.invalid`;
    const { body } = await request('post', '/employees')
      .send({
        name: `Hierarchy ${label}`,
        roles: [role],
        loginEnabled: true,
        loginEmail: email,
        password: loginPassword,
        organizationDepartmentIds: [departmentId],
        ...(role === 'SUPERVISOR' && {
          supervisorOrganizationDepartmentIds: [departmentId],
        }),
      })
      .expect(201);
    return { id: body.id, session: await login(email) };
  }

  async function createTask(
    title,
    assignees,
    session,
    departmentId = department.id,
  ) {
    const { body } = await request('post', '/tasks', session)
      .send({
        title,
        description: 'Hierarchy review integration fixture',
        departmentId,
        assignedEmployeeIds: assignees.map(({ id }) => id),
      })
      .expect(201);
    return body;
  }

  const supervisor = await createPerson('supervisor', 'SUPERVISOR');
  const [, outsideSupervisor] = storeLeads;
  const alice = await createPerson('alice');
  const bob = await createPerson('bob');
  const forwardedEmployee = await createPerson('forwarded');
  const directEmployee = await createPerson('admin-direct');
  const directCoworker = await createPerson('admin-direct-coworker');

  async function createAdmin(label, companyId) {
    const email = `hierarchy-${label}-admin@tms.invalid`;
    const [{ id }] = await upgraded.query(
      `INSERT INTO public.users (email, display_name, password_hash, role)
       VALUES ($1, $2, 'unused', 'ADMIN') RETURNING id`,
      [email, `Hierarchy ${label} Admin`],
    );
    await upgraded.query(
      `INSERT INTO public.company_memberships (company_id, user_id, role)
       VALUES ($1, $2, 'ADMIN')`,
      [companyId, id],
    );
    return login(email);
  }
  const foreignAdmin = await createAdmin('foreign', otherCompany.id);
  const otherAdmin = await createAdmin('same-company', company.id);
  const { localDate } = await daily(alice);

  const combined = await createTask(
    'Hierarchy multi-assignee task',
    [alice, bob],
    supervisor.session,
  );
  const commonA = await createTask(
    'Common remark A',
    [alice],
    supervisor.session,
  );
  const commonB = await createTask(
    'Common remark B',
    [bob],
    supervisor.session,
  );
  const individualA = await createTask(
    'Individual remark A',
    [alice],
    supervisor.session,
  );
  const individualB = await createTask(
    'Individual remark B',
    [bob],
    supervisor.session,
  );
  const retained = await createTask('Retained Supervisor work', [supervisor]);
  const retainedWithoutNote = await createTask(
    'Retained Supervisor work without a note',
    [supervisor],
  );
  const forwarded = await createTask('Forwarded Supervisor work', [supervisor]);
  const direct = await createTask('Direct Admin-to-Employee work', [
    directEmployee,
    directCoworker,
  ]);

  const forwardResult = await request(
    'post',
    `/tasks/${forwarded.id}/forward`,
    supervisor.session,
  )
    .send({ employeeId: forwardedEmployee.id })
    .expect(200);
  assert.equal(forwardResult.body.added, true);

  await upload(combined, alice, 'Alice original with photo').expect(201);
  await upload(combined, bob, 'Bob original with photo').expect(201);
  for (const [task, person] of [
    [commonA, alice],
    [commonB, bob],
    [individualA, alice],
    [individualB, bob],
  ]) {
    await progress(task, person, 'PROGRESS', task.title).expect(201);
  }
  await progress(forwarded, forwardedEmployee, 'PROGRESS', 'Employee draft').expect(201);
  await upload(
    forwarded,
    forwardedEmployee,
    'Forwarded employee original',
  ).expect(201);
  const forwardedDraft = (await daily(forwardedEmployee)).latestUpdates.find(({ taskId }) => taskId === forwarded.id);
  assert.equal(forwardedDraft.status, 'COMPLETED');
  async function checkQueue(session, submitted) {
    for (const [filter, expected] of [[{ openOnly: 'true' }, !submitted], [{ status: 'COMPLETED' }, submitted]]) {
      const { body } = await request('get', '/tasks', session)
        .query({ ...filter, search: forwarded.title, page: 1, perPage: 1 }).expect(200);
      assert.equal(body.total, Number(expected));
      assert.deepEqual(body.items.map(({ id }) => id), expected ? [forwarded.id] : []);
    }
    const { body } = await request('get', `/tasks/${forwarded.id}/updates`, session).expect(200);
    assert.equal(body.items.some(({ id }) => id === forwardedDraft.updateId), submitted);
    assert.equal(body.items.some(({ note }) => note === 'Employee draft'), submitted);
    await request('get', `/tasks/${forwarded.id}/updates/${forwardedDraft.updateId}/photo`, session)
      .expect(submitted ? 200 : 404);
  }
  for (const viewer of [supervisor.session, adminSession]) await checkQueue(viewer, false);
  await upload(
    direct,
    directEmployee,
    'Direct employee Done with photo',
  ).expect(201);
  await progress(
    direct,
    directCoworker,
    'PROGRESS',
    'Direct employee Working',
  ).expect(201);

  assert.equal(
    itemFor(await readHierarchy(supervisor.session), combined, alice),
    undefined,
  );
  const aliceReceipt = (await submit(alice, localDate)).receipt;
  assert.ok(aliceReceipt);
  const partial = await readHierarchy(supervisor.session);
  const aliceImmediate = itemFor(partial, combined, alice);
  assert.equal(aliceImmediate.stage, 'SUPERVISOR_REVIEW');
  assert.equal(aliceImmediate.progressKind, 'COMPLETED');
  assert.equal(itemFor(partial, commonA, alice).progressKind, 'PROGRESS');
  assert.equal(itemFor(partial, combined, bob), undefined);
  assert.equal((await daily(bob)).receipt, null);
  assert.deepEqual((await submit(alice, localDate)).receipt, aliceReceipt);
  assert.equal(
    await eventCount(aliceImmediate.id, 'EMPLOYEE_UPDATE_RECEIVED'),
    1,
  );

  const bobReceipt = (await submit(bob, localDate)).receipt;
  await submit(forwardedEmployee, localDate);
  for (const viewer of [supervisor.session, adminSession]) await checkQueue(viewer, true);
  const directReceipt = (await submit(directEmployee, localDate)).receipt;
  const directImmediate = await readHierarchy(adminSession);
  const directItem = itemFor(directImmediate, direct, directEmployee);
  assert.equal(directItem.stage, 'ADMIN_REVIEW');
  assert.equal(directItem.progressKind, 'COMPLETED');
  assert.equal(directItem.note, 'Direct employee Done with photo');
  assert.equal(directItem.hasPhoto, true);
  assert.equal(directItem.photoWebViewLink, undefined);
  assert.equal(directItem.supervisorUserId, null);
  assert.equal(directItem.supervisorReportId, null);
  assert.equal(directItem.adminUserId, adminSession.id);
  assert.deepEqual(
    directItem.events.map(({ type }) => type),
    ['EMPLOYEE_UPDATE_RECEIVED'],
  );
  const directDone = await request('get', '/tasks', directEmployee.session)
    .query({ employeeTab: 'done', page: 1, perPage: 25 })
    .expect(200);
  assert.ok(!directDone.body.items.some(({ id }) => id === direct.id));
  const directDetails = await request(
    'get',
    `/tasks/${direct.id}`,
    directEmployee.session,
  ).expect(200);
  assert.equal(directDetails.body.hierarchyCompleted, true);
  const directHistory = await request(
    'get',
    `/tasks/${direct.id}/updates`,
    directEmployee.session,
  ).expect(200);
  assert.ok(
    directHistory.body.items.some(
      ({ id, note }) =>
        id === directItem.progressUpdateId && note === directItem.note,
    ),
  );
  assert.equal(itemFor(directImmediate, direct, directCoworker), undefined);
  assert.equal(
    itemFor(await readHierarchy(otherAdmin), direct, directEmployee),
    undefined,
  );
  assert.deepEqual(
    (await readPhoto(directItem, adminSession).expect(200)).body,
    photo,
  );
  await readPhoto(directItem, otherAdmin).expect(404);

  const directCoworkerReceipt = (await submit(directCoworker, localDate))
    .receipt;
  const directCoworkerItem = itemFor(
    await readHierarchy(adminSession),
    direct,
    directCoworker,
  );
  assert.equal(directCoworkerItem.stage, 'ADMIN_REVIEW');
  assert.equal(directCoworkerItem.progressKind, 'PROGRESS');
  assert.equal(directCoworkerItem.supervisorUserId, null);
  assert.equal(directCoworkerItem.supervisorReportId, null);
  assert.deepEqual(
    directCoworkerItem.events.map(({ type }) => type),
    ['EMPLOYEE_UPDATE_RECEIVED'],
  );
  assert.notEqual(directCoworkerItem.id, directItem.id);

  let supervisorView = await readHierarchy(supervisor.session, {
    date: localDate,
  });
  const aliceItem = itemFor(supervisorView, combined, alice);
  const bobItem = itemFor(supervisorView, combined, bob);
  assert.deepEqual(aliceItem, aliceImmediate);
  assert.equal(
    supervisorView.items.filter(
      ({ progressUpdateId }) => progressUpdateId === aliceItem.progressUpdateId,
    ).length,
    1,
  );
  assert.equal(aliceItem.stage, 'SUPERVISOR_REVIEW');
  assert.equal(bobItem.stage, 'SUPERVISOR_REVIEW');
  assert.notEqual(aliceItem.id, bobItem.id);
  assert.notEqual(aliceItem.assignmentId, bobItem.assignmentId);
  assert.notEqual(aliceItem.progressUpdateId, bobItem.progressUpdateId);
  assert.equal(aliceItem.note, 'Alice original with photo');
  assert.equal(bobItem.note, 'Bob original with photo');
  assert.equal(aliceItem.hasPhoto, true);
  assert.equal(bobItem.hasPhoto, true);
  const forwardedItem = itemFor(supervisorView, forwarded, forwardedEmployee);
  assert.equal(forwardedItem.stage, 'SUPERVISOR_REVIEW');
  assert.equal(forwardedItem.hasPhoto, true);
  const forwardedEvidence = (await evidence(forwardedItem.assignmentId)).find(
    ({ id }) => id === forwardedItem.progressUpdateId,
  );
  assert.match(
    forwardedItem.photoWebViewLink,
    /^https:\/\/drive\.google\.com\//,
  );
  assert.equal(
    forwardedItem.photoWebViewLink,
    forwardedEvidence.photo_drive_web_view_link,
  );
  const withoutPhoto = itemFor(supervisorView, commonA, alice);
  assert.equal(withoutPhoto.hasPhoto, false);
  assert.equal(withoutPhoto.photoWebViewLink, null);
  assert.equal(
    itemFor(
      await readHierarchy(forwardedEmployee.session),
      forwarded,
      forwardedEmployee,
    ).photoWebViewLink,
    undefined,
  );
  assert.deepEqual(
    (await readPhoto(forwardedItem, supervisor.session).expect(200)).body,
    photo,
  );
  await readPhoto(forwardedItem, outsideSupervisor.session).expect(404);
  assert.equal(itemFor(supervisorView, direct, directEmployee), undefined);
  assert.equal(itemFor(supervisorView, direct, directCoworker), undefined);
  await review('updates', supervisor.session, {
    ...version(directItem),
    requestKey: randomUUID(),
    message: 'Supervisor cannot add an update to a direct Admin assignment',
  }).expect(404);
  const [outsideDepartment] = await upgraded.query(
    `SELECT department_id FROM public.supervisor_departments
     WHERE company_id = $1 AND supervisor_user_id = $2 AND department_id <> $3
     ORDER BY department_id LIMIT 1`,
    [company.id, outsideSupervisor.session.id, department.id],
  );
  assert.ok(outsideDepartment);
  await upgraded.query(
    `UPDATE public.tasks SET department_id = $3 WHERE company_id = $1 AND id = $2`,
    [company.id, forwarded.id, outsideDepartment.department_id],
  );
  try {
    assert.equal(
      itemFor(
        await readHierarchy(outsideSupervisor.session),
        forwarded,
        forwardedEmployee,
      ),
      undefined,
    );
    assert.equal(
      itemFor(
        await readHierarchy(supervisor.session),
        forwarded,
        forwardedEmployee,
      ),
      undefined,
    );
    await review('rejections', outsideSupervisor.session, {
      ...version(forwardedItem),
      remark: 'Outside original progress department',
      requestKey: randomUUID(),
    }).expect(404);
  } finally {
    await upgraded.query(
      `UPDATE public.tasks SET department_id = $3 WHERE company_id = $1 AND id = $2`,
      [company.id, forwarded.id, department.id],
    );
  }
  assert.ok(
    supervisorView.retainedTasks.some(({ taskId }) => taskId === retained.id),
  );
  assert.ok(
    !supervisorView.retainedTasks.some(({ taskId }) => taskId === forwarded.id),
  );

  assert.deepEqual(
    (await readPhoto(aliceItem, supervisor.session).expect(200)).body,
    photo,
  );
  assert.deepEqual(
    (await readPhoto(bobItem, supervisor.session).expect(200)).body,
    photo,
  );
  await readPhoto(aliceItem, bob.session).expect(404);
  await readPhoto(aliceItem, outsideSupervisor.session).expect(404);
  assert.ok(
    !(await readHierarchy(bob.session)).items.some(
      ({ id }) => id === aliceItem.id,
    ),
  );
  assert.ok(
    !(await readHierarchy(outsideSupervisor.session)).items.some(
      ({ id }) => id === aliceItem.id,
    ),
  );
  await request('get', hierarchyPath, foreignAdmin).expect(403);
  await request('get', hierarchyPath, { bearer: '' }).expect(401);

  const directReject = {
    ...version(directItem),
    requestKey: randomUUID(),
    remark: 'Admin needs the Employee to retake the completion photo',
  };
  const directEvidence = await evidence(directItem.assignmentId);
  const coworkerEvidence = await evidence(directCoworkerItem.assignmentId);
  const coworkerAssignment = await assignment(direct, directCoworker);
  await review('rejections', otherAdmin, directReject).expect(404);
  await review(
    'rejections',
    adminSession,
    directReject,
    otherCompany.id,
  ).expect(404);
  await review('rejections', adminSession, {
    ...directReject,
    remark: ' ',
  }).expect(400);
  const directRejected = await review(
    'rejections',
    adminSession,
    directReject,
  ).expect(200);
  assert.deepEqual(
    (await review('rejections', adminSession, directReject).expect(200)).body,
    directRejected.body,
  );
  const directRework = itemFor(
    await readHierarchy(directEmployee.session),
    direct,
    directEmployee,
  );
  assert.equal(directRework.stage, 'EMPLOYEE_REWORK');
  assert.ok(
    directRework.events.some(
      ({ type, message }) =>
        type === 'ADMIN_REJECTED' && message === directReject.remark,
    ),
  );
  assert.equal(await eventCount(directItem.id, 'ADMIN_REJECTED'), 1);
  assert.equal(await eventCount(directItem.id, 'RETURNED_TO_SUPERVISOR'), 0);
  assert.equal(
    (await assignment(direct, directEmployee)).status,
    'IN_PROGRESS',
  );
  const directActive = await request('get', '/tasks', directEmployee.session)
    .query({ employeeTab: 'active', page: 1, perPage: 25 })
    .expect(200);
  assert.ok(directActive.body.items.some(({ id }) => id === direct.id));
  const directReworkDetails = await request(
    'get',
    `/tasks/${direct.id}`,
    directEmployee.session,
  ).expect(200);
  assert.equal(directReworkDetails.body.hierarchyCompleted, false);
  assert.deepEqual(await evidence(directItem.assignmentId), directEvidence);
  assert.deepEqual(
    await evidence(directCoworkerItem.assignmentId),
    coworkerEvidence,
  );
  assert.deepEqual(
    await assignment(direct, directCoworker),
    coworkerAssignment,
  );
  assert.deepEqual((await daily(directEmployee)).receipt, directReceipt);
  assert.deepEqual(
    (await daily(directCoworker)).receipt,
    directCoworkerReceipt,
  );
  assert.equal(
    itemFor(
      await readHierarchy(directCoworker.session),
      direct,
      directEmployee,
    ),
    undefined,
  );
  assert.deepEqual(
    itemFor(await readHierarchy(adminSession), direct, directCoworker),
    directCoworkerItem,
  );
  await progress(
    direct,
    directEmployee,
    'PROGRESS',
    'Admin rejection does not open a locked day',
  ).expect(409);
  const directClosedDay = await daily(directEmployee);
  assert.equal(directClosedDay.canSubmit, false);
  assert.deepEqual(directClosedDay.reworkTaskIds ?? [], []);
  assert.deepEqual(
    (await submit(directEmployee, localDate)).receipt,
    directReceipt,
  );

  const originalAlice = await evidence(aliceItem.assignmentId);
  const originalBob = await evidence(bobItem.assignmentId);
  const originalBobAssignment = await assignment(combined, bob);
  const firstRejection = {
    ...version(aliceItem),
    remark: 'Repeat Alice’s check',
    requestKey: randomUUID(),
  };
  await review('rejections', supervisor.session, {
    ...firstRejection,
    remark: '  ',
  }).expect(400);
  await review('rejections', outsideSupervisor.session, firstRejection).expect(
    404,
  );
  await review('rejections', foreignAdmin, firstRejection).expect(403);
  await review(
    'rejections',
    adminSession,
    firstRejection,
    otherCompany.id,
  ).expect(404);
  const rejected = await review(
    'rejections',
    supervisor.session,
    firstRejection,
  ).expect(200);
  const retry = await review(
    'rejections',
    supervisor.session,
    firstRejection,
  ).expect(200);
  assert.deepEqual(rejected.body, retry.body);
  assert.equal(await eventCount(aliceItem.id, 'SUPERVISOR_REJECTED'), 1);
  assert.equal((await assignment(combined, alice)).status, 'IN_PROGRESS');
  assert.deepEqual(await assignment(combined, bob), originalBobAssignment);
  assert.deepEqual(await evidence(aliceItem.assignmentId), originalAlice);
  assert.deepEqual(await evidence(bobItem.assignmentId), originalBob);
  assert.deepEqual(
    itemFor(await readHierarchy(supervisor.session), combined, bob),
    bobItem,
  );
  assert.deepEqual((await daily(alice)).receipt, aliceReceipt);
  assert.deepEqual((await daily(bob)).receipt, bobReceipt);
  const aliceRework = itemFor(
    await readHierarchy(alice.session),
    combined,
    alice,
  );
  assert.equal(aliceRework.stage, 'EMPLOYEE_REWORK');
  assert.ok(
    aliceRework.events.some(({ message }) => message === firstRejection.remark),
  );
  assert.ok(
    !(await readHierarchy(bob.session)).items.some(
      ({ id }) => id === aliceRework.id,
    ),
  );
  await progress(
    commonA,
    alice,
    'PROGRESS',
    'No fresh progress on a different task in a locked day',
  ).expect(409);

  const optional = {
    ...version(bobItem),
    message: 'Supervisor separate optional message',
    requestKey: randomUUID(),
  };
  const storedMessage = await review(
    'updates',
    supervisor.session,
    optional,
  ).expect(200);
  assert.deepEqual(
    (await review('updates', supervisor.session, optional).expect(200)).body,
    storedMessage.body,
  );
  assert.equal(await eventCount(bobItem.id, 'SUPERVISOR_UPDATE'), 1);
  assert.deepEqual(await evidence(bobItem.assignmentId), originalBob);
  const [bobWithNote] = storedMessage.body.items;
  const noteOnly = bobWithNote.events.find(
    ({ message }) => message === optional.message,
  );
  assert.equal(noteOnly.actorName, 'Hierarchy supervisor');
  assert.ok(!noteOnly.hasPhoto);
  const readEventPhoto = (event, session) =>
    request('get', `${hierarchyPath}/events/${event.id}/photo`, session);
  await readEventPhoto(noteOnly, supervisor.session).expect(404);

  const optionalPhotoUpdate = {
    ...version(bobWithNote),
    message: 'Supervisor verified the optional attachment',
    requestKey: randomUUID(),
  };
  const uploadReview = (body, attachment = supervisorPhoto) =>
    request('post', `${hierarchyPath}/updates`, supervisor.session)
      .field('itemId', body.itemId)
      .field('revision', String(body.revision))
      .field('message', body.message)
      .field('requestKey', body.requestKey)
      .attach('photo', attachment, {
        filename: 'supervisor-review.png',
        contentType: 'image/png',
      });
  await uploadReview(
    { ...optionalPhotoUpdate, requestKey: randomUUID() },
    Buffer.from('Not an image'),
  ).expect(400);
  const photoUpdate = await uploadReview(optionalPhotoUpdate).expect(200);
  assert.deepEqual(
    (await uploadReview(optionalPhotoUpdate).expect(200)).body,
    photoUpdate.body,
  );
  await uploadReview(optionalPhotoUpdate, photo).expect(409);
  await review('updates', supervisor.session, optionalPhotoUpdate).expect(409);

  const [bobWithPhotoNote] = photoUpdate.body.items;
  assert.equal(bobWithPhotoNote.note, bobItem.note);
  assert.equal(bobWithPhotoNote.progressUpdateId, bobItem.progressUpdateId);
  const photoEvent = bobWithPhotoNote.events.find(
    ({ message }) => message === optionalPhotoUpdate.message,
  );
  assert.equal(photoEvent.type, 'SUPERVISOR_UPDATE');
  assert.equal(photoEvent.actorUserId, supervisor.session.id);
  assert.equal(photoEvent.actorName, 'Hierarchy supervisor');
  assert.equal(photoEvent.hasPhoto, true);
  assert.equal(await eventCount(bobItem.id, 'SUPERVISOR_UPDATE'), 2);
  assert.deepEqual(await evidence(bobItem.assignmentId), originalBob);
  assert.deepEqual(
    itemFor(await readHierarchy(supervisor.session), combined, bob).events.find(
      ({ id }) => id === photoEvent.id,
    ),
    photoEvent,
  );
  assert.deepEqual(
    (
      await readEventPhoto(photoEvent, supervisor.session)
        .expect(200)
        .expect('Content-Type', 'image/png')
        .expect('Cache-Control', 'private, no-store')
    ).body,
    supervisorPhoto,
  );
  assert.deepEqual(
    (await readPhoto(bobItem, supervisor.session).expect(200)).body,
    photo,
  );
  await readEventPhoto(photoEvent, outsideSupervisor.session).expect(404);
  await readEventPhoto(photoEvent, bob.session).expect(404);
  await readEventPhoto(photoEvent, adminSession).expect(404);
  await readEventPhoto(photoEvent, foreignAdmin).expect(403);
  await readEventPhoto(photoEvent, { bearer: '' }).expect(401);

  assert.ok(
    !(await readHierarchy(adminSession)).items.some(
      ({ id }) => id === bobItem.id,
    ),
  );

  const common = [
    itemFor(supervisorView, commonA, alice),
    itemFor(supervisorView, commonB, bob),
  ];
  const invalidBulk = {
    requestKey: randomUUID(),
    commonRemark: 'Common bulk remark',
  };
  await review('rejections/bulk', supervisor.session, {
    ...invalidBulk,
    items: [version(common[0]), version(common[0])],
  }).expect(400);
  await review('rejections/bulk', supervisor.session, {
    ...invalidBulk,
    items: [
      version(common[0]),
      { ...version(common[1]), revision: common[1].revision + 1 },
    ],
  }).expect(409);
  assert.equal(await eventCount(common[0].id, 'SUPERVISOR_REJECTED'), 0);
  assert.equal(await eventCount(common[1].id, 'SUPERVISOR_REJECTED'), 0);
  await review('rejections/bulk', supervisor.session, {
    ...invalidBulk,
    items: common.map(version),
  }).expect(200);

  const individual = [
    itemFor(supervisorView, individualA, alice),
    itemFor(supervisorView, individualB, bob),
  ];
  await review('rejections/bulk', supervisor.session, {
    requestKey: randomUUID(),
    items: individual.map((item, index) => ({
      ...version(item),
      remark: `Individual bulk remark ${index + 1}`,
    })),
  }).expect(200);
  for (const [index, person] of [alice, bob].entries()) {
    const view = await readHierarchy(person.session);
    assert.ok(
      view.items
        .find(({ id }) => id === common[index].id)
        .events.some(({ message }) => message === invalidBulk.commonRemark),
    );
    assert.ok(
      view.items
        .find(({ id }) => id === individual[index].id)
        .events.some(
          ({ message }) => message === `Individual bulk remark ${index + 1}`,
        ),
    );
  }

  // Seed prior-day published evidence so current-day HTTP requests can cross
  // the Kolkata boundary without changing a frozen receipt or the clock.
  const [{ date: yesterday, startedAt, submittedAt }] = await upgraded.query(
    `SELECT to_char($1::date - 1, 'YYYY-MM-DD') AS date,
       (($1::date - 1) + time '08:00') AT TIME ZONE 'Asia/Kolkata' AS "startedAt",
       (($1::date - 1) + time '17:00') AT TIME ZONE 'Asia/Kolkata' AS "submittedAt"`,
    [localDate],
  );
  async function seedPriorReview(task, person, reviewer, stage) {
    const originalAssignment = await assignment(task, person);
    const supervisorId = stage === 'SUPERVISOR_REVIEW' ? reviewer.id : null;
    const adminId = stage === 'ADMIN_REVIEW' ? reviewer.id : null;
    return upgraded.transaction(async (manager) => {
      await manager.query(
        `UPDATE public.tasks SET created_at = $3, started_at = $3 WHERE company_id = $1 AND id = $2`,
        [company.id, task.id, startedAt],
      );
      await manager.query(
        `UPDATE public.task_assignments SET assigned_at = $3, started_at = $3 WHERE company_id = $1 AND id = $2`,
        [company.id, originalAssignment.id, startedAt],
      );
      const [priorProgress] = await manager.query(
        `INSERT INTO public.task_progress_updates (company_id, assignment_id, kind, source,
         note, recorded_by_user_id, occurred_at, recorded_at, department_id)
       VALUES ($1, $2, 'PROGRESS', 'WEB', 'Yesterday’s original', $3, $4, $4, $5)
       RETURNING id`,
        [
          company.id,
          originalAssignment.id,
          person.session.id,
          startedAt,
          task.departmentId,
        ],
      );
      await manager.query(
        `INSERT INTO public.employee_daily_task_submissions (company_id, employee_id, local_date,
         submitted_at, eligible_task_count, updated_task_count, eligible_task_ids)
       VALUES ($1, $2, $3, $4, 1, 1, ARRAY[$5::uuid])`,
        [company.id, person.id, yesterday, submittedAt, task.id],
      );
      const [item] = await manager.query(
        `INSERT INTO public.task_hierarchy_items (company_id, task_id, assignment_id, employee_user_id,
         local_date, progress_update_id, supervisor_user_id, admin_user_id, stage, revision, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 2, $10, $10)
       RETURNING id, revision`,
        [
          company.id,
          task.id,
          originalAssignment.id,
          person.session.id,
          yesterday,
          priorProgress.id,
          supervisorId,
          adminId,
          stage,
          submittedAt,
        ],
      );
      await manager.query(
        `INSERT INTO public.task_hierarchy_events (company_id, task_id, assignment_id, item_id,
         actor_user_id, actor_role, event_type, stage, recipient_user_id, local_date, occurred_at, item_revision)
       VALUES ($1, $2, $3, $4, $5, 'EMPLOYEE', 'EMPLOYEE_UPDATE_RECEIVED',
         $6, $7, $8, $9, $10)`,
        [
          company.id,
          task.id,
          originalAssignment.id,
          item.id,
          person.session.id,
          stage,
          reviewer.id,
          yesterday,
          submittedAt,
          item.revision,
        ],
      );
      return item;
    });
  }

  async function checkFreshEvidence(task, person, reviewer, stage, priorItem) {
    const assignmentId = (await assignment(task, person)).id;
    const yesterdayReceipt = (await daily(person, yesterday)).receipt;
    const nextDay = await daily(person);
    assert.equal(nextDay.localDate, localDate);
    assert.equal(nextDay.eligibleTaskCount, 1);
    assert.equal(nextDay.updatedTaskCount, 0);
    assert.equal(nextDay.receipt, null);
    await progress(
      task,
      person,
      'PROGRESS',
      'First attempt on current day',
    ).expect(201);
    assert.equal((await daily(person)).canSubmit, true);
    const evidenceBeforeRejection = await evidence(assignmentId);
    await review('rejections', reviewer, {
      ...version(priorItem),
      requestKey: randomUUID(),
      remark: 'Current day needs a fresh progress note',
    }).expect(200);
    const rework = await daily(person);
    assert.equal(rework.eligibleTaskCount, 1);
    assert.equal(rework.updatedTaskCount, 0);
    assert.equal(rework.canSubmit, false);
    assert.deepEqual(
      (await daily(person, yesterday)).receipt,
      yesterdayReceipt,
    );
    assert.deepEqual(await evidence(assignmentId), evidenceBeforeRejection);
    await request('post', `${dailyPath}/submit`, person.session)
      .send({ localDate })
      .expect(409);
    await progress(task, person, 'PROGRESS', '  ').expect(400);
    await progress(
      task,
      person,
      'PROGRESS',
      'Fresh evidence after rejection',
    ).expect(201);
    assert.equal((await daily(person)).canSubmit, true);
    assert.ok((await submit(person, localDate)).receipt);
    const freshItem = itemFor(
      await readHierarchy(reviewer, { date: localDate }),
      task,
      person,
    );
    assert.equal(freshItem.stage, stage);
    assert.equal(freshItem.note, 'Fresh evidence after rejection');
    assert.notEqual(freshItem.id, priorItem.id);
  }

  const overnight = await createPerson('overnight');
  const nextEmployee = await createPerson('overnight-coworker');
  const overnightTask = await createTask(
    'Independent employee reviews on different Kolkata dates',
    [overnight, nextEmployee],
    supervisor.session,
  );
  const yesterdayItem = await seedPriorReview(
    overnightTask,
    overnight,
    supervisor.session,
    'SUPERVISOR_REVIEW',
  );
  const yesterdayReceipt = (await daily(overnight, yesterday)).receipt;
  const beforeCoworker = await readHierarchy(supervisor.session);
  const publishedYesterday = itemFor(beforeCoworker, overnightTask, overnight);
  assert.equal(publishedYesterday.localDate, yesterday);
  assert.equal(publishedYesterday.stage, 'SUPERVISOR_REVIEW');
  assert.equal(publishedYesterday.progressKind, 'PROGRESS');
  assert.equal(itemFor(beforeCoworker, overnightTask, nextEmployee), undefined);
  assert.equal((await daily(nextEmployee, yesterday)).receipt, null);

  await upload(
    overnightTask,
    nextEmployee,
    'Coworker Done on the next Kolkata day',
  ).expect(201);
  const nextEmployeeReceipt = (await submit(nextEmployee, localDate)).receipt;
  const afterCoworker = await readHierarchy(supervisor.session);
  const publishedToday = itemFor(afterCoworker, overnightTask, nextEmployee);
  assert.equal(publishedToday.localDate, localDate);
  assert.equal(publishedToday.stage, 'SUPERVISOR_REVIEW');
  assert.equal(publishedToday.progressKind, 'COMPLETED');
  assert.deepEqual(
    itemFor(afterCoworker, overnightTask, overnight),
    publishedYesterday,
  );
  assert.deepEqual(
    (await submit(overnight, yesterday)).receipt,
    yesterdayReceipt,
  );
  assert.deepEqual(
    (await submit(nextEmployee, localDate)).receipt,
    nextEmployeeReceipt,
  );
  assert.equal(
    await eventCount(publishedYesterday.id, 'EMPLOYEE_UPDATE_RECEIVED'),
    1,
  );
  assert.equal(
    await eventCount(publishedToday.id, 'EMPLOYEE_UPDATE_RECEIVED'),
    1,
  );
  assert.equal(
    (await readHierarchy(supervisor.session)).items.filter(
      ({ taskId }) => taskId === overnightTask.id,
    ).length,
    2,
  );
  assert.deepEqual(
    (await readPhoto(publishedToday, supervisor.session).expect(200)).body,
    photo,
  );

  const nextEmployeeAssignment = await assignment(overnightTask, nextEmployee);
  const nextEmployeeEvidence = await evidence(publishedToday.assignmentId);
  await checkFreshEvidence(
    overnightTask,
    overnight,
    supervisor.session,
    'SUPERVISOR_REVIEW',
    yesterdayItem,
  );
  assert.deepEqual(
    itemFor(
      await readHierarchy(supervisor.session),
      overnightTask,
      nextEmployee,
    ),
    publishedToday,
  );
  assert.deepEqual((await daily(nextEmployee)).receipt, nextEmployeeReceipt);
  assert.deepEqual(
    await assignment(overnightTask, nextEmployee),
    nextEmployeeAssignment,
  );
  assert.deepEqual(
    await evidence(publishedToday.assignmentId),
    nextEmployeeEvidence,
  );

  const [noSupervisorDepartment] = await upgraded.query(
    `INSERT INTO public.departments (company_id, name, subcategory_id)
     SELECT company_id, 'Direct Admin without a Supervisor fixture', subcategory_id
     FROM public.departments WHERE company_id = $1 AND id = $2
     RETURNING id`,
    [company.id, floor.id],
  );
  const directOvernight = await createPerson(
    'admin-direct-overnight',
    'EMPLOYEE',
    noSupervisorDepartment.id,
  );
  const directOvernightTask = await createTask(
    'Direct Admin rework on the next Kolkata day',
    [directOvernight],
    adminSession,
    noSupervisorDepartment.id,
  );
  const priorAdminReview = await seedPriorReview(
    directOvernightTask,
    directOvernight,
    adminSession,
    'ADMIN_REVIEW',
  );
  await checkFreshEvidence(
    directOvernightTask,
    directOvernight,
    adminSession,
    'ADMIN_REVIEW',
    priorAdminReview,
  );

  const followedUpEmployee = await createPerson('supervisor-followed-up');
  const unresolvedEmployee = await createPerson('supervisor-unresolved');
  const returnedTask = await createTask(
    'Supervisor follows up on one returned assignment',
    [followedUpEmployee, unresolvedEmployee],
    supervisor.session,
  );
  const previouslyReported = [
    await seedPriorReview(
      returnedTask,
      followedUpEmployee,
      supervisor.session,
      'SUPERVISOR_REVIEW',
    ),
    await seedPriorReview(
      returnedTask,
      unresolvedEmployee,
      supervisor.session,
      'SUPERVISOR_REVIEW',
    ),
  ];
  const priorReportId = await upgraded.transaction(async (manager) => {
    const [{ id }] = await manager.query(
      `INSERT INTO public.supervisor_task_reports (company_id, supervisor_user_id, local_date, request_key, submitted_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [company.id, supervisor.session.id, yesterday, randomUUID(), submittedAt],
    );
    for (const item of previouslyReported) {
      await manager.query(
        `WITH approved AS (
           UPDATE public.task_hierarchy_items SET stage = 'ADMIN_REVIEW', supervisor_report_id = $2, revision = revision + 1
           WHERE company_id = $1 AND id = $3 RETURNING *
         )
         INSERT INTO public.task_hierarchy_events (company_id, task_id, assignment_id, item_id,
           actor_user_id, actor_role, event_type, stage, local_date, occurred_at, supervisor_report_id, item_revision)
         SELECT company_id, task_id, assignment_id, id, supervisor_user_id, 'SUPERVISOR',
           'SUPERVISOR_APPROVED', stage, local_date, $4, supervisor_report_id, revision FROM approved`,
        [company.id, id, item.id, submittedAt],
      );
    }
    return id;
  });
  const reportBeforeFollowUp = (
    await readHierarchy(supervisor.session, { date: yesterday })
  ).report;
  const followUpOriginals = await Promise.all(
    [followedUpEmployee, unresolvedEmployee].map(async (person) => {
      const branch = await assignment(returnedTask, person);
      return {
        branch,
        progress: await evidence(branch.id),
        receipt: (await daily(person, yesterday)).receipt,
      };
    }),
  );
  await review('rejections/bulk', adminSession, {
    requestKey: randomUUID(),
    commonRemark: 'Supervisor must verify both yesterday’s reviews.',
    items: previouslyReported.map(({ id, revision }) => ({
      itemId: id,
      revision: revision + 1,
    })),
  }).expect(200);
  const [followedUpReview, unresolvedReview] = previouslyReported;
  const currentFollowUp = itemFor(
    await readHierarchy(supervisor.session),
    returnedTask,
    followedUpEmployee,
  );
  assert.equal(currentFollowUp.stage, 'SUPERVISOR_REWORK');
  await review('rejections', supervisor.session, {
    ...version(currentFollowUp),
    requestKey: randomUUID(),
    remark: 'Cannot reject a frozen report decision.',
  }).expect(409);
  const followUpRequest = {
    ...version(currentFollowUp),
    requestKey: randomUUID(),
    message: 'Supervisor checked the first returned review.',
  };
  await review('updates', outsideSupervisor.session, followUpRequest).expect(
    404,
  );
  const savedFollowUp = (
    await review('updates', supervisor.session, followUpRequest).expect(200)
  ).body;
  assert.deepEqual(
    (await review('updates', supervisor.session, followUpRequest).expect(200))
      .body,
    savedFollowUp,
  );
  assert.equal(savedFollowUp.items[0].stage, 'SUPERVISOR_REWORK');
  assert.equal(savedFollowUp.items[0].supervisorReportId, priorReportId);
  const returnEvent = savedFollowUp.items[0].events.find(
    ({ type }) => type === 'ADMIN_REJECTED',
  );
  const followUpEvent = savedFollowUp.items[0].events.find(
    ({ type }) => type === 'SUPERVISOR_UPDATE',
  );
  assert.equal(returnEvent.revision, currentFollowUp.revision);
  assert.equal(followUpEvent.revision, savedFollowUp.items[0].revision);
  assert.equal(await eventCount(followedUpReview.id, 'SUPERVISOR_UPDATE'), 1);

  const reportRequest = { localDate, requestKey: randomUUID() };
  await review('report', adminSession, reportRequest).expect(403);
  assert.equal((await readHierarchy(supervisor.session)).report, null);
  const retainedAssignment = await assignment(retained, supervisor);
  await review('updates', supervisor.session, {
    requestKey: randomUUID(),
    taskId: retained.id,
    message: 'Supervisor retained task evidence',
  }).expect(200);
  assert.deepEqual(await evidence(retainedAssignment.id), []);
  const submittedRetained = async (session, query, companyId) =>
    (await readHierarchy(session, query, companyId)).submittedSupervisorUpdates;
  assert.deepEqual(await submittedRetained(adminSession), []);

  const retainedProgress = await createTask('Retained Supervisor progress', [
    supervisor,
  ]);
  const retainedEntry = async () =>
    (await readHierarchy(supervisor.session)).retainedTasks.find(
      ({ taskId }) => taskId === retainedProgress.id,
    );
  assert.equal((await retainedEntry()).hasProgressToday, false);
  await progress(retainedProgress, supervisor, 'PROGRESS', 'Private working note').expect(201);
  await upload(
    retainedProgress,
    supervisor,
    'Supervisor finished the retained task through progress',
  ).expect(201);
  const retainedProgressPath = `/tasks/${retainedProgress.id}`;
  const ownProgress = (await request('get', retainedProgressPath + '/updates', supervisor.session).expect(200)).body.items;
  assert.equal(ownProgress.length, 2);
  const retainedPhoto = retainedProgressPath + '/updates/' + ownProgress[0].id + '/photo';
  async function checkRetainedQueue(session, done) {
    for (const [status, expected] of [['IN_PROGRESS', !done], ['COMPLETED', done]]) {
      const { body } = await request('get', '/tasks', session)
        .query({ search: retainedProgress.title, status, page: 1, perPage: 1 }).expect(200);
      assert.deepEqual(body.items.map(({ id }) => id), expected ? [retainedProgress.id] : []);
    }
  }
  await checkRetainedQueue(supervisor.session, true);
  await checkRetainedQueue(adminSession, false);
  await request('get', retainedPhoto, supervisor.session).expect(200);
  await request('get', retainedPhoto, adminSession).expect(404);
  assert.equal((await request('get', retainedProgressPath + '/updates', adminSession).expect(200)).body.total, 0);
  await progress(retainedProgress, supervisor, 'PROGRESS', 'Already finished').expect(409);
  const completedEntry = await retainedEntry();
  assert.equal(completedEntry.hasProgressToday, true);
  assert.equal(completedEntry.message, null);

  const legacyCompletion = await createTask(
    'Legacy Supervisor Done without a note',
    [supervisor],
  );
  await progress(legacyCompletion, supervisor, 'COMPLETED').expect(201);
  const legacyCompletedEntry = (
    await readHierarchy(supervisor.session)
  ).retainedTasks.find(({ taskId }) => taskId === legacyCompletion.id);
  assert.equal(legacyCompletedEntry.hasProgressToday, true);
  assert.equal(legacyCompletedEntry.message, null);

  const beforeApproval = await request('get', '/tasks', bob.session)
    .query({ employeeTab: 'done', page: 1, perPage: 25 })
    .expect(200);
  assert.ok(beforeApproval.body.items.some(({ id }) => id === combined.id));

  const submittedReport = await review(
    'report',
    supervisor.session,
    reportRequest,
  ).expect(200);
  assert.equal(submittedReport.body.report.localDate, localDate);
  assert.ok(submittedReport.body.report.id);
  assert.ok(submittedReport.body.report.submittedAt);
  await checkRetainedQueue(adminSession, true);
  await request('get', retainedPhoto, adminSession).expect(200);
  assert.equal((await request('get', retainedProgressPath + '/updates', adminSession).expect(200)).body.total, 2);
  assert.deepEqual(
    (await review('report', supervisor.session, reportRequest).expect(200))
      .body,
    submittedReport.body,
  );
  assert.deepEqual(
    (await readHierarchy(supervisor.session, { date: localDate })).report,
    submittedReport.body.report,
  );
  assert.equal(await eventCount(bobItem.id, 'SUPERVISOR_APPROVED'), 1);
  assert.ok(
    submittedReport.body.report.decisions.some(
      ({ message }) => message === 'Supervisor retained task evidence',
    ),
  );
  assert.ok(
    !submittedReport.body.report.decisions.some(
      ({ taskId }) =>
        taskId === retainedWithoutNote.id ||
        taskId === retainedProgress.id ||
        taskId === legacyCompletion.id,
    ),
  );
  const retainedDecision = submittedReport.body.report.decisions.find(
    ({ taskId, itemId }) => taskId === retained.id && itemId === null,
  );
  const submittedUpdates = [
    {
      id: retainedDecision.id,
      taskId: retained.id,
      assignmentId: retainedAssignment.id,
      message: 'Supervisor retained task evidence',
      submittedAt: submittedReport.body.report.submittedAt,
      localDate,
      reportId: submittedReport.body.report.id,
    },
  ];
  assert.deepEqual(await submittedRetained(adminSession), submittedUpdates);
  assert.deepEqual(
    await submittedRetained(adminSession, { date: localDate }),
    submittedUpdates,
  );
  assert.deepEqual(await submittedRetained(adminSession, { date: yesterday }), []);
  assert.deepEqual(await submittedRetained(otherAdmin), []);
  assert.deepEqual(await submittedRetained(foreignAdmin, {}, otherCompany.id), []);
  await request('get', hierarchyPath, foreignAdmin, company.id).expect(403);
  assert.equal(await submittedRetained(supervisor.session), undefined);
  assert.equal(await submittedRetained(alice.session), undefined);
  assert.ok(
    submittedReport.body.report.decisions.some(
      ({ itemId, stage, message }) =>
        itemId === aliceItem.id &&
        stage === 'EMPLOYEE_REWORK' &&
        message === firstRejection.remark,
    ),
  );
  assert.equal(await eventCount(followedUpReview.id, 'SUPERVISOR_APPROVED'), 2);
  assert.equal(await eventCount(unresolvedReview.id, 'SUPERVISOR_APPROVED'), 1);
  const continued = await readHierarchy(adminSession);
  assert.equal(
    itemFor(continued, returnedTask, followedUpEmployee).supervisorReportId,
    submittedReport.body.report.id,
  );
  assert.equal(
    itemFor(continued, returnedTask, followedUpEmployee).stage,
    'ADMIN_REVIEW',
  );
  assert.equal(
    itemFor(continued, returnedTask, unresolvedEmployee).supervisorReportId,
    priorReportId,
  );
  assert.equal(
    itemFor(continued, returnedTask, unresolvedEmployee).stage,
    'SUPERVISOR_REWORK',
  );
  const originalReportReplay = (
    await review('report', supervisor.session, {
      localDate: yesterday,
      requestKey: randomUUID(),
    }).expect(200)
  ).body;
  assert.deepEqual(originalReportReplay.report, reportBeforeFollowUp);
  assert.deepEqual(
    new Set(originalReportReplay.items.map(({ id }) => id)),
    new Set(previouslyReported.map(({ id }) => id)),
  );
  for (const [index, person] of [
    followedUpEmployee,
    unresolvedEmployee,
  ].entries()) {
    const {
      branch,
      progress: originalProgress,
      receipt: originalReceipt,
    } = followUpOriginals[index];
    assert.deepEqual(await assignment(returnedTask, person), branch);
    assert.deepEqual(await evidence(branch.id), originalProgress);
    assert.deepEqual((await daily(person, yesterday)).receipt, originalReceipt);
  }

  let adminView = await readHierarchy(adminSession);
  const adminBob = itemFor(adminView, combined, bob);
  assert.equal(adminBob.stage, 'ADMIN_REVIEW');
  assert.equal(adminBob.note, 'Bob original with photo');
  assert.ok(
    adminBob.events.some(({ message }) => message === optional.message),
  );
  assert.deepEqual(
    adminBob.events.find(({ id }) => id === photoEvent.id),
    photoEvent,
  );
  assert.deepEqual(
    (await readEventPhoto(photoEvent, adminSession).expect(200)).body,
    supervisorPhoto,
  );
  const forwardedAdminItem = itemFor(adminView, forwarded, forwardedEmployee);
  assert.equal(forwardedAdminItem.stage, 'ADMIN_REVIEW');
  assert.deepEqual(
    itemFor(adminView, direct, directCoworker),
    directCoworkerItem,
  );
  assert.ok(
    !submittedReport.body.report.decisions.some(
      ({ taskId }) => taskId === direct.id,
    ),
  );
  assert.equal(itemFor(adminView, combined, alice), undefined);
  assert.deepEqual(
    (await readPhoto(adminBob, adminSession).expect(200)).body,
    photo,
  );

  await review('rejections', supervisor.session, {
    ...version(adminBob),
    remark: 'Cannot reject once Supervisor report is submitted',
    requestKey: randomUUID(),
  }).expect(409);
  const bobDone = await request('get', '/tasks', bob.session)
    .query({ employeeTab: 'done', page: 1, perPage: 25 })
    .expect(200);
  assert.ok(!bobDone.body.items.some(({ id }) => id === combined.id));
  await request('get', `/tasks/${combined.id}`, bob.session).expect(200);
  const combinedTask = await request('get', `/tasks/${combined.id}`).expect(
    200,
  );
  assert.equal(combinedTask.body.status, 'IN_PROGRESS');

  const adminRemark = 'Supervisor should verify the handoff';
  await review('rejections', adminSession, {
    ...version(adminBob),
    remark: adminRemark,
    requestKey: randomUUID(),
  }).expect(200);
  supervisorView = await readHierarchy(supervisor.session);
  const returned = itemFor(supervisorView, combined, bob);
  assert.equal(returned.stage, 'SUPERVISOR_REWORK');
  assert.ok(returned.events.some(({ message }) => message === adminRemark));
  assert.equal(await eventCount(bobItem.id, 'ADMIN_REJECTED'), 1);
  assert.equal(await eventCount(bobItem.id, 'RETURNED_TO_SUPERVISOR'), 1);
  assert.deepEqual(supervisorView.report, submittedReport.body.report);
  assert.deepEqual(await assignment(combined, bob), originalBobAssignment);
  assert.deepEqual(await evidence(bobItem.assignmentId), originalBob);
  const bobClosedDay = await daily(bob);
  assert.deepEqual(bobClosedDay.receipt, bobReceipt);
  assert.ok(!bobClosedDay.reworkTaskIds?.includes(combined.id));
  await progress(
    combined,
    bob,
    'PROGRESS',
    'Admin return to Supervisor keeps Employee day locked',
  ).expect(409);
  adminView = await readHierarchy(adminSession);
  assert.equal(itemFor(adminView, combined, bob).stage, 'SUPERVISOR_REWORK');

  const forwardedRemark =
    'Admin asks the Supervisor to verify their forwarded work';
  await review('rejections', adminSession, {
    ...version(forwardedAdminItem),
    remark: forwardedRemark,
    requestKey: randomUUID(),
  }).expect(200);
  const forwardedReturned = itemFor(
    await readHierarchy(supervisor.session),
    forwarded,
    forwardedEmployee,
  );
  assert.equal(forwardedReturned.stage, 'SUPERVISOR_REWORK');
  assert.ok(
    forwardedReturned.events.some(
      ({ type, message }) =>
        type === 'ADMIN_REJECTED' && message === forwardedRemark,
    ),
  );
  const forwardedWorkerItem = itemFor(
    await readHierarchy(forwardedEmployee.session),
    forwarded,
    forwardedEmployee,
  );
  assert.equal(forwardedWorkerItem.stage, 'ADMIN_REVIEW');
  assert.ok(
    !forwardedWorkerItem.events.some(
      ({ type }) =>
        type === 'ADMIN_REJECTED' || type === 'RETURNED_TO_SUPERVISOR',
    ),
  );

  const optionalSupervisor = await createPerson(
    'optional-retained-note',
    'SUPERVISOR',
  );
  const optionalRetainedTask = await createTask(
    'Retained work with no Supervisor note',
    [optionalSupervisor],
  );
  const optionalView = await readHierarchy(optionalSupervisor.session);
  assert.equal(optionalView.report, null);
  assert.equal(
    optionalView.retainedTasks.find(
      ({ taskId }) => taskId === optionalRetainedTask.id,
    )?.message,
    null,
  );
  const optionalReportRequest = { localDate, requestKey: randomUUID() };
  const optionalReport = (
    await review(
      'report',
      optionalSupervisor.session,
      optionalReportRequest,
    ).expect(200)
  ).body;
  assert.deepEqual(optionalReport.report.decisions, []);
  assert.deepEqual(optionalReport.items, []);
  assert.deepEqual(
    (
      await review(
        'report',
        optionalSupervisor.session,
        optionalReportRequest,
      ).expect(200)
    ).body,
    optionalReport,
  );
  assert.deepEqual(
    await upgraded.query(
      `SELECT task_id FROM public.task_hierarchy_events
       WHERE company_id = $1 AND supervisor_report_id = $2`,
      [company.id, optionalReport.report.id],
    ),
    [{ task_id: null }],
  );
  await review('updates', optionalSupervisor.session, {
    taskId: optionalRetainedTask.id,
    message: 'The saved report remains frozen.',
    requestKey: randomUUID(),
  }).expect(409);

  await createTask('Another Supervisor receives a late assignment', [optionalSupervisor]);
  assert.equal((await readHierarchy(supervisor.session)).reportFollowUpPending, undefined);
  assert.equal((await readHierarchy(optionalSupervisor.session)).reportFollowUpPending, true);

  const lateReportTask = await createTask('Admin assigns more work after submission', [supervisor]);
  const lateReportAssignment = await assignment(lateReportTask, supervisor);
  const reportAfterAssignment = await readHierarchy(supervisor.session, { date: localDate });
  assert.deepEqual(reportAfterAssignment.report, submittedReport.body.report);
  assert.equal(reportAfterAssignment.reportFollowUpPending, true);
  assert.deepEqual(reportAfterAssignment.retainedTasks.map(({ taskId, assignmentId, hasProgressToday }) => ({
    taskId, assignmentId, hasProgressToday,
  })), [{ taskId: lateReportTask.id, assignmentId: lateReportAssignment.id, hasProgressToday: false }]);
  assert.equal((await readHierarchy(supervisor.session, { date: yesterday })).reportFollowUpPending, undefined);
  assert.deepEqual(await submittedRetained(adminSession), submittedUpdates);

  const supplementRequest = { localDate, requestKey: randomUUID() };
  await review('report', supervisor.session, supplementRequest).expect(409);
  await progress(lateReportTask, supervisor, 'PROGRESS', 'First late Working note').expect(201);
  const latestLateNote = 'Latest Working note on the late Admin task';
  await progress(lateReportTask, supervisor, 'PROGRESS', latestLateNote).expect(201);
  const readyReport = await readHierarchy(supervisor.session);
  assert.equal(readyReport.reportFollowUpPending, true);
  assert.equal(readyReport.retainedTasks[0].hasProgressToday, true);
  assert.deepEqual(await submittedRetained(adminSession), submittedUpdates);

  const supplement = (await review('report', supervisor.session, supplementRequest).expect(200)).body;
  assert.equal(supplement.report.id, submittedReport.body.report.id);
  assert.equal(supplement.report.submittedAt, submittedReport.body.report.submittedAt);
  assert.ok(Date.parse(supplement.report.latestSubmittedAt) >= Date.parse(supplement.report.submittedAt));
  assert.deepEqual(supplement.report.decisions.filter(({ taskId }) => taskId !== lateReportTask.id), submittedReport.body.report.decisions);
  const lateDecisions = supplement.report.decisions.filter(({ assignmentId }) => assignmentId === lateReportAssignment.id);
  assert.equal(lateDecisions.length, 1);
  assert.equal(lateDecisions[0].message, latestLateNote);
  const submittedWithSupplement = await readHierarchy(supervisor.session);
  assert.equal(submittedWithSupplement.reportFollowUpPending, undefined);
  assert.deepEqual(submittedWithSupplement.retainedTasks, []);
  assert.deepEqual(submittedWithSupplement.report, supplement.report);
  assert.deepEqual((await review('report', supervisor.session, supplementRequest).expect(200)).body, supplement);
  assert.deepEqual((await review('report', supervisor.session, reportRequest).expect(200)).body, submittedReport.body);
  assert.equal((await submittedRetained(adminSession)).find(({ taskId }) => taskId === lateReportTask.id)?.message, latestLateNote);
  assert.ok(!(await submittedRetained(otherAdmin)).some(({ taskId }) => taskId === lateReportTask.id));

  const laterEditedTask = await createTask('Admin edits another assignment after the supplement', [alice]);
  assert.equal((await readHierarchy(supervisor.session)).reportFollowUpPending, undefined);
  await request('patch', `/tasks/${laterEditedTask.id}`).send({
    title: laterEditedTask.title,
    departmentId: department.id,
    assignedEmployeeIds: [alice.id, supervisor.id],
  }).expect(200);
  assert.equal((await readHierarchy(supervisor.session)).reportFollowUpPending, true);
  const lastNote = 'Done on the reassigned task';
  await progress(laterEditedTask, supervisor, 'COMPLETED', lastNote).expect(201);
  const repeated = (await review('report', supervisor.session, { localDate, requestKey: randomUUID() }).expect(200)).body;
  assert.equal(repeated.report.id, supplement.report.id);
  assert.deepEqual(repeated.report.decisions.filter(({ taskId }) => taskId !== laterEditedTask.id), supplement.report.decisions);
  assert.equal((await submittedRetained(adminSession)).find(({ taskId }) => taskId === laterEditedTask.id)?.message, lastNote);
  assert.equal((await readHierarchy(supervisor.session)).reportFollowUpPending, undefined);
  console.log('PASS: Same-day Supervisor report follow-ups for new Admin assignments, required progress, and immutable replays.');
  await progress(lateReportTask, supervisor, 'COMPLETED', 'Done after the earlier report').expect(201);
  assert.equal((await readHierarchy(supervisor.session)).reportFollowUpPending, true);
  await review('report', supervisor.session, supplementRequest).expect(200);
  assert.equal((await request('get', `/tasks/${lateReportTask.id}`, adminSession).expect(200)).body.status, 'IN_PROGRESS');
  await review('report', supervisor.session, { localDate, requestKey: randomUUID() }).expect(200);
  assert.equal((await request('get', `/tasks/${lateReportTask.id}`, adminSession).expect(200)).body.status, 'COMPLETED');
  assert.equal((await readHierarchy(supervisor.session)).reportFollowUpPending, undefined);
  console.log('PASS: Retained supervisor updates stay private through save and replay and publish on initial or follow-up submission.');

  const reworkSupervisor = await createPerson(
    'same-day-supervisor',
    'SUPERVISOR',
  );
  const reworkEmployee = await createPerson('same-day-employee');
  const reworkCoworker = await createPerson('same-day-coworker');
  const reworkTask = await createTask(
    'Supervisor returns the same task twice on one day',
    [reworkEmployee, reworkCoworker],
    reworkSupervisor.session,
  );
  const lockedTask = await createTask(
    'Other task stays locked after daily submission',
    [reworkEmployee],
    reworkSupervisor.session,
  );
  await upload(
    reworkTask,
    reworkEmployee,
    'Original completed evidence',
  ).expect(201);
  await progress(
    reworkTask,
    reworkCoworker,
    'PROGRESS',
    'Coworker original',
  ).expect(201);
  await progress(lockedTask, reworkEmployee, 'PROGRESS', 'Other original').expect(
    201,
  );
  const frozenReceipt = (await submit(reworkEmployee, localDate)).receipt;
  const frozenCoworkerDay = await submit(reworkCoworker, localDate);
  assert.deepEqual(
    new Set(frozenReceipt.eligibleTaskIds),
    new Set([reworkTask.id, lockedTask.id]),
  );
  const readReworkDay = () =>
    readHierarchy(reworkSupervisor.session, { date: localDate });
  const initialCycles = await readReworkDay();
  const originalCycle = itemFor(initialCycles, reworkTask, reworkEmployee);
  const coworkerCycle = itemFor(initialCycles, reworkTask, reworkCoworker);
  const lockedCycle = itemFor(initialCycles, lockedTask, reworkEmployee);
  const [originalEvidence, coworkerEvidenceBefore, lockedEvidenceBefore] =
    await Promise.all(
      [originalCycle, coworkerCycle, lockedCycle].map(({ assignmentId }) =>
        evidence(assignmentId),
      ),
    );

  let priorCycle = originalCycle;
  for (const [kind, note] of [
    ['PROGRESS', 'Fresh Working after first Supervisor rejection'],
    ['COMPLETED', 'Fresh Done after second Supervisor rejection'],
  ]) {
    const remark = `Return ${kind} evidence to the Employee`;
    await review('rejections', reworkSupervisor.session, {
      ...version(priorCycle),
      requestKey: randomUUID(),
      remark,
    }).expect(200);
    const paused = await daily(reworkEmployee);
    assert.equal(paused.status, 'SUBMITTED');
    assert.deepEqual(paused.receipt, frozenReceipt);
    assert.deepEqual(paused.reworkTaskIds, [reworkTask.id]);
    assert.equal(paused.canSubmit, false);
    assert.equal(paused.updatedTaskCount, 0);
    const beforeFresh = await request(
      'post',
      `${dailyPath}/submit`,
      reworkEmployee.session,
    )
      .send({ localDate })
      .expect(409);
    assert.deepEqual(beforeFresh.body.receipt, frozenReceipt);
    await progress(
      lockedTask,
      reworkEmployee,
      kind,
      'Unrelated same-day change',
    ).expect(409);
    await progress(
      reworkTask,
      reworkCoworker,
      kind,
      'Coworker same-day change',
    ).expect(409);

    if (kind === 'COMPLETED') {
      await upload(reworkTask, reworkEmployee, note).expect(201);
      const active = await request('get', '/tasks', reworkEmployee.session)
        .query({ employeeTab: 'active', page: 1, perPage: 25 })
        .expect(200);
      const pending = active.body.items.find(
        ({ id }) => id === reworkTask.id,
      );
      assert.equal(pending?.awaitingDailySubmission, true);
    } else {
      await progress(reworkTask, reworkEmployee, kind, note).expect(201);
    }
    const ready = await daily(reworkEmployee);
    assert.equal(ready.status, 'SUBMITTED');
    assert.deepEqual(ready.receipt, frozenReceipt);
    assert.deepEqual(ready.reworkTaskIds, [reworkTask.id]);
    assert.equal(ready.canSubmit, true);
    const savedUpdate = ready.latestUpdates.find(
      ({ taskId }) => taskId === reworkTask.id,
    );
    assert.equal(savedUpdate.note, note);
    assert.equal(savedUpdate.status, kind);
    const unpublished = await readReworkDay();
    const returnedCycle = unpublished.items.find(
      ({ id }) => id === priorCycle.id,
    );
    assert.equal(returnedCycle.stage, 'EMPLOYEE_REWORK');
    assert.ok(returnedCycle.events.some(({ message }) => message === remark));
    assert.ok(
      !unpublished.items.some(
        ({ progressUpdateId }) => progressUpdateId === savedUpdate.updateId,
      ),
    );

    const [published, repeated] = await Promise.all([
      submit(reworkEmployee, localDate),
      submit(reworkEmployee, localDate),
    ]);
    assert.deepEqual(repeated, published);
    assert.equal(published.status, 'SUBMITTED');
    assert.deepEqual(published.receipt, frozenReceipt);
    assert.equal(published.canSubmit, false);
    assert.deepEqual(published.reworkTaskIds ?? [], []);
    assert.deepEqual(await daily(reworkEmployee, localDate), published);
    const cycles = await readReworkDay();
    const publishedCycles = cycles.items.filter(
      ({ progressUpdateId }) => progressUpdateId === savedUpdate.updateId,
    );
    assert.equal(publishedCycles.length, 1);
    const [freshCycle] = publishedCycles;
    assert.notEqual(freshCycle.id, priorCycle.id);
    assert.equal(freshCycle.assignmentId, originalCycle.assignmentId);
    assert.equal(freshCycle.employeeUserId, reworkEmployee.session.id);
    assert.equal(freshCycle.stage, 'SUPERVISOR_REVIEW');
    assert.equal(freshCycle.note, note);
    assert.equal(freshCycle.progressKind, kind);
    assert.equal(
      await eventCount(freshCycle.id, 'EMPLOYEE_UPDATE_RECEIVED'),
      1,
    );
    assert.equal(await eventCount(priorCycle.id, 'SUPERVISOR_REJECTED'), 1);
    await progress(
      reworkTask,
      reworkEmployee,
      'PROGRESS',
      'Locked again after re-submission',
    ).expect(409);
    priorCycle = freshCycle;
  }

  const allEvidence = await evidence(originalCycle.assignmentId);
  assert.equal(allEvidence.length, originalEvidence.length + 2);
  assert.deepEqual(
    allEvidence.slice(0, originalEvidence.length),
    originalEvidence,
  );
  assert.deepEqual(
    await evidence(coworkerCycle.assignmentId),
    coworkerEvidenceBefore,
  );
  assert.deepEqual(
    await evidence(lockedCycle.assignmentId),
    lockedEvidenceBefore,
  );
  assert.deepEqual(await daily(reworkCoworker), frozenCoworkerDay);
  const reworkCycles = await readReworkDay();
  assert.deepEqual(
    itemFor(reworkCycles, reworkTask, reworkCoworker),
    coworkerCycle,
  );
  assert.deepEqual(
    itemFor(reworkCycles, lockedTask, reworkEmployee),
    lockedCycle,
  );
  for (const cycle of [originalCycle, priorCycle]) {
    const response = await readPhoto(cycle, reworkSupervisor.session).expect(
      200,
    );
    assert.deepEqual(response.body, photo);
  }

  const lateRecipient = await createPerson('late-forward-recipient');
  const forwardToLateRecipient = async (title) => {
    const task = await createTask(title, [reworkSupervisor]);
    const { body } = await request(
      'post',
      `/tasks/${task.id}/forward`,
      reworkSupervisor.session,
    )
      .send({ employeeId: lateRecipient.id })
      .expect(200);
    assert.equal(body.added, true);
    assert.deepEqual(body.task.assignedEmployeeIds, [lateRecipient.id]);
    return task;
  };

  const originalForward = await forwardToLateRecipient(
    'Forward before receipt',
  );
  await progress(
    originalForward,
    lateRecipient,
    'PROGRESS',
    'Original update',
  ).expect(201);
  const originalDay = await submit(lateRecipient, localDate);
  assert.deepEqual(originalDay.receipt.eligibleTaskIds, [originalForward.id]);
  assert.equal(originalDay.receipt.eligibleTaskCount, 1);
  assert.equal(originalDay.receipt.updatedTaskCount, 1);

  const lateWorking = await forwardToLateRecipient('Late forward worked on');
  const lateDone = await forwardToLateRecipient('Late forward completed');
  const lateDirect = await createTask('Ordinary assignment after receipt', [
    lateRecipient,
  ]);
  const lateSupervisorAssignment = await createTask(
    'Supervisor assignment without forwarding after receipt',
    [lateRecipient],
    reworkSupervisor.session,
  );
  const openLate = await daily(lateRecipient);
  assert.equal(openLate.status, 'SUBMITTED');
  assert.deepEqual(openLate.receipt, originalDay.receipt);
  assert.deepEqual(
    new Set(openLate.lateForwardedTaskIds),
    new Set([lateWorking.id, lateDone.id]),
  );
  assert.equal(openLate.eligibleTaskCount, 2);
  assert.equal(openLate.updatedTaskCount, 0);
  assert.equal(openLate.canSubmit, false);
  for (const locked of [
    originalForward,
    lateDirect,
    lateSupervisorAssignment,
  ]) {
    await progress(
      locked,
      lateRecipient,
      'PROGRESS',
      'Still locked today',
    ).expect(409);
  }
  await progress(
    lateWorking,
    reworkCoworker,
    'PROGRESS',
    'Not my assignment',
  ).expect(404);
  await request(
    'get',
    dailyPath,
    lateRecipient.session,
    otherCompany.id,
  ).expect(403);

  await progress(
    lateWorking,
    lateRecipient,
    'PROGRESS',
    'Late Working update',
  ).expect(201);
  const incomplete = await request(
    'post',
    `${dailyPath}/submit`,
    lateRecipient.session,
  )
    .send({ localDate })
    .expect(409);
  assert.equal(incomplete.body.updatedTaskCount, 1);
  assert.deepEqual(incomplete.body.receipt, originalDay.receipt);
  await upload(lateDone, lateRecipient, 'Late Done update').expect(201);
  const readyLate = await daily(lateRecipient);
  assert.equal(readyLate.updatedTaskCount, 2);
  assert.equal(readyLate.canSubmit, true);
  const lateActive = await request('get', '/tasks', lateRecipient.session)
    .query({ employeeTab: 'active', page: 1, perPage: 25 })
    .expect(200);
  const unsentDone = lateActive.body.items.find(({ id }) => id === lateDone.id);
  assert.equal(unsentDone?.awaitingDailySubmission, true);

  await request('post', `${dailyPath}/submit`, lateRecipient.session)
    .send({ localDate: yesterday })
    .expect(409);
  const draftsHidden = await readReworkDay();
  assert.equal(itemFor(draftsHidden, lateWorking, lateRecipient), undefined);
  assert.equal(itemFor(draftsHidden, lateDone, lateRecipient), undefined);
  const [lateSubmitted, lateReplay] = await Promise.all([
    submit(lateRecipient, localDate),
    submit(lateRecipient, localDate),
  ]);
  assert.deepEqual(lateReplay, lateSubmitted);
  assert.deepEqual(lateSubmitted.receipt, originalDay.receipt);
  assert.equal(lateSubmitted.status, 'SUBMITTED');
  assert.equal(lateSubmitted.eligibleTaskCount, 1);
  assert.equal(lateSubmitted.updatedTaskCount, 1);
  assert.equal(lateSubmitted.canSubmit, false);
  assert.deepEqual(lateSubmitted.lateForwardedTaskIds ?? [], []);

  const latePublished = await readReworkDay();
  const otherSupervisorView = await readHierarchy(supervisor.session);
  for (const [task, kind, note] of [
    [lateWorking, 'PROGRESS', 'Late Working update'],
    [lateDone, 'COMPLETED', 'Late Done update'],
  ]) {
    const matching = latePublished.items.filter(
      ({ taskId }) => taskId === task.id,
    );
    assert.equal(matching.length, 1);
    const [item] = matching;
    assert.equal(item.assignmentId, (await assignment(task, lateRecipient)).id);
    assert.equal(item.employeeUserId, lateRecipient.session.id);
    assert.equal(item.stage, 'SUPERVISOR_REVIEW');
    assert.equal(item.progressKind, kind);
    assert.equal(item.note, note);
    assert.equal(await eventCount(item.id, 'EMPLOYEE_UPDATE_RECEIVED'), 1);
    assert.equal(itemFor(otherSupervisorView, task, lateRecipient), undefined);
    await progress(
      task,
      lateRecipient,
      'PROGRESS',
      'Already published today',
    ).expect(409);
  }

  const taskPath = (task) => `/tasks/${task.id}`;
  const noticesPath = '/task-deletion-notifications';
  const assignedToSupervisor = await createTask('Assigned without forwarding', [reworkSupervisor]);
  assert.equal((await request('get', taskPath(assignedToSupervisor), reworkSupervisor.session).expect(200)).body.canDelete, false);
  await request('delete', taskPath(assignedToSupervisor), reworkSupervisor.session).expect(404);
  assert.equal((await request('get', taskPath(lateWorking), supervisor.session).expect(200)).body.canDelete, false);
  await request('delete', taskPath(lateWorking), supervisor.session).expect(404);
  await request('delete', taskPath(lateWorking), lateRecipient.session).expect(403);
  await request('delete', taskPath(lateWorking), foreignAdmin, company.id).expect(403);
  const ownTaskList = await request('get', '/tasks', reworkSupervisor.session)
    .query({ work: 'mine', page: 1, perPage: 25, search: 'Late forward worked on' })
    .expect(200);
  assert.equal(ownTaskList.body.items.find(({ id }) => id === lateWorking.id)?.canDelete, true);

  const [workingItem] = latePublished.items.filter(({ taskId }) => taskId === lateWorking.id);
  const progressBeforeDeletion = await evidence(workingItem.assignmentId);
  await request('delete', taskPath(lateWorking), reworkSupervisor.session).expect(204);
  await request('delete', taskPath(lateWorking), reworkSupervisor.session).expect(404);
  await request('get', taskPath(lateWorking)).expect(404);
  await request('get', taskPath(lateWorking), lateRecipient.session).expect(404);
  await progress(lateWorking, lateRecipient, 'PROGRESS', 'Deleted task').expect(404);
  assert.equal(itemFor(await readReworkDay(), lateWorking, lateRecipient), undefined);
  assert.equal(await assignment(lateWorking, lateRecipient), undefined);
  assert.deepEqual(await evidence(workingItem.assignmentId), progressBeforeDeletion);
  assert.equal(await eventCount(workingItem.id, 'EMPLOYEE_UPDATE_RECEIVED'), 1);
  assert.deepEqual((await daily(lateRecipient)).receipt, originalDay.receipt);
  const [deleted] = await upgraded.query(
    'SELECT deleted_at, deleted_by_user_id FROM public.tasks WHERE company_id = $1 AND id = $2',
    [company.id, lateWorking.id],
  );
  assert.ok(deleted.deleted_at);
  assert.equal(deleted.deleted_by_user_id, reworkSupervisor.session.id);

  const recipientNotices = await request('get', noticesPath, lateRecipient.session).expect(200);
  assert.equal(recipientNotices.body.unread, 1);
  assert.match(recipientNotices.headers['cache-control'], /no-store/);
  const [notice] = recipientNotices.body.previews;
  assert.equal(notice.taskTitle, lateWorking.title);
  assert.equal(notice.actorRole, 'SUPERVISOR');
  assert.equal(notice.companyId, company.id);
  await request('patch', `${noticesPath}/${notice.id}/read`, reworkCoworker.session).expect(404);
  await request('patch', `${noticesPath}/${notice.id}/read`, lateRecipient.session, otherCompany.id).expect(403);
  for (let attempt = 0; attempt < 2; attempt++)
    await request('patch', `${noticesPath}/${notice.id}/read`, lateRecipient.session).expect(200);
  assert.deepEqual((await request('get', noticesPath, lateRecipient.session).expect(200)).body, { unread: 0, previews: [] });

  assert.equal((await request('get', taskPath(lateSupervisorAssignment), reworkSupervisor.session).expect(200)).body.canDelete, true);
  await request('delete', taskPath(lateSupervisorAssignment), reworkSupervisor.session).expect(204);
  const laterAssigned = await createTask('Assigned by Supervisor through task edit', [reworkCoworker]);
  assert.equal((await request('get', taskPath(laterAssigned), reworkSupervisor.session).expect(200)).body.canDelete, false);
  await request('patch', taskPath(laterAssigned), reworkSupervisor.session).send({
    title: laterAssigned.title,
    departmentId: department.id,
    assignedEmployeeIds: [reworkCoworker.id, lateRecipient.id],
  }).expect(200);
  assert.equal((await request('get', taskPath(laterAssigned), reworkSupervisor.session).expect(200)).body.canDelete, true);
  await request('delete', taskPath(laterAssigned), reworkSupervisor.session).expect(204);
  const adminDeleted = await forwardToLateRecipient('Admin deletes forwarded work');
  assert.equal((await request('get', taskPath(adminDeleted)).expect(200)).body.canDelete, true);
  await request('delete', taskPath(adminDeleted)).expect(204);
  for (const session of [reworkSupervisor.session, lateRecipient.session]) {
    const { body } = await request('get', noticesPath, session).expect(200);
    assert.ok(body.previews.some(({ taskTitle, actorRole }) => taskTitle === adminDeleted.title && actorRole === 'ADMIN'));
  }
  assert.deepEqual((await request('get', noticesPath, reworkCoworker.session).expect(200)).body, { unread: 0, previews: [] });

  await upgraded.query(
    `UPDATE public.company_memberships SET is_active = false WHERE company_id = $1 AND user_id = $2`,
    [company.id, supervisor.session.id],
  );
  await request('get', hierarchyPath, supervisor.session).expect(403);

  console.log(
    'PASS: Hierarchy visibility, immutable evidence, same-day Supervisor rework, late-forwarded Employee updates, bulk rejections, and Supervisor report handoff and follow-up.',
  );
  return {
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
    firstRejection: firstRejection.remark,
    adminRemark,
    forwardedRemark,
    directRemark: directReject.remark,
    optionalMessage: optional.message,
    photo,
  };
};
