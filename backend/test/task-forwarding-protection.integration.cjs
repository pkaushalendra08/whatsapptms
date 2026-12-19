'use strict';

const assert = require('node:assert/strict');

module.exports = async function verifyTaskForwardingProtection({
  call,
  adminSession,
  login,
  loginPassword,
  company,
  otherCompany,
  floor,
  stock,
  excluded,
  storeLeads,
  upgraded,
}) {
  const [source, teamManager] = storeLeads;
  const request = (
    method,
    path,
    session = adminSession,
    companyId = company.id,
  ) => call(method, path, session, companyId);
  const createEmployee = async (name, email) =>
    (
      await request('post', '/employees')
        .send({
          name,
          roles: ['EMPLOYEE'],
          loginEnabled: !!email,
          loginEmail: email,
          password: email ? loginPassword : undefined,
          organizationDepartmentIds: [floor.id],
        })
        .expect(201)
    ).body;
  const email = 'forwarding-protection-recipient@tms.invalid';
  const employee = await createEmployee(
    'Forwarding Protection Recipient',
    email,
  );
  const employeeSession = await login(email);
  const directEmail = 'forwarding-protection-direct@tms.invalid';
  const direct = await createEmployee(
    'Forwarding Protection Direct Assignee',
    directEmail,
  );
  const directSession = await login(directEmail);
  const draft = (title, assignedEmployeeIds, departmentId = floor.id) => ({
    title,
    description: 'Forwarding protection integration test',
    dueDate: '2030-01-22',
    assignedEmployeeIds,
    departmentId,
  });
  const createTask = async (body, session = adminSession) =>
    (await request('post', '/tasks', session).send(body).expect(201)).body;
  const path = (task) => '/tasks/' + task.id;
  const edit = (task, body, session = adminSession, companyId = company.id) =>
    request('patch', path(task), session, companyId).send(body);
  const detail = async (task, session = adminSession) =>
    (await request('get', path(task), session).expect(200)).body;
  const history = async (task, session = adminSession) =>
    (
      await request('get', path(task) + '/assignment-history', session).expect(
        200,
      )
    ).body.items;
  const assignmentRows = (task) =>
    upgraded.query(
      `SELECT id, employee_id, assigned_by_user_id, status, assigned_at, started_at,
              completed_at, unassigned_at, updated_at, started_at = assigned_at AS started_on_assignment
       FROM public.task_assignments WHERE company_id = $1 AND task_id = $2 ORDER BY assigned_at, id`,
      [company.id, task.id],
    );
  const progressRows = (assignmentId) =>
    upgraded.query(
      `SELECT id, assignment_id, kind, note, recorded_at FROM public.task_progress_updates
       WHERE company_id = $1 AND assignment_id = $2 ORDER BY recorded_at, id`,
      [company.id, assignmentId],
    );
  const updateProgress = (task, session, action, note) =>
    request('post', path(task) + '/progress', session)
      .send({ action, note })
      .expect(201);
  const expectAutoStarted = async (assignment) => {
    assert.equal(assignment.status, 'IN_PROGRESS');
    assert.equal(assignment.started_on_assignment, true);
    assert.equal(assignment.completed_at, null);
    assert.deepEqual(await progressRows(assignment.id), []);
  };

  const forwardAssignment = async (task) => {
    await call('post', path(task) + '/forward', source.session, company.id)
      .send({ employeeId: employee.id })
      .expect(200);
    return (await assignmentRows(task)).find(
      ({ employee_id }) => employee_id === employee.id,
    );
  };

  const ordinary = await createTask(
    draft('Ordinary Supervisor assignment', [employee.id]),
    source.session,
  );
  const originalOrdinaryRows = await assignmentRows(ordinary);
  assert.equal(originalOrdinaryRows.length, 1);
  await expectAutoStarted(originalOrdinaryRows[0]);
  assert.equal(ordinary.status, 'IN_PROGRESS');
  assert.equal((await detail(ordinary, employeeSession)).status, 'IN_PROGRESS');
  const ordinaryAdd = draft('Admin edit adds an ordinary assignee', [
    employee.id,
    direct.id,
  ]);
  const { body: ordinaryEdited } = await edit(ordinary, ordinaryAdd).expect(
    200,
  );
  assert.equal(ordinaryEdited.status, 'IN_PROGRESS');
  const addedRows = await assignmentRows(ordinary);
  assert.equal(addedRows.length, 2);
  const ordinaryDirect = addedRows.find(
    ({ employee_id }) => employee_id === direct.id,
  );
  assert.equal(ordinaryDirect.assigned_by_user_id, adminSession.id);
  await expectAutoStarted(ordinaryDirect);
  assert.deepEqual(
    addedRows.find(({ employee_id }) => employee_id === employee.id),
    originalOrdinaryRows[0],
  );
  await edit(
    ordinary,
    draft('Admin edit removes the ordinary assignment', [direct.id]),
  ).expect(200);
  const removedOrdinaryRows = await assignmentRows(ordinary);
  const removedOrdinary = removedOrdinaryRows.find(
    ({ employee_id }) => employee_id === employee.id,
  );
  assert.ok(removedOrdinary.unassigned_at);
  await expectAutoStarted(removedOrdinary);
  assert.deepEqual(
    removedOrdinary.assigned_at,
    originalOrdinaryRows[0].assigned_at,
  );
  assert.deepEqual(
    removedOrdinaryRows.find(({ employee_id }) => employee_id === direct.id),
    ordinaryDirect,
  );
  assert.deepEqual((await detail(ordinary)).assignedEmployeeIds, [direct.id]);

  const previousRoster = draft('Protected roster fixture', [
    source.leader.id,
    direct.id,
  ]);
  const task = await createTask(previousRoster);
  const protectedAssignment = await forwardAssignment(task);
  const moveTask = await createTask(
    draft('Protected department move fixture', [source.leader.id]),
  );
  const moveAssignment = await forwardAssignment(moveTask);
  await updateProgress(
    task,
    employeeSession,
    'PROGRESS',
    'Keep this assignment evidence.',
  );
  const beforeRows = await assignmentRows(task);
  const originalSource = beforeRows.find(
    ({ employee_id }) => employee_id === source.leader.id,
  );
  const originalRecipient = beforeRows.find(
    ({ id }) => id === protectedAssignment.id,
  );
  const originalEvidence = await progressRows(protectedAssignment.id);
  assert.equal(originalRecipient.status, 'IN_PROGRESS');
  assert.deepEqual(
    originalEvidence.map(({ kind }) => kind),
    ['PROGRESS'],
  );

  const oldPayload = {
    ...previousRoster,
    title: 'Save an edit from the old roster',
  };
  await edit(task, oldPayload).expect(409);
  await edit(task, { ...oldPayload, assignedEmployeeIds: [direct.id] }).expect(
    200,
  );
  assert.deepEqual(await assignmentRows(task), beforeRows);
  assert.deepEqual(
    await progressRows(protectedAssignment.id),
    originalEvidence,
  );
  const afterStaleEdit = await detail(task);
  assert.equal(afterStaleEdit.title, oldPayload.title);
  assert.equal(afterStaleEdit.status, 'IN_PROGRESS');
  assert.equal(afterStaleEdit.originalAssignerId, adminSession.id);
  assert.deepEqual(afterStaleEdit.forwardedAssignments, [
    {
      assignmentId: protectedAssignment.id,
      employeeId: employee.id,
      name: employee.name,
    },
  ]);
  assert.deepEqual(
    new Set(afterStaleEdit.assignedEmployeeIds),
    new Set([employee.id, direct.id]),
  );
  const employeeView = await detail(task, employeeSession);
  assert.deepEqual(employeeView.assignedEmployeeIds, [employee.id]);
  const employeeHistory = await history(task, employeeSession);
  assert.equal(employeeHistory.length, 1);
  assert.deepEqual(employeeHistory[0].newAssignees, [
    { id: employee.id, name: employee.name },
  ]);
  const { ownAssignmentId, ...employeeDetails } = employeeView;
  assert.equal(ownAssignmentId, protectedAssignment.id);
  // Only the employee's own request target is public. The handoff graph and
  // all other assignment IDs remain scoped to management and audit history.
  const privateFields = JSON.stringify([employeeDetails, employeeHistory]);
  for (const { id } of beforeRows) assert.ok(!privateFields.includes(id));
  assert.ok(!Object.hasOwn(employeeView, 'forwardedAssignments'));
  const unchangedHistory = await history(task);
  assert.equal(unchangedHistory.length, 2);
  assert.equal(
    unchangedHistory[1].actorId,
    protectedAssignment.assigned_by_user_id,
  );

  const remove = {
    ...draft('Explicit protected removal', [direct.id]),
    removeForwardedAssignmentIds: [protectedAssignment.id],
  };
  await edit(task, remove, teamManager.session).expect(403);
  await edit(task, remove, employeeSession).expect(403);
  await edit(task, remove, adminSession, otherCompany.id).expect(404);
  await edit(task, {
    ...remove,
    removeForwardedAssignmentIds: ['invalid'],
  }).expect(400);
  await edit(task, {
    ...remove,
    removeForwardedAssignmentIds: [moveAssignment.id],
  }).expect(409);
  await edit(task, {
    ...remove,
    removeForwardedAssignmentIds: [originalSource.id],
  }).expect(409);
  assert.deepEqual(await assignmentRows(task), beforeRows);
  assert.deepEqual(await history(task), unchangedHistory);

  const competingRemovals = await Promise.all([
    edit(task, remove),
    edit(task, remove),
  ]);
  assert.deepEqual(
    competingRemovals.map(({ status }) => status).sort(),
    [200, 409],
  );
  const removedRows = await assignmentRows(task);
  assert.deepEqual(
    removedRows.find(({ id }) => id === originalSource.id),
    originalSource,
  );
  const removedRecipient = removedRows.find(
    ({ id }) => id === protectedAssignment.id,
  );
  assert.ok(removedRecipient.unassigned_at);
  assert.equal(removedRecipient.status, originalRecipient.status);
  assert.deepEqual(removedRecipient.assigned_at, originalRecipient.assigned_at);
  assert.deepEqual(removedRecipient.started_at, originalRecipient.started_at);
  assert.deepEqual(
    removedRecipient.completed_at,
    originalRecipient.completed_at,
  );
  assert.equal(
    removedRecipient.assigned_by_user_id,
    originalRecipient.assigned_by_user_id,
  );
  assert.deepEqual(
    await progressRows(protectedAssignment.id),
    originalEvidence,
  );
  const removedHistory = await history(task);
  assert.equal(removedHistory.length, 3);
  const removalEvent = removedHistory[2];
  assert.equal(removalEvent.action, 'CHANGED');
  assert.equal(removalEvent.actorId, adminSession.id);
  assert.deepEqual(
    new Set(removalEvent.previousAssignees.map(({ id }) => id)),
    new Set([direct.id, employee.id]),
  );
  assert.deepEqual(
    new Set(removalEvent.newAssignees.map(({ id }) => id)),
    new Set([direct.id]),
  );
  await edit(task, {
    ...remove,
    title: 'A stale removal must not save this title',
  }).expect(409);
  const staleReassignment = draft('Stale full roster', [
    direct.id,
    employee.id,
  ]);
  await edit(task, staleReassignment).expect(409);
  assert.deepEqual(await assignmentRows(task), removedRows);
  assert.deepEqual(await history(task), removedHistory);
  assert.equal((await detail(task)).title, remove.title);
  const supervisorAfterRemoval = await detail(task, source.session);
  assert.equal(supervisorAfterRemoval.forwardedByMe, true);
  assert.deepEqual(supervisorAfterRemoval.forwardedAssignments, []);

  const reassign = {
    ...staleReassignment,
    title: 'Intentional direct reassignment',
    reassignEmployeeIds: [employee.id],
  };
  await edit(task, reassign).expect(200);
  await edit(task, reassign).expect(200);
  const reassignedRows = await assignmentRows(task);
  const recipientRows = reassignedRows.filter(
    ({ employee_id }) => employee_id === employee.id,
  );
  const activeRecipients = recipientRows.filter(
    ({ unassigned_at }) => !unassigned_at,
  );
  assert.equal(recipientRows.length, 2);
  assert.equal(activeRecipients.length, 1);
  assert.notEqual(activeRecipients[0].id, protectedAssignment.id);
  assert.equal(activeRecipients[0].assigned_by_user_id, adminSession.id);
  assert.deepEqual(
    (await detail(task, source.session)).forwardedAssignments,
    [],
  );
  await expectAutoStarted(activeRecipients[0]);
  assert.deepEqual(
    recipientRows.find(({ id }) => id === protectedAssignment.id),
    removedRecipient,
  );
  assert.equal((await history(task)).length, 4);
  await edit(task, remove).expect(409);
  assert.deepEqual(await assignmentRows(task), reassignedRows);

  await edit(
    task,
    draft('Ordinary assignment remains replaceable', [direct.id, employee.id]),
  ).expect(200);
  await updateProgress(
    task,
    employeeSession,
    'COMPLETED',
    'New assignment complete.',
  );
  assert.equal((await detail(task)).status, 'IN_PROGRESS');
  await updateProgress(
    task,
    directSession,
    'COMPLETED',
    'Other assignment complete.',
  );
  assert.equal((await detail(task)).status, 'IN_PROGRESS');
  await updateProgress(moveTask, employeeSession, 'PROGRESS', 'Working on the department move');
  await updateProgress(ordinary, directSession, 'PROGRESS', 'Working on the ordinary task');
  for (const session of [employeeSession, directSession]) {
    await call('post', '/tasks/daily-update/submit', session, company.id).send({}).expect(200);
  }
  assert.equal((await detail(task)).status, 'COMPLETED');
  await edit(
    task,
    draft('Completed task stays closed', [direct.id, employee.id]),
  ).expect(409);
  assert.deepEqual(
    await progressRows(protectedAssignment.id),
    originalEvidence,
  );

  await edit(
    moveTask,
    draft('Only the protected assignment remains', []),
  ).expect(200);
  assert.deepEqual((await detail(moveTask)).assignedEmployeeIds, [employee.id]);
  const beforeMove = await assignmentRows(moveTask);
  await edit(moveTask, {
    ...draft('Cannot remove the only assignee', []),
    removeForwardedAssignmentIds: [moveAssignment.id],
  }).expect(400);
  const incompatibleMove = draft(
    'Move to a different department',
    [excluded.id],
    stock.id,
  );
  await edit(moveTask, incompatibleMove).expect(409);
  assert.equal((await detail(moveTask)).departmentId, floor.id);
  assert.deepEqual(await assignmentRows(moveTask), beforeMove);
  const moved = (
    await edit(moveTask, {
      ...incompatibleMove,
      removeForwardedAssignmentIds: [moveAssignment.id],
    }).expect(200)
  ).body;
  assert.equal(moved.departmentId, stock.id);
  assert.deepEqual(moved.assignedEmployeeIds, [excluded.id]);
  assert.equal(moved.status, 'IN_PROGRESS');
  const movedRows = await assignmentRows(moveTask);
  await expectAutoStarted(
    movedRows.find(({ employee_id }) => employee_id === excluded.id),
  );
  assert.ok(movedRows.find(({ id }) => id === moveAssignment.id).unassigned_at);
  const moveEvent = (await history(moveTask)).at(-1);
  assert.deepEqual(
    [moveEvent.departmentName, moveEvent.actorId],
    [stock.name, adminSession.id],
  );
  assert.deepEqual(moveEvent.previousAssignees, [
    { id: employee.id, name: employee.name },
  ]);
  assert.deepEqual(moveEvent.newAssignees, [
    { id: excluded.id, name: excluded.name },
  ]);

  console.log(
    'PASS: protected assignment edit retention, explicit removal and reassignment, history, progress, and isolation.',
  );
};
