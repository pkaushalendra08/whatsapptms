'use strict';

const assert = require('node:assert/strict');

module.exports = async function verifyTaskForwarding({
  call,
  adminSession,
  login,
  loginPassword,
  company,
  otherCompany,
  floor,
  stock,
  accountsA,
  storeLeads,
  upgraded,
}) {
  const [first, second] = storeLeads;
  const request = (
    method,
    path,
    session = adminSession,
    companyId = company.id,
  ) => call(method, path, session, companyId);
  const taskPath = (task) => `/tasks/${task.id}`;
  const candidates = (task, name, session = first.session) =>
    request('get', `${taskPath(task)}/forward-candidates`, session).query({
      q: name,
    });
  const forward = (task, employeeId, session = first.session) =>
    request('post', `${taskPath(task)}/forward`, session).send({ employeeId });
  const draft = (title, assignedEmployeeIds, departmentId = floor.id) => ({
    title,
    description: 'Forwarding integration test',
    dueDate: '2030-02-22',
    targetQuantity: 20,
    quantityUnit: 'items',
    assignedEmployeeIds,
    departmentId,
  });
  const create = async (body, companyId = company.id) =>
    (
      await request('post', '/tasks', adminSession, companyId)
        .send(body)
        .expect(201)
    ).body;
  const detail = async (task, session = adminSession) =>
    (await request('get', taskPath(task), session).expect(200)).body;
  const edit = (task, body) => request('patch', taskPath(task)).send(body);
  const progress = async (task, session, action, details = {}) =>
    (
      await request('post', `${taskPath(task)}/progress`, session)
        .send({ action, ...details })
        .expect(201)
    ).body;
  const createEmployee = async (
    label,
    departmentId = floor.id,
    companyId = company.id,
  ) => {
    const email = `task-forwarding-${label.toLowerCase()}@tms.invalid`;
    const employee = (
      await request('post', '/employees', adminSession, companyId)
        .send({
          name: `Forwarding Fixture ${label}`,
          roles: ['EMPLOYEE'],
          loginEnabled: true,
          loginEmail: email,
          password: loginPassword,
          organizationDepartmentIds: [departmentId],
        })
        .expect(201)
    ).body;
    return { ...employee, email };
  };
  const parentRow = async (task) =>
    (
      await upgraded.query(
        'SELECT * FROM public.tasks WHERE company_id = $1 AND id = $2',
        [company.id, task.id],
      )
    )[0];
  const assignments = (task) =>
    upgraded.query(
      `SELECT *, started_at = assigned_at AS started_on_assignment
       FROM public.task_assignments WHERE company_id = $1 AND task_id = $2 ORDER BY id`,
      [company.id, task.id],
    );
  const historyRows = (task) =>
    upgraded.query(
      `SELECT * FROM public.task_assignment_history WHERE company_id = $1 AND task_id = $2
       ORDER BY occurred_at, id`,
      [company.id, task.id],
    );
  const evidence = (assignmentId) =>
    upgraded.query(
      `SELECT * FROM public.task_progress_updates WHERE company_id = $1 AND assignment_id = $2
       ORDER BY recorded_at, id`,
      [company.id, assignmentId],
    );
  const taskCount = async () =>
    (
      await upgraded.query(
        'SELECT count(*)::int AS count FROM public.tasks WHERE company_id = $1',
        [company.id],
      )
    )[0].count;
  const expectFlags = (task, canForward, forwardedByMe) => {
    assert.equal(task.canForward, canForward);
    assert.equal(task.forwardedByMe, forwardedByMe);
  };
  const expectNoFlags = (task) => {
    assert.equal(Object.hasOwn(task, 'canForward'), false);
    assert.equal(Object.hasOwn(task, 'forwardedByMe'), false);
  };
  const expectAutoStarted = async (assignment) => {
    assert.equal(assignment.status, 'IN_PROGRESS');
    assert.equal(assignment.started_on_assignment, true);
    assert.equal(assignment.completed_at, null);
    assert.deepEqual(await evidence(assignment.id), []);
  };

  const alice = await createEmployee('Alice');
  const bob = await createEmployee('Bob');
  const cara = await createEmployee('Cara');
  const otherDepartment = await createEmployee('Stock', stock.id);
  const foreign = await createEmployee(
    'Foreign',
    accountsA.id,
    otherCompany.id,
  );
  const inactiveEmployee = await createEmployee('Inactive-Employee');
  const inactiveMembership = await createEmployee('Inactive-Membership');
  const inactiveAccount = await createEmployee('Inactive-Account');
  const aliceSession = await login(alice.email);
  const bobSession = await login(bob.email);
  await upgraded.query(
    'UPDATE public.employees SET is_active = false WHERE id = $1',
    [inactiveEmployee.id],
  );
  await upgraded.query(
    'UPDATE public.company_memberships SET is_active = false WHERE company_id = $1 AND employee_id = $2',
    [company.id, inactiveMembership.id],
  );
  await upgraded.query(
    'UPDATE public.users SET is_active = false WHERE email = $1',
    [inactiveAccount.email],
  );

  const originalDraft = draft('Forwarding independent assignments', [
    first.leader.id,
  ]);
  const task = await create(originalDraft);
  const supervisorView = await detail(task, first.session);
  assert.equal(task.status, 'IN_PROGRESS');
  assert.equal(supervisorView.status, 'IN_PROGRESS');
  assert.equal(supervisorView.latestSupervisorProgress, null);
  expectFlags(supervisorView, true, false);
  expectNoFlags(await detail(task));
  const initialCandidates = await candidates(
    task,
    '  fOrWaRdInG fIxTuRe  ',
  ).expect(200);
  assert.equal(initialCandidates.headers['cache-control'], 'private, no-store');
  assert.deepEqual(initialCandidates.body, {
    items: [alice, bob, cara].map(({ id, name }) => ({ employeeId: id, name })),
    hasMore: false,
  });
  assert.deepEqual((await candidates(task, 'LIC').expect(200)).body.items, [
    { employeeId: alice.id, name: alice.name },
  ]);
  const browse = await candidates(task).expect(200);
  assert.equal(browse.headers['cache-control'], 'private, no-store');
  const browseIds = new Set(
    browse.body.items.map(({ employeeId }) => employeeId),
  );
  for (const { id } of [alice, bob, cara]) assert.ok(browseIds.has(id));
  for (const { id } of [
    otherDepartment,
    foreign,
    inactiveEmployee,
    inactiveMembership,
    inactiveAccount,
    first.leader,
    second.leader,
  ]) {
    assert.ok(!browseIds.has(id));
  }
  await candidates(task, '  ').expect(200, browse.body);
  await candidates(task, 'x'.repeat(81)).expect(400);
  await forward(task, 'invalid-uuid').expect(400);
  await request('post', `${taskPath(task)}/forward`, first.session)
    .send({})
    .expect(400);
  for (const session of [adminSession, aliceSession]) {
    await candidates(task, 'alice', session).expect(403);
    await candidates(task, undefined, session).expect(403);
    await forward(task, alice.id, session).expect(403);
  }
  await candidates(task, 'alice', { bearer: '' }).expect(401);
  await candidates(task, undefined, { bearer: '' }).expect(401);
  await forward(task, alice.id, { bearer: '' }).expect(401);
  for (const { id } of [
    otherDepartment,
    foreign,
    inactiveEmployee,
    inactiveMembership,
    inactiveAccount,
    second.leader,
  ]) {
    await forward(task, id).expect(409);
  }

  const teamTask = await create(
    draft('Forwarding team-visible only', [alice.id]),
  );
  const [adminEmployeeAssignment] = await assignments(teamTask);
  await expectAutoStarted(adminEmployeeAssignment);
  assert.equal(teamTask.status, 'IN_PROGRESS');
  assert.equal((await detail(teamTask, aliceSession)).status, 'IN_PROGRESS');
  assert.deepEqual(
    (await parentRow(teamTask)).started_at,
    adminEmployeeAssignment.assigned_at,
  );
  expectFlags(await detail(teamTask, first.session), false, false);
  await candidates(teamTask, 'bob').expect(404);
  await forward(teamTask, bob.id).expect(404);
  const foreignTask = await create(
    draft('Forwarding outside company', [foreign.id], accountsA.id),
    otherCompany.id,
  );
  await candidates(foreignTask, 'alice').expect(404);
  await candidates(foreignTask).expect(404);
  await forward(foreignTask, alice.id).expect(404);

  const invalidSource = await create(
    draft('Forwarding invalid provenance', [first.leader.id]),
  );
  await upgraded.query(
    `UPDATE public.task_assignments a SET assigned_by_user_id = m.user_id
     FROM public.company_memberships m
     WHERE a.company_id = $1 AND a.task_id = $2 AND m.company_id = a.company_id AND m.employee_id = $3`,
    [company.id, invalidSource.id, second.leader.id],
  );
  expectFlags(await detail(invalidSource, first.session), false, false);
  await candidates(invalidSource, 'alice').expect(404);
  await forward(invalidSource, alice.id).expect(404);

  const outsideDepartment = await create(
    draft('Forwarding outside managed department', [first.leader.id]),
  );
  await upgraded.query(
    'UPDATE public.tasks SET department_id = $3 WHERE company_id = $1 AND id = $2',
    [company.id, outsideDepartment.id, stock.id],
  );
  expectFlags(await detail(outsideDepartment, first.session), false, false);
  await candidates(outsideDepartment, 'alice').expect(404);
  await forward(outsideDepartment, alice.id).expect(404);

  const unplaced = await create(
    draft('Forwarding requires placement', [first.leader.id], null),
  );
  expectFlags(await detail(unplaced, first.session), false, false);
  await candidates(unplaced, 'alice').expect(409);
  await forward(unplaced, alice.id).expect(409);

  const knownTaskCount = await taskCount();
  await edit(task, {
    ...originalDraft,
    assignedEmployeeIds: [first.leader.id, bob.id],
  }).expect(200);
  await progress(task, first.session, 'PROGRESS', {
    note: 'Earlier Supervisor work',
  });
  const { latestSupervisorProgress } = await progress(
    task,
    first.session,
    'PROGRESS',
    { note: 'Supervisor work before handoff' },
  );
  assert.equal(latestSupervisorProgress.status, 'PROGRESS');
  assert.equal(latestSupervisorProgress.note, 'Supervisor work before handoff');
  assert.equal(latestSupervisorProgress.hasPhoto, false);
  const parentBeforeForward = await parentRow(task);
  const originalRows = await assignments(task);
  const source = originalRows.find(
    ({ employee_id }) => employee_id === first.leader.id,
  );
  const coAssignee = originalRows.find(
    ({ employee_id }) => employee_id === bob.id,
  );
  const previousHistory = await historyRows(task);
  const previousEvidence = await evidence(source.id);
  assert.equal(latestSupervisorProgress.updateId, previousEvidence.at(-1).id);
  assert.equal(
    new Date(latestSupervisorProgress.recordedAt).toISOString(),
    previousEvidence.at(-1).recorded_at.toISOString(),
  );
  const forwarded = (await forward(task, alice.id).expect(200)).body;
  assert.equal(forwarded.added, true);
  assert.equal(forwarded.task.id, task.id);
  assert.equal(forwarded.task.status, 'IN_PROGRESS');
  assert.deepEqual(
    forwarded.task.latestSupervisorProgress,
    latestSupervisorProgress,
  );
  expectFlags(forwarded.task, false, true);

  const rows = await assignments(task);
  const retired = rows.find(({ id }) => id === source.id);
  const recipient = rows.find(({ employee_id }) => employee_id === alice.id);
  const expectedForwarding = [
    { assignmentId: recipient.id, employeeId: alice.id, name: alice.name },
  ];
  assert.deepEqual(forwarded.task.forwardedAssignments, expectedForwarding);
  assert.ok(retired.unassigned_at);
  assert.equal(retired.status, source.status);
  assert.deepEqual(retired.started_at, source.started_at);
  assert.deepEqual(await evidence(source.id), previousEvidence);
  assert.deepEqual(
    rows.find(({ id }) => id === coAssignee.id),
    coAssignee,
  );
  await expectAutoStarted(recipient);
  assert.deepEqual(
    (await parentRow(task)).started_at,
    parentBeforeForward.started_at,
  );
  assert.equal(await taskCount(), knownTaskCount);

  const sourceMembership = (
    await upgraded.query(
      'SELECT user_id FROM public.company_memberships WHERE company_id = $1 AND employee_id = $2',
      [company.id, first.leader.id],
    )
  )[0];
  assert.equal(recipient.assigned_by_user_id, sourceMembership.user_id);
  const afterHistory = await historyRows(task);
  assert.deepEqual(afterHistory.slice(0, -1), previousHistory);
  const forwardEvent = afterHistory.at(-1);
  assert.equal(forwardEvent.action, 'CHANGED');
  assert.equal(forwardEvent.actor_user_id, sourceMembership.user_id);
  assert.equal(forwardEvent.department_id, floor.id);
  assert.ok(
    forwardEvent.previous_assignees.some(({ id }) => id === first.leader.id),
  );
  assert.ok(
    !forwardEvent.new_assignees.some(({ id }) => id === first.leader.id),
  );
  assert.deepEqual(
    forwardEvent.new_assignees.find(({ id }) => id === alice.id).forwarding,
    {
      assignmentId: recipient.id,
      sourceAssignmentId: source.id,
    },
  );

  assert.equal((await forward(task, alice.id).expect(200)).body.added, false);
  await forward(task, cara.id).expect(404);
  await candidates(task, '').expect(404);
  assert.deepEqual(await assignments(task), rows);
  assert.deepEqual(await historyRows(task), afterHistory);
  const aliceView = await detail(task, aliceSession);
  assert.deepEqual(aliceView.assignedEmployeeIds, [alice.id]);
  assert.equal(aliceView.status, 'IN_PROGRESS');
  assert.equal(Object.hasOwn(aliceView, 'latestSupervisorProgress'), false);
  assert.equal(Object.hasOwn(aliceView, 'forwardedAssignments'), false);
  expectNoFlags(aliceView);
  const adminView = await detail(task);
  assert.equal(Object.hasOwn(adminView, 'latestSupervisorProgress'), false);
  assert.equal(adminView.isForwarded, true);
  assert.deepEqual(adminView.forwardedAssignments, expectedForwarding);
  const adminList = await request('get', '/tasks').query({
    search: task.title,
    page: 1,
  });
  assert.ok(
    adminList.body.items.some(
      ({ id, isForwarded }) => id === task.id && isForwarded,
    ),
  );
  const ownList = await request('get', '/tasks', first.session)
    .query({ work: 'mine', openOnly: 'true' })
    .expect(200);
  assert.ok(
    ownList.body.some(
      ({ id, forwardedByMe }) => id === task.id && forwardedByMe,
    ),
  );
  const teamList = await request('get', '/tasks', first.session)
    .query({ work: 'team' })
    .expect(200);
  assert.ok(!teamList.body.some(({ id }) => id === task.id));
  const supervisorHistory = await request(
    'get',
    taskPath(task) + '/assignment-history',
    first.session,
  ).expect(200);
  assert.ok(
    supervisorHistory.body.items.some(
      ({ actorId, newAssignees }) =>
        actorId === sourceMembership.user_id &&
        newAssignees.some(({ id }) => id === alice.id),
    ),
  );
  await edit(task, originalDraft).expect(409);
  for (const action of ['PROGRESS', 'COMPLETED']) {
    await request('post', taskPath(task) + '/progress', first.session)
      .send({ action, note: 'Supervisor after handoff' })
      .expect(404);
  }
  await request('post', taskPath(task) + '/progress', aliceSession)
    .send({ action: 'STARTED' })
    .expect(400);
  await request('get', '/tasks', aliceSession)
    .query({ status: 'PENDING' })
    .expect(400);
  await progress(task, aliceSession, 'PROGRESS', {
    quantityDone: 3,
    note: 'Working',
  });
  await progress(task, aliceSession, 'COMPLETED', {
    quantityDone: 20,
    note: 'Done',
  });
  assert.equal((await detail(task)).status, 'IN_PROGRESS');
  assert.equal((await detail(task, first.session)).status, 'IN_PROGRESS');
  const activePage = await request('get', '/tasks', first.session)
    .query({ search: task.title, page: 1, openOnly: 'true' })
    .expect(200);
  const forwardedListRow = activePage.body.items.find(
    ({ id }) => id === task.id,
  );
  assert.deepEqual(
    forwardedListRow.latestSupervisorProgress,
    latestSupervisorProgress,
  );
  assert.deepEqual(forwardedListRow.forwardedAssignments, expectedForwarding);
  await request('get', taskPath(task), second.session).expect(404);
  await progress(task, bobSession, 'COMPLETED', { note: 'Co-assignee done' });
  assert.equal((await detail(task)).status, 'IN_PROGRESS');
  await progress(teamTask, aliceSession, 'PROGRESS', { note: 'Working on the team task' });
  await request('post', '/tasks/daily-update/submit', aliceSession).send({}).expect(200);
  assert.equal((await detail(task, first.session)).status, 'IN_PROGRESS');
  await request('post', '/tasks/daily-update/submit', bobSession).send({}).expect(200);
  assert.equal((await detail(task)).status, 'COMPLETED');
  expectFlags(await detail(task, first.session), false, true);
  const doneList = await request('get', '/tasks', first.session)
    .query({ work: 'mine', status: 'COMPLETED' })
    .expect(200);
  assert.ok(doneList.body.some(({ id }) => id === task.id));
  const activeList = await request('get', '/tasks', first.session)
    .query({ work: 'mine', openOnly: 'true' })
    .expect(200);
  assert.ok(!activeList.body.some(({ id }) => id === task.id));

  const repeatTask = await create(
    draft('Concurrent duplicate handoff', [first.leader.id]),
  );
  const requests = await Promise.all([
    forward(repeatTask, alice.id).expect(200),
    forward(repeatTask, alice.id).expect(200),
  ]);
  assert.deepEqual(requests.map(({ body }) => body.added).sort(), [
    false,
    true,
  ]);
  assert.equal(
    (await assignments(repeatTask)).filter(
      ({ unassigned_at }) => !unassigned_at,
    ).length,
    1,
  );
  assert.equal((await historyRows(repeatTask)).length, 2);

  const competing = await create(
    draft('Concurrent handoffs to different recipients', [first.leader.id]),
  );
  const results = await Promise.all([
    forward(competing, alice.id),
    forward(competing, bob.id),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 404]);
  assert.equal(
    (await assignments(competing)).filter(({ unassigned_at }) => !unassigned_at)
      .length,
    1,
  );
  assert.equal((await historyRows(competing)).length, 2);
  console.log(
    'PASS: forwarding handoff, role-scoped history, completion rollup, company and department boundaries, and concurrent forwarding.',
  );
};
