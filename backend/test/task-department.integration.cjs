'use strict';

const assert = require('node:assert/strict');

module.exports = async function verifyTaskDepartments({
  call,
  adminSession,
  sharedSession,
  storeLeads,
  company,
  otherCompany,
  unauthorized,
  storeA,
  storeB,
  siteA,
  siteB,
  floor,
  stock,
  accountsA,
  accountsB,
  staff,
  excluded,
  linked,
  upgraded,
}) {
  const requests = (
    method,
    path = '/tasks',
    session = adminSession,
    tenant = company,
  ) => call(method, path, session, tenant.id);
  const taskPath = (task) => '/tasks/' + task.id;
  const query = (path, filters) => path + '?' + new URLSearchParams(filters);
  const pair = (department) => ({
    departmentId: department.id,
  });
  const draft = (title, department, ...employeeIds) => ({
    title,
    dueDate: '2030-01-05',
    ...pair(department),
    assignedEmployeeIds: employeeIds,
  });
  const ids = (rows) => rows.map(({ id }) => id);
  const [first, second] = storeLeads;
  const returns = (
    await call(
      'post',
      `/companies/${company.id}/organization/subcategories/${storeA.id}/departments`,
    )
      .send({ name: 'Returns' })
      .expect(201)
  ).body;
  const returnsStaff = (
    await requests('post', '/employees')
      .send({
        name: 'Returns Employee',
        loginEnabled: false,
        organizationDepartmentIds: [returns.id],
      })
      .expect(201)
  ).body;
  const options = query('/tasks/assignees', pair(floor));
  for (const [session, expected] of [
    [adminSession, [staff.id, first.leader.id, second.leader.id]],
    [first.session, [staff.id]],
  ]) {
    const result = await requests('get', options, session).expect(200);
    assert.deepEqual(new Set(ids(result.body)), new Set(expected));
  }
  await requests('get', options, sharedSession).expect(403);
  await requests(
    'get',
    query('/tasks/assignees', pair(stock)),
    first.session,
  ).expect(403);
  await requests(
    'get',
    query('/tasks/assignees', pair(returns)),
    first.session,
  ).expect(403);
  for (const [tenant, badDraft] of [
    [company, draft('Wrong store', stock, staff.id)],
    [otherCompany, draft('Foreign store', floor, linked.employeeId)],
    [company, draft('Missing placement', floor, excluded.id)],
    [
      company,
      draft('Wrong department in same store', floor, returnsStaff.id),
    ],
    [
      otherCompany,
      draft('Wrong company employee record', accountsA, staff.id),
    ],
    [
      company,
      draft('Different store supervisor', stock, first.leader.id),
    ],
  ]) {
    await requests('post', '/tasks', adminSession, tenant)
      .send(badDraft)
      .expect(400);
  }
  await requests('post', '/tasks', sharedSession)
    .send(draft('Employee cannot assign', floor, staff.id))
    .expect(403);
  await requests('post', '/tasks', first.session)
    .send(
      draft('Supervisor cannot assign a lead', floor, second.leader.id),
    )
    .expect(400);
  await requests('post', '/tasks', first.session)
    .send(draft('Supervisor wrong store', stock, excluded.id))
    .expect(403);
  const create = async (data, session = adminSession, tenant = company) =>
    (await requests('post', '/tasks', session, tenant).send(data).expect(201))
      .body;
  const assignmentRows = (task) =>
    upgraded.query(
      `SELECT id, employee_id, status, assigned_at::text, started_at::text,
              completed_at::text, unassigned_at::text, updated_at::text
       FROM public.task_assignments WHERE company_id = $1 AND task_id = $2`,
      [company.id, task.id],
    );
  const parentStart = async (task) =>
    (
      await upgraded.query(
        'SELECT started_at::text FROM public.tasks WHERE company_id = $1 AND id = $2',
        [company.id, task.id],
      )
    )[0].started_at;
  const assertAutoStarted = (assignment) => {
    assert.equal(assignment.status, 'IN_PROGRESS');
    assert.ok(assignment.assigned_at);
    assert.equal(assignment.started_at, assignment.assigned_at);
    assert.equal(assignment.completed_at, null);
    assert.equal(assignment.unassigned_at, null);
  };
  const floorWork = draft(
    'Department fixture floor',
    floor,
    staff.id,
    first.leader.id,
  );
  const floorTask = await create(floorWork);
  const teamWork = draft('Department fixture team', floor, staff.id);
  const teamTask = await create(teamWork, first.session);
  const stockTask = await create(
    draft('Department fixture stock', stock, excluded.id),
  );
  const returnsTask = await create(
    draft('Department fixture returns', returns, returnsStaff.id),
  );
  const estateA = await create(
    draft('Department fixture site one', accountsA, linked.employeeId),
    adminSession,
    otherCompany,
  );
  const estateB = await create(
    draft('Department fixture site two', accountsB, linked.employeeId),
    adminSession,
    otherCompany,
  );
  assert.deepEqual(
    [floorTask.companyId, floorTask.departmentName],
    [company.id, 'Floor'],
  );
  assert.deepEqual(
    [estateA.companyId, estateA.departmentName],
    [otherCompany.id, 'Accounts'],
  );
  for (const task of [floorTask, teamTask]) {
    assert.equal(task.status, 'IN_PROGRESS');
    const assignments = await assignmentRows(task);
    assert.deepEqual(
      new Set(assignments.map(({ employee_id }) => employee_id)),
      new Set(task.assignedEmployeeIds),
    );
    const startedAt = await parentStart(task);
    for (const assignment of assignments) {
      assertAutoStarted(assignment);
      assert.equal(assignment.started_at, startedAt);
    }
    const updates = await requests('get', taskPath(task) + '/updates').expect(
      200,
    );
    assert.deepEqual(updates.body.items, []);
  }
  for (const { session } of storeLeads) {
    await requests('get', taskPath(floorTask), session).expect(200);
    await requests('get', taskPath(teamTask), session)
      .expect(200)
      .expect(({ body }) => assert.equal(body.status, 'IN_PROGRESS'));
    await requests('get', taskPath(stockTask), session).expect(404);
    await requests('get', taskPath(returnsTask), session).expect(404);
    assert.deepEqual(
      (
        await requests(
          'get',
          query('/tasks', pair(stock)),
          session,
        ).expect(200)
      ).body,
      [],
    );
  }
  const [firstScope] = await upgraded.query(
    `SELECT user_id FROM public.company_memberships WHERE company_id = $1 AND employee_id = $2`,
    [company.id, first.leader.id],
  );
  await upgraded.query(
    `DELETE FROM public.supervisor_departments
     WHERE company_id = $1 AND supervisor_user_id = $2 AND department_id = $3`,
    [company.id, firstScope.user_id, floor.id],
  );
  try {
    const ownTask = await requests('get', taskPath(floorTask), first.session).expect(200);
    assert.deepEqual(ownTask.body.assignedEmployeeIds, [first.leader.id]);
    assert.equal(ownTask.body.canManage, false);
    assert.equal(ownTask.body.status, 'IN_PROGRESS');
    await requests('get', taskPath(teamTask), first.session).expect(404);
    await requests('get', taskPath(stockTask), first.session).expect(404);
  } finally {
    await upgraded.query(
      `INSERT INTO public.supervisor_departments (company_id, supervisor_user_id, department_id, role)
       VALUES ($1, $2, $3, 'SUPERVISOR')`,
      [company.id, firstScope.user_id, floor.id],
    );
  }
  await requests('patch', taskPath(teamTask), first.session)
    .send(draft('Cannot move out of scope', stock, excluded.id))
    .expect(403);
  await requests('patch', taskPath(stockTask), first.session)
    .send(teamWork)
    .expect(404);
  await requests('patch', taskPath(teamTask))
    .send({ ...teamWork, departmentId: null })
    .expect(400);
  const { departmentId, ...legacyEdit } = teamWork;
  const unchanged = (
    await requests('patch', taskPath(teamTask)).send(legacyEdit).expect(200)
  ).body;
  assert.deepEqual(
    unchanged.departmentId,
    departmentId,
  );
  const teamProgress = taskPath(teamTask) + '/progress';
  const teamUpdates = taskPath(teamTask) + '/updates';
  await requests('post', teamProgress, sharedSession)
    .send({ action: 'PROGRESS', note: 'Team work in progress.', quantityDone: 2 })
    .expect(201);
  const [retained] = await assignmentRows(teamTask);
  const originalParentStart = await parentStart(teamTask);
  const originalProgress = (await requests('get', teamUpdates).expect(200)).body
    .items;
  assert.deepEqual(
    originalProgress.map(({ action, quantityDone }) => [action, quantityDone]),
    [['PROGRESS', 2]],
  );
  const expanded = (
    await requests('patch', taskPath(teamTask))
      .send(draft(teamWork.title, floor, staff.id, second.leader.id))
      .expect(200)
  ).body;
  assert.equal(expanded.status, 'IN_PROGRESS');
  const expandedAssignments = await assignmentRows(teamTask);
  assert.equal(expandedAssignments.length, 2);
  const added = expandedAssignments.find(
    ({ employee_id }) => employee_id === second.leader.id,
  );
  assertAutoStarted(added);
  assert.deepEqual(
    expandedAssignments.find(({ id }) => id === retained.id),
    retained,
  );
  assert.equal(await parentStart(teamTask), originalParentStart);
  assert.deepEqual(
    (await requests('get', teamUpdates).expect(200)).body.items,
    originalProgress,
  );

  const moved = (
    await requests('patch', taskPath(teamTask))
      .send(draft('Department fixture moved', stock, excluded.id))
      .expect(200)
  ).body;
  assert.deepEqual(
    [moved.departmentId, ...moved.assignedEmployeeIds],
    [stock.id, excluded.id],
  );
  assert.equal(moved.status, 'IN_PROGRESS');
  assert.equal(await parentStart(teamTask), originalParentStart);
  const movedAssignments = await assignmentRows(teamTask);
  assert.equal(movedAssignments.length, 3);
  assertAutoStarted(
    movedAssignments.find(({ employee_id }) => employee_id === excluded.id),
  );
  for (const prior of [retained, added]) {
    const removed = movedAssignments.find(({ id }) => id === prior.id);
    assert.ok(removed.unassigned_at);
    assert.deepEqual(
      {
        ...removed,
        unassigned_at: prior.unassigned_at,
        updated_at: prior.updated_at,
      },
      prior,
    );
  }
  assert.deepEqual(
    (await requests('get', teamUpdates).expect(200)).body.items,
    originalProgress,
  );
  await requests('get', taskPath(teamTask), first.session).expect(404);
  await requests('get', taskPath(stockTask), sharedSession).expect(404);
  await requests('get', taskPath(estateA), sharedSession).expect(404);
  await requests(
    'get',
    taskPath(floorTask),
    sharedSession,
    otherCompany,
  ).expect(404);
  await requests(
    'get',
    taskPath(floorTask),
    sharedSession,
    unauthorized,
  ).expect(403);
  for (const task of [estateA, estateB]) {
    const visible = (
      await requests('get', taskPath(task), sharedSession, otherCompany).expect(
        200,
      )
    ).body;
    assert.deepEqual(visible.assignedEmployeeIds, [linked.employeeId]);
  }

  const storeFilter = query('/tasks', {
    ...pair(stock),
    search: 'DEPARTMENT FIXTURE',
    status: 'IN_PROGRESS',
    assignee: excluded.id,
  });
  assert.deepEqual(ids((await requests('get', storeFilter).expect(200)).body), [
    stockTask.id,
    teamTask.id,
  ]);
  const siteFilter = query('/tasks', {
    departmentId: accountsB.id,
    search: 'department fixture',
  });
  assert.deepEqual(
    ids(
      (
        await requests('get', siteFilter, adminSession, otherCompany).expect(
          200,
        )
      ).body,
    ),
    [estateB.id],
  );
  const paged = query('/tasks', {
    departmentId: stock.id,
    page: '2',
    perPage: '1',
  });
  const page = (await requests('get', paged).expect(200)).body;
  assert.deepEqual(ids(page.items), [teamTask.id]);
  assert.equal(page.total, 2);

  const progress = taskPath(floorTask) + '/progress';
  const updates = taskPath(floorTask) + '/updates';
  await requests('post', progress, sharedSession)
    .send({ action: 'PROGRESS', note: 'Working on it' })
    .expect(201);
  const floorNotes = (await requests('get', updates, sharedSession).expect(200))
    .body.items;
  assert.ok(floorNotes.some(({ note }) => note === 'Working on it'));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ZcAAAAASUVORK5CYII=',
    'base64',
  );
  await requests('post', progress, sharedSession)
    .field('action', 'COMPLETED')
    .field('note', 'Floor work complete')
    .attach('photo', png, { filename: 'fixture.png', contentType: 'image/png' })
    .expect(201);
  const [{ id: completion }] = (
    await requests('get', updates, sharedSession).expect(200)
  ).body.items.filter(({ hasPhoto }) => hasPhoto);
  const photo = updates + '/' + completion + '/photo';
  assert.deepEqual(
    (await requests('get', photo, sharedSession).expect(200)).body,
    png,
  );
  await requests('patch', '/employees/' + staff.id)
    .send({
      name: 'Shared Employee',
      loginEnabled: true,
      loginEmail: 'organization-shared@tms.invalid',
      roles: ['EMPLOYEE'],
      organizationDepartmentIds: [],
    })
    .expect(200);
  await requests('get', taskPath(floorTask), sharedSession).expect(404);
  await requests('get', updates, sharedSession).expect(404);
  await requests('get', photo, sharedSession).expect(404);
  await requests('post', progress, sharedSession)
    .send({ action: 'PROGRESS', note: 'Out of scope' })
    .expect(404);
  await requests('get', taskPath(estateA), sharedSession, otherCompany).expect(
    200,
  );
  const history = (await requests('get', updates).expect(200)).body.items;
  assert.deepEqual(history, []);
  await requests('get', photo).expect(404);
  await assert.rejects(
    upgraded.query('UPDATE public.tasks SET department_id = $1 WHERE id = $2', [
      accountsA.id,
      floorTask.id,
    ]),
    { code: '23503' },
  );
  console.log(
    'PASS: department-based task creation, edits, assignments, filters, shared employees, and progress.',
  );
};
