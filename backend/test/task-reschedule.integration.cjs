'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  unfrozenAssignment,
} = require('../src/modules/task/task-reschedule-visibility.ts');
const {
  readDailyTaskReportData,
  resolveDailyTaskReportScope,
} = require('../src/modules/report/daily-task-report-data.ts');

// Called only by the disposable loopback cluster harness.
module.exports = async function verifyReschedules({
  call,
  company,
  otherCompany,
  adminSession,
  login,
  loginPassword,
  floor,
  storeLeads,
  upgraded,
  reschedules,
  dashboard,
}) {
  const req = (method, path, actor = adminSession, tenant = company.id) =>
    call(method, path, actor, tenant);
  const [dept] = await upgraded.query(
    `INSERT INTO public.departments (company_id,name,subcategory_id)
    SELECT company_id,'Reschedule fixture',subcategory_id FROM public.departments WHERE id = $1 RETURNING id`,
    [floor.id],
  );
  const [{ today, tomorrow, yesterday }] =
    await upgraded.query(`SELECT day::text AS today,
    (day+1)::text AS tomorrow,(day-1)::text AS yesterday FROM
    (SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date AS day) d`);
  async function person(label, role = 'EMPLOYEE') {
    const email = 'reschedule-' + label.toLowerCase() + '@handoff.invalid';
    const { body } = await req('post', '/employees')
      .send({
        name: 'Reschedule ' + label,
        roles: [role],
        loginEnabled: true,
        loginEmail: email,
        password: loginPassword,
        organizationDepartmentIds: [dept.id],
        ...(role === 'SUPERVISOR' && {
          supervisorOrganizationDepartmentIds: [dept.id],
        }),
      })
      .expect(201);
    return { id: body.id, session: await login(email) };
  }
  const alice = await person('Alice');
  const bob = await person('Bob');
  const lead = await person('Lead', 'SUPERVISOR');
  const second = await person('Alternate', 'SUPERVISOR');
  const createTask = async (title, people) =>
    (
      await req('post', '/tasks')
        .send({
          title,
          assignedEmployeeIds: people.map((p) => p.id),
          departmentId: dept.id,
          dueDate: yesterday,
        })
        .expect(201)
    ).body;
  const assignment = async (task, who) =>
    (
      await upgraded.query(
        'SELECT id FROM public.task_assignments WHERE task_id = $1 AND employee_id = $2 AND unassigned_at IS NULL',
        [task.id, who.id],
      )
    )[0].id;
  const draft = () => ({
    requestedDate: tomorrow,
    reason: 'Waiting for the next shipment',
    idempotencyKey: randomUUID(),
  });
  const create = (task, target, who, body = draft()) =>
    req(
      'post',
      `/tasks/${task.id}/assignments/${target}/reschedule-requests`,
      who.session,
    ).send(body);
  const decide = (row, actor, action, message, key = randomUUID()) =>
    req('post', `/tasks/reschedule-requests/${row.id}/decision`, actor).send({
      action,
      revision: row.revision,
      idempotencyKey: key,
      ...(message !== undefined && { message }),
    });
  const inbox = async (actor) =>
    (await req('get', '/task-reschedule-notifications', actor).expect(200))
      .body;
  const active = async (person) =>
    (
      await req('get', '/tasks', person.session)
        .query({ employeeTab: 'active', page: 1, perPage: 100 })
        .expect(200)
    ).body.items;
  const frozen = async (actor) =>
    (await req('get', '/tasks/reschedule-requests', actor).expect(200)).body
      .items;
  const day = async (who) =>
    (await req('get', '/tasks/daily-update', who.session).expect(200)).body;
  const progress = (task, who, note) =>
    req('post', `/tasks/${task.id}/progress`, who.session).send({
      action: 'PROGRESS',
      note,
      requestKey: randomUUID(),
    });
  const overdue = async () =>
    (
      await dashboard.getCompanyWorkload(
        'Bearer ' + adminSession.bearer,
        company.id,
      )
    ).groups
      .flatMap((g) => g.departments)
      .find((d) => d.id === dept.id).stats.overdue;
  const task = await createTask('Reschedule shared task', [alice, bob]);
  const aliceId = await assignment(task, alice);
  const bobId = await assignment(task, bob);
  await progress(task, alice, 'Saved before freeze').expect(201);
  assert.equal(await overdue(), 1);
  const bad = await create(task, aliceId, bob);
  assert.ok([403, 404].includes(bad.status));
  for (const params of [
    { reason: '  ' },
    { requestedDate: today },
    { requestedDate: '2027-02-30' },
  ]) {
    await create(task, aliceId, alice, { ...draft(), ...params }).expect(400);
  }
  const initial = draft();
  const open = (await create(task, aliceId, alice, initial).expect(201)).body;
  assert.equal(open.stage, 'PENDING_SUPERVISOR');
  assert.equal(
    (await create(task, aliceId, alice, initial).expect(201)).body.id,
    open.id,
  );
  await create(task, aliceId, alice).expect(409);
  await create(task, aliceId, alice, {
    ...initial,
    reason: 'Different request on retry',
  }).expect(409);
  const openPage = (
    await req('get', '/tasks/reschedule-requests', lead.session)
      .query({
        scope: 'open',
        stage: 'PENDING_SUPERVISOR',
        page: 1,
        perPage: 1,
      })
      .expect(200)
  ).body;
  assert.equal(openPage.total, 1);
  assert.equal(openPage.perPage, 1);
  assert.deepEqual(openPage.items[0].allowedActions, ['APPROVE', 'REJECT']);
  assert.equal((await frozen(alice.session))[0].assignmentId, aliceId);
  assert.equal((await frozen(bob.session)).length, 0);
  assert.ok(
    !(await frozen(storeLeads[0].session)).some((row) => row.id === open.id),
  );
  assert.deepEqual(
    (
      await req(
        'get',
        '/tasks/reschedule-requests',
        adminSession,
        otherCompany.id,
      ).expect(200)
    ).body.items,
    [],
  );
  assert.equal(
    (await active(alice)).some((row) => row.id === task.id),
    false,
  );
  assert.equal(
    (await active(bob)).find((row) => row.id === task.id).ownAssignmentId,
    bobId,
  );
  assert.equal((await day(alice)).eligibleTaskCount, 0);
  assert.equal((await day(bob)).eligibleTaskCount, 1);
  assert.equal(await overdue(), 1);
  const blocked = await progress(task, alice, 'Should be blocked');
  assert.ok([403, 404, 409].includes(blocked.status));
  await req('post', '/tasks/daily-update/submit', alice.session)
    .send({ localDate: today })
    .expect(409);
  assert.deepEqual(
    (
      await upgraded.query(
        'SELECT note FROM public.task_progress_updates WHERE assignment_id = $1',
        [aliceId],
      )
    ).map((p) => p.note),
    ['Saved before freeze'],
  );

  const rejectMessage = 'Continue with the existing delivery';
  await decide(open, lead.session, 'REJECT').expect(400);
  const rejected = (
    await decide(open, lead.session, 'REJECT', rejectMessage).expect(200)
  ).body;
  assert.equal(rejected.stage, 'SUPERVISOR_REJECTED');
  assert.equal(
    (await active(alice)).find((row) => row.id === task.id).ownAssignmentId,
    aliceId,
  );
  const repeat = (await create(task, aliceId, alice).expect(201)).body;
  const candidates = await Promise.all(
    [lead, second].map((p) => decide(repeat, p.session, 'APPROVE')),
  );
  assert.deepEqual(candidates.map((r) => r.status).sort(), [200, 409]);
  const winner = candidates[0].status === 200 ? lead : second;
  const other = winner === lead ? second : lead;
  const pendingAdmin = candidates.find((r) => r.status === 200).body;
  await decide(pendingAdmin, adminSession, 'REJECT', ' ').expect(400);
  const adminMessage = 'Private instruction to the reviewing Supervisor';
  const adminKey = randomUUID();
  const returned = (
    await decide(
      pendingAdmin,
      adminSession,
      'REJECT',
      adminMessage,
      adminKey,
    ).expect(200)
  ).body;
  await decide(
    pendingAdmin,
    adminSession,
    'REJECT',
    adminMessage,
    adminKey,
  ).expect(200);
  assert.equal(returned.stage, 'AWAITING_SUPERVISOR_REPLY');
  assert.equal(
    (await frozen(winner.session)).find((r) => r.id === returned.id)
      .adminMessage,
    adminMessage,
  );
  assert.ok(
    !JSON.stringify(await frozen(alice.session)).includes(adminMessage),
  );
  const notices = (await inbox(winner.session)).previews.filter(
    (n) => n.requestId === returned.id,
  );
  assert.equal(notices.length, 1);
  assert.equal(notices[0].message, 'Request returned by Admin: ' + adminMessage);
  await req(
    'patch',
    '/task-reschedule-notifications/' + notices[0].id + '/read',
    winner.session,
  ).expect(200);
  assert.equal((await day(alice)).eligibleTaskCount, 0);
  assert.ok(
    [403, 404, 409].includes(
      (await decide(returned, other.session, 'REPLY', 'Wrong reviewer')).status,
    ),
  );
  const reply = 'Please continue today with the material available';
  const replyKey = randomUUID();
  const released = (
    await decide(returned, winner.session, 'REPLY', reply, replyKey).expect(200)
  ).body;
  assert.equal(released.stage, 'RETURNED_TO_EMPLOYEE');
  await decide(returned, winner.session, 'REPLY', reply, replyKey).expect(200);
  const messages = (await inbox(alice.session)).previews.filter(
    (n) => n.requestId === returned.id,
  );
  assert.deepEqual(
    messages.map((n) => [n.kind, n.message]),
    [['SUPERVISOR_MESSAGE', 'New response: ' + reply]],
  );
  assert.equal((await day(alice)).eligibleTaskCount, 1);
  const receipt = (
    await req('post', '/tasks/daily-update/submit', alice.session)
      .send({ localDate: today })
      .expect(200)
  ).body.receipt;
  const approvedCycle = (await create(task, aliceId, alice).expect(201)).body;
  assert.deepEqual((await day(alice)).receipt, receipt);
  const review = (
    await decide(approvedCycle, second.session, 'APPROVE').expect(200)
  ).body;
  const approved = (await decide(review, adminSession, 'APPROVE').expect(200))
    .body;
  assert.equal(approved.stage, 'APPROVED_FROZEN');
  assert.equal(approved.approvedDate, tomorrow);
  assert.equal(await reschedules.runDue(), 0);
  assert.equal(
    (await active(bob)).find((row) => row.id === task.id).dueDate,
    task.dueDate,
  );

  // Move only this disposable scenario across midnight. The sibling and shared deadline are the controls.
  await upgraded.query(
    `UPDATE public.task_reschedule_requests SET requested_date=$2,approved_date=$2,
    frozen_at=now()-interval '3 days',admin_decided_at=now()-interval '2 days' WHERE id=$1`,
    [approved.id, today],
  );
  const midnight = "r.approved_date::timestamp AT TIME ZONE 'Asia/Kolkata'";
  const [boundary] = await upgraded.query(
    `SELECT ${unfrozenAssignment('a', '(' + midnight + ") - interval '1 microsecond'")} AS before,
       ${unfrozenAssignment('a', midnight)} AS at_midnight
     FROM public.task_reschedule_requests r JOIN public.task_assignments a ON a.id = r.assignment_id
     WHERE r.id = $1`,
    [approved.id],
  );
  assert.deepEqual(boundary, { before: false, at_midnight: true });
  assert.equal(
    (await active(alice)).find((row) => row.id === task.id).ownAssignmentId,
    aliceId,
  );
  assert.ok(!(await frozen(alice.session)).some((r) => r.id === approved.id));
  const executions = await Promise.all([
    reschedules.runDue(),
    reschedules.runDue(),
  ]);
  assert.equal(executions[0] + executions[1], 1);
  assert.equal(await reschedules.runDue(), 0);
  const [state] = await upgraded.query(
    `SELECT r.stage, r.released_at = (r.approved_date::timestamp AT TIME ZONE 'Asia/Kolkata') AS midnight,
    a.id, a.rescheduled_due_at = (r.approved_date + TIME '23:59:59') AT TIME ZONE 'Asia/Kolkata' AS deadline,
    t.due_at, sibling.rescheduled_due_at AS sibling_due FROM public.task_reschedule_requests r
    JOIN public.task_assignments a ON a.id=r.assignment_id JOIN public.tasks t ON t.id=r.task_id
    JOIN public.task_assignments sibling ON sibling.id=$2 WHERE r.id=$1`,
    [approved.id, bobId],
  );
  assert.equal(state.stage, 'REACTIVATED');
  assert.ok(state.midnight && state.deadline && state.id === aliceId);
  assert.equal(state.due_at.toISOString(), task.dueDate);
  assert.equal(state.sibling_due, null);
  assert.deepEqual((await day(alice)).receipt, receipt);
  const late = (await create(task, aliceId, alice).expect(201)).body;
  const lateReview = (await decide(late, lead.session, 'APPROVE').expect(200))
    .body;
  await upgraded.query(
    'UPDATE public.task_reschedule_requests SET requested_date=$2 WHERE id=$1',
    [late.id, yesterday],
  );
  assert.equal(await reschedules.runDue(), 0);
  assert.equal(
    (await decide(lateReview, adminSession, 'APPROVE').expect(200)).body.stage,
    'REACTIVATED',
  );
  console.log(
    'PASS: employee lifecycle, scoped concurrent reviews, rejection delivery, preserved receipt, late approval and idempotent Kolkata catch-up.',
  );

  const standalone = await createTask('Frozen with no PDF update', [bob]);
  const prevOverdue = await overdue();
  await create(standalone, await assignment(standalone, bob), bob).expect(201);
  assert.equal(await overdue(), prevOverdue - 1);
  const pdfScope = await resolveDailyTaskReportScope(upgraded, 'PSA', [
    company.id,
  ]);
  const pdf = await readDailyTaskReportData(upgraded, pdfScope, today);
  assert.equal(
    pdf.tasks.find((r) => r.id === standalone.id)?.updateText,
    'Frozen - no update required',
  );
  assert.ok(pdf.tasks.some((r) => r.id === task.id));
  await req('get', '/reports/daily-summary')
    .query({ submissionDate: today })
    .expect(200);

  const temp = (
    await req('post', '/temporary-employees')
      .send({ name: 'Reschedule temp', departmentId: dept.id })
      .expect(201)
  ).body;
  const mixed = await createTask('Forwarded temporary reschedule', [lead, bob]);
  const forwarded = (
    await req('post', `/tasks/${mixed.id}/forward`, lead.session)
      .send({ temporaryEmployeeId: temp.id, collectorEmployeeId: bob.id })
      .expect(200)
  ).body.task;
  const temporaryId = forwarded.temporaryEmployees.find(
    (r) => r.id === temp.id,
  ).assignmentId;
  const mixedPath = `/tasks/${mixed.id}/temporary-assignments/${temporaryId}`;
  const history = () =>
    upgraded.query(
      'SELECT * FROM public.task_assignment_history WHERE task_id=$1 ORDER BY id',
      [mixed.id],
    );
  const original = await history();
  assert.ok(
    [403, 404].includes((await create(mixed, temporaryId, alice)).status),
  );
  const delegated = (await create(mixed, temporaryId, bob).expect(201)).body;
  assert.equal(delegated.assignmentId, temporaryId);
  assert.ok(
    (await active(bob)).some(
      (r) =>
        r.id === mixed.id &&
        !r.reportingAssignments.some((a) => a.assignmentId === temporaryId),
    ),
  );
  assert.ok(
    [403, 404, 409].includes(
      (
        await req('post', mixedPath + '/progress', bob.session).send({
          action: 'PROGRESS',
          note: 'Blocked collection',
          requestKey: randomUUID(),
        })
      ).status,
    ),
  );
  await progress(mixed, bob, 'Independent employee work').expect(201);
  await decide(delegated, lead.session, 'REJECT', 'Continue collection').expect(
    200,
  );
  await req('patch', mixedPath + '/report-collector', lead.session)
    .send({ revision: 1, collectorEmployeeId: alice.id })
    .expect(200);
  assert.ok(
    [403, 404].includes((await create(mixed, temporaryId, bob)).status),
  );
  assert.equal(
    (await create(mixed, temporaryId, alice).expect(201)).body.assignmentId,
    temporaryId,
  );
  assert.deepEqual(await history(), original);
  console.log(
    'PASS: frozen-only overdue and PDF obligations, temporary collector authorization, sibling work and forwarding evidence.',
  );

  const detail = async (row, session) =>
    (await req('get', '/tasks/' + row.id, session).expect(200)).body;
  const filtered = async (row, session, filter) =>
    (
      await req('get', '/tasks', session)
        .query({ search: row.title, page: 1, perPage: 10, ...filter })
        .expect(200)
    ).body.items;
  const collectorDetail = await detail(mixed, alice.session);
  const frozenReport = collectorDetail.reportingAssignments.find(
    (r) => r.assignmentId === temporaryId,
  );
  assert.ok(frozenReport.frozen && !frozenReport.canRequestReschedule);
  await req('patch', mixedPath + '/report-collector', lead.session)
    .send({
      revision: collectorDetail.reportingAssignments[0].revision,
      collectorEmployeeId: bob.id,
    })
    .expect(409);
  const ownerDetail = await detail(standalone, bob.session);
  assert.ok(
    ownerDetail.ownAssignmentFrozen && !ownerDetail.canRequestReschedule,
  );
  const independent = (
    await filtered(mixed, bob.session, { employeeTab: 'active' })
  )[0];
  assert.equal(independent.ownAssignmentId, await assignment(mixed, bob));
  assert.ok(independent.canRequestReschedule);
  for (const session of [lead.session, adminSession]) {
    const allTasks = (await req('get', '/tasks', session).expect(200)).body;
    assert.ok(allTasks.some((r) => r.id === mixed.id));
    assert.ok(!allTasks.some((r) => r.id === standalone.id));
    assert.equal(
      (
        await filtered(mixed, session, {
          departmentId: dept.id,
          temporaryEmployeeId: temp.id,
          datePeriod: yesterday,
        })
      ).length,
      0,
    );
  }
  // Change the shared deadline after Alice has a released assignment override.
  const sharedEdit = (
    await req('patch', '/tasks/' + task.id)
      .send({
        title: task.title,
        assignedEmployeeIds: [alice.id, bob.id],
        departmentId: dept.id,
        dueDate: tomorrow,
      })
      .expect(200)
  ).body;
  const asInstant = (value) => new Date(value).toISOString();
  const aliceDue = asInstant((await detail(task, alice.session)).dueDate);
  const bobDue = asInstant((await detail(task, bob.session)).dueDate);
  assert.notEqual(aliceDue, bobDue);
  assert.equal(bobDue, asInstant(sharedEdit.sharedDueDate));
  assert.equal(
    (
      await filtered(task, alice.session, {
        employeeTab: 'active',
        dueDate: yesterday,
      })
    ).length,
    1,
  );
  assert.equal(
    (
      await filtered(task, bob.session, {
        employeeTab: 'active',
        dueDate: yesterday,
      })
    ).length,
    0,
  );
  for (const session of [lead.session, adminSession]) {
    const edit = await detail(task, session);
    assert.equal(asInstant(edit.dueDate), bobDue);
    assert.equal(
      asInstant(edit.assignedEmployees.find((p) => p.id === alice.id).dueDate),
      aliceDue,
    );
    assert.equal(
      (
        await filtered(task, session, {
          departmentId: dept.id,
          assignee: alice.id,
          datePeriod: yesterday,
        })
      ).length,
      1,
    );
    assert.equal(
      (
        await filtered(task, session, {
          departmentId: dept.id,
          assignee: bob.id,
          dueDate: yesterday,
        })
      ).length,
      0,
    );
    assert.equal(
      asInstant(
        (
          await filtered(task, session, { assignee: bob.id, dueDate: tomorrow })
        )[0].dueDate,
      ),
      bobDue,
    );
  }
  console.log(
    'PASS: scoped assignment deadlines, active filters, shared editing and frozen detail/history access.',
  );

  const direct = (
    await req('post', '/tasks')
      .send({
        title: 'Frozen direct temporary responsibility',
        assignedEmployeeIds: [lead.id],
        departmentId: dept.id,
        temporaryEmployeeIds: [temp.id],
        dueDate: tomorrow,
      })
      .expect(201)
  ).body;
  const directTemp = (await detail(direct, lead.session)).temporaryEmployees[0];
  assert.ok(directTemp.canRequestReschedule);
  const directRequest = (
    await create(direct, directTemp.assignmentId, lead).expect(201)
  ).body;
  await req('patch', '/tasks/' + direct.id)
    .send({
      title: direct.title,
      assignedEmployeeIds: [second.id],
      temporaryEmployeeIds: [temp.id],
      departmentId: dept.id,
    })
    .expect(409);
  assert.equal(
    (await detail(direct, lead.session)).temporaryEmployees[0].assignmentId,
    directTemp.assignmentId,
  );
  await req('delete', '/tasks/' + direct.id).expect(204);
  const [retired] = await upgraded.query(
    'SELECT stage, released_at FROM public.task_reschedule_requests WHERE id=$1',
    [directRequest.id],
  );
  assert.ok(retired.stage === 'CANCELLED' && retired.released_at);
  console.log(
    'PASS: frozen direct temporary supervisor responsibility and atomic retirement.',
  );

  const worker = await person('Concurrent');
  const race = await createTask('Concurrent daily submission and freeze', [
    worker,
  ]);
  const raceAssignment = await assignment(race, worker);
  await progress(
    race,
    worker,
    'Progress saved before concurrent operations',
  ).expect(201);
  const [held, submission] = await Promise.all([
    create(race, raceAssignment, worker),
    req('post', '/tasks/daily-update/submit', worker.session).send({
      localDate: today,
    }),
  ]);
  assert.equal(held.status, 201);
  assert.ok([200, 409].includes(submission.status));
  const afterRace = await day(worker);
  if (submission.status === 200) {
    assert.deepEqual(afterRace.receipt, submission.body.receipt);
    assert.equal(afterRace.receipt.eligibleTaskCount, 1);
  } else {
    assert.equal(afterRace.receipt, null);
    assert.equal(afterRace.eligibleTaskCount, 0);
  }
  assert.equal((await frozen(worker.session))[0].assignmentId, raceAssignment);
  console.log(
    'PASS: concurrent freeze and Daily Submit retain one consistent outcome.',
  );
  const legacy = (
    await req('post', '/tasks')
      .send({
        title: 'Departmentless review routing',
        assignedEmployeeIds: [alice.id],
        dueDate: tomorrow,
      })
      .expect(201)
  ).body;
  const legacyTarget = await assignment(legacy, alice);
  assert.ok((await detail(legacy, alice.session)).canRequestReschedule);
  const legacyOpen = (await create(legacy, legacyTarget, alice).expect(201))
    .body;
  const legacyAdmin = (
    await decide(legacyOpen, lead.session, 'APPROVE').expect(200)
  ).body;
  const editLegacy = (ids) =>
    req('patch', '/tasks/' + legacy.id).send({
      title: legacy.title,
      assignedEmployeeIds: ids,
    });
  // Adding another Supervisor excludes the approver under the existing whole-task visibility rule.
  await editLegacy([alice.id, second.id]).expect(409);
  await decide(legacyAdmin, adminSession, 'APPROVE').expect(200);
  await editLegacy([alice.id, lead.id, second.id]).expect(200);
  const unreachable = (
    await req('post', '/tasks')
      .send({
        title: 'No eligible whole-task Supervisor',
        assignedEmployeeIds: [alice.id, lead.id, second.id],
        dueDate: tomorrow,
      })
      .expect(201)
  ).body;
  const unroutable = await detail(unreachable, alice.session);
  assert.equal(unroutable.canRequestReschedule, false);
  await create(unreachable, unroutable.ownAssignmentId, alice).expect(409);
  console.log(
    'PASS: whole-task reviewer preflight, retained approver scope and approved-date roster edits.',
  );
};
