'use strict';

const assert = require('node:assert/strict');

module.exports = async function verifyTaskHistory({
  call,
  adminSession,
  sharedSession,
  login,
  loginPassword,
  company,
  otherCompany,
  storeA,
  floor,
  storeB,
  stock,
  excluded,
  staff,
  storeLeads,
  runtime,
  upgraded,
}) {
  const request = (
    method,
    path,
    session = adminSession,
    companyId = company.id,
  ) => call(method, path, session, companyId);
  const supervisor = storeLeads[0].session;
  const rosterPerson = async (name, email) =>
    (
      await request('post', '/employees')
        .send({
          name,
          loginEnabled: !!email,
          loginEmail: email,
          password: email ? loginPassword : undefined,
          roles: ['EMPLOYEE'],
          organizationDepartmentIds: [floor.id],
        })
        .expect(201)
    ).body;
  const anchor = await rosterPerson(
    'History Anchor',
    'history-anchor@tms.invalid',
  );
  const backup = await rosterPerson('History Backup');
  const anchorSession = await login('history-anchor@tms.invalid');

  const draft = (assignedEmployeeIds) => ({
    title: 'Assignment history fixture',
    dueDate: '2030-01-07',

    departmentId: floor.id,
    assignedEmployeeIds,
  });
  const work = (
    await request('post', '/tasks')
      .send(draft([staff.id, anchor.id]))
      .expect(201)
  ).body;
  const task = '/tasks/' + work.id;
  const events = task + '/assignment-history';
  const updates = task + '/updates';
  const progress = task + '/progress';
  const items = async (path, session = adminSession) =>
    (await request('get', path, session).expect(200)).body.items;
  const change = (who, ids) =>
    request('patch', task, who).send(draft(ids)).expect(200);

  const first = (await items(events))[0];
  assert.equal(first.action, 'INITIAL');
  assert.equal(first.actorId, adminSession.id);
  assert.deepEqual(first.previousAssignees, []);
  assert.deepEqual(
    new Set(first.newAssignees.map(({ id }) => id)),
    new Set([staff.id, anchor.id]),
  );
  assert.deepEqual(
    [first.departmentName],
    ['Floor'],
  );
  assert.deepEqual(
    [work.creatorId, work.originalAssignerId, work.currentAssignerId],
    [adminSession.id, adminSession.id, adminSession.id],
  );
  assert.deepEqual(
    (await items(events, sharedSession))[0].newAssignees.map(({ id }) => id),
    [staff.id],
  );
  assert.deepEqual(await items(updates), []);
  await change(supervisor, [anchor.id, staff.id]);
  assert.equal((await items(events)).length, 1);
  for (let i = 0; i < 28; i++) {
    await request('post', progress, sharedSession)
      .send({ action: 'PROGRESS', note: 'Progress remark ' + i })
      .expect(201);
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ZcAAAAASUVORK5CYII=',
    'base64',
  );
  await request('post', progress, sharedSession)
    .field('action', 'COMPLETED')
    .field('note', 'Completion evidence')
    .attach('photo', png, { filename: 'history.png', contentType: 'image/png' })
    .expect(201);
  const [completion] = await items(updates, sharedSession);
  assert.ok(completion.hasPhoto);
  const photo = updates + '/' + completion.id + '/photo';
  assert.deepEqual(
    (await request('get', photo, sharedSession).expect(200)).body,
    png,
  );
  assert.deepEqual(await items(updates, anchorSession), []);
  await request('get', photo, anchorSession).expect(404);

  const reassigned = (await change(supervisor, [anchor.id, backup.id])).body;
  assert.equal(reassigned.creatorId, adminSession.id);
  assert.equal(reassigned.originalAssignerId, adminSession.id);
  const reassignEvent = (await items(events))[1];
  assert.equal(reassignEvent.action, 'CHANGED');
  assert.equal(reassignEvent.actorName, storeLeads[0].leader.name);
  assert.equal(reassigned.currentAssignerId, reassignEvent.actorId);
  assert.equal(reassigned.currentAssignerName, reassignEvent.actorName);
  assert.deepEqual(
    new Set(reassignEvent.previousAssignees.map(({ id }) => id)),
    new Set([staff.id, anchor.id]),
  );
  assert.deepEqual(
    new Set(reassignEvent.newAssignees.map(({ id }) => id)),
    new Set([anchor.id, backup.id]),
  );
  await request('get', events, sharedSession).expect(404);
  await request('get', updates, sharedSession).expect(404);
  await request('get', photo, sharedSession).expect(404);
  for (const viewer of [supervisor, adminSession]) {
    await request('get', photo, viewer).expect(404);
    assert.deepEqual(await items(updates, viewer), []);
  }
  assert.equal((await items(events, anchorSession)).length, 1);
  await request('get', events, adminSession, otherCompany.id).expect(404);
  await request('get', photo, sharedSession, otherCompany.id).expect(404);
  await request('get', updates + '?page=not-a-number').expect(400);
  await request('get', events + '?perPage=101').expect(400);

  for (let i = 0; i < 27; i++) {
    await change(
      adminSession,
      i % 2 === 0 ? [anchor.id, staff.id] : [anchor.id, backup.id],
    );
  }
  const stillOwn = await items(updates + '?perPage=100', sharedSession);
  assert.equal(stillOwn.length, 29);
  assert.ok(stillOwn.every(({ employeeId }) => employeeId === staff.id));
  assert.equal(stillOwn.filter(({ action }) => action === 'PROGRESS').length, 28);
  assert.ok(stillOwn.every(({ action }) => action !== 'STARTED'));
  assert.deepEqual(
    (await request('get', photo, sharedSession).expect(200)).body,
    png,
  );
  // Set tied timestamps with the isolated cluster owner. Restore the guard
  // before releasing the fixture transaction's table lock.
  await upgraded.transaction(async (manager) => {
    await manager.query(
      'ALTER TABLE public.task_assignment_history DISABLE TRIGGER task_assignment_history_append_only',
    );
    await manager.query(
      "UPDATE public.task_assignment_history SET occurred_at = '2026-01-01' WHERE company_id = $1 AND task_id = $2",
      [company.id, work.id],
    );
    await manager.query(
      'ALTER TABLE public.task_assignment_history ENABLE ALWAYS TRIGGER task_assignment_history_append_only',
    );
  });
  await upgraded.query(
    `UPDATE public.task_progress_updates p SET recorded_at = '2026-01-02'
     FROM public.task_assignments a WHERE a.company_id = $1 AND a.task_id = $2 AND p.company_id = a.company_id AND p.assignment_id = a.id`,
    [company.id, work.id],
  );
  for (const [endpoint, descending] of [
    [events, false],
    [updates, true],
  ]) {
    const viewer = endpoint === updates ? sharedSession : adminSession;
    const all = await items(endpoint + '?perPage=100', viewer);
    const received = [];
    for (let index = 1; index <= 3; index++) {
      const response = (
        await request('get', endpoint + '?pageSize=10&page=' + index, viewer).expect(
          200,
        )
      ).body;
      assert.deepEqual(
        [response.total, response.page, response.perPage, response.hasMore],
        [29, index, 10, index < 3],
      );
      received.push(...response.items.map(({ id }) => id));
    }
    const expected = all.map(({ id }) => id).sort();
    assert.deepEqual(received, descending ? expected.reverse() : expected);
    assert.equal(new Set(received).size, 29);
  }
  const foreign = (
    await request('post', '/tasks')
      .send(draft([anchor.id]))
      .expect(201)
  ).body;
  await request(
    'get',
    '/tasks/' + foreign.id + '/updates/' + completion.id + '/photo',
  ).expect(404);
  const moved = '/tasks/' + foreign.id;
  await request('post', moved + '/progress', anchorSession)
    .send({ action: 'PROGRESS', note: 'Before the reassignment.' })
    .expect(201);
  await request('post', progress, anchorSession)
    .send({ action: 'PROGRESS', note: 'Daily history check' }).expect(201);
  await request('post', '/tasks/daily-update/submit', anchorSession).send({}).expect(200);
  await request('patch', '/employees/' + anchor.id)
    .send({
      name: 'Renamed History Anchor',
      loginEnabled: true,
      loginEmail: 'history-anchor@tms.invalid',
      roles: ['EMPLOYEE'],
      organizationDepartmentIds: [floor.id],
    })
    .expect(200);
  await request('patch', moved)
    .send({
      ...draft([excluded.id]),

      departmentId: stock.id,
    })
    .expect(200);
  await request('post', '/employees')
    .send({
      name: 'Stock History Supervisor',
      loginEnabled: true,
      loginEmail: 'history-stock-supervisor@tms.invalid',
      password: loginPassword,
      roles: ['SUPERVISOR'],
      supervisorOrganizationDepartmentIds: [stock.id],
    })
    .expect(201);
  const newSupervisor = await login('history-stock-supervisor@tms.invalid');
  await request('get', moved, newSupervisor).expect(200);
  assert.deepEqual(await items(moved + '/updates', newSupervisor), []);
  assert.deepEqual(
    await items(moved + '/assignment-history', newSupervisor),
    [],
  );
  await request('get', moved + '/updates', supervisor).expect(404);
  assert.deepEqual(
    (await items(moved + '/updates')).map(({ employeeName }) => employeeName),
    ['History Anchor'],
  );
  const movedEvents = await items(moved + '/assignment-history');
  assert.equal(movedEvents.length, 2);
  assert.equal(movedEvents[0].newAssignees[0].name, 'History Anchor');
  const selectHistory = 'SELECT actor_name FROM public.task_assignment_history WHERE id = $1';
  const [record] = await runtime.query(selectHistory, [first.id]);
  assert.ok(record.actor_name);
  const appendOnly = {
    code: '42501',
    message: 'Task assignment history is append-only.',
  };
  await assert.rejects(
    runtime.query(
      "UPDATE public.task_assignment_history SET actor_name = 'Overwritten' WHERE id = $1",
      [first.id],
    ),
    appendOnly,
  );
  await assert.rejects(
    runtime.query('DELETE FROM public.task_assignment_history WHERE id = $1', [first.id]),
    appendOnly,
  );
  assert.deepEqual(await runtime.query(selectHistory, [first.id]), [record]);
  console.log(
    'PASS: append-only assignment history, provenance, tied-timestamp pagination, and reassigned progress and photo access.',
  );
};
