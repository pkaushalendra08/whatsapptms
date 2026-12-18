'use strict';

// Only called from the isolated loopback database fixture. Replace the sender before starting a worker.
const assert = require('node:assert/strict');
const { randomBytes, createECDH, randomUUID } = require('node:crypto');
const webPush = require('web-push');
const { PushController } = require('../src/modules/push/push.controller.ts');
const { PushWorker } = require('../src/modules/push/push-worker.ts');
const { TaskAssignmentNotifications } = require('../src/modules/task/task-assignment-notifications.ts');
const { CreateWebPush1795055400056 } = require('../src/database/migration/1795055400056-CreateWebPush.ts');
const { SnapshotAssignmentNoticeTitles1795055400058 } = require('../src/database/migration/1795055400058-SnapshotAssignmentNoticeTitles.ts');

module.exports = async function verifyWebPush({ core, call, storeLeads, adminSession, company, floor, upgraded }) {
  const vapid = webPush.generateVAPIDKeys();
  const config = { ...vapid, subject: 'mailto:fixture@example.invalid' };
  process.env.WEB_PUSH_PUBLIC_KEY = config.publicKey;
  process.env.WEB_PUSH_PRIVATE_KEY = config.privateKey;
  process.env.WEB_PUSH_SUBJECT = config.subject;
  const api = new PushController(core);
  const worker = new PushWorker(core);
  const email = 'push-employee@fixture.invalid';
  const password = randomBytes(20).toString('hex');
  const { body: employee } = await call('post', '/employees', adminSession, company.id)
    .send({ name: 'Push employee', roles: ['EMPLOYEE'], loginEnabled: true, loginEmail: email,
      password, organizationDepartmentIds: [floor.id] }).expect(201);
  await assert.rejects(core.login(email, 'wrong-password'), { status: 401 });
  const login = await core.login(email, password);
  const authorization = 'Bearer ' + login.data.access_token;
  const other = 'Bearer ' + storeLeads[1].session.bearer;
  const pair = createECDH('prime256v1');
  const keys = { p256dh: pair.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  const devices = ['first','second','expired','rate-limited','timeout','removed'].map(name => ({
    endpoint: 'https://fcm.googleapis.com/fcm/send/' + name, keys,
  }));
  const calls = [];
  const bodies = [];
  const original = webPush.sendNotification;
  webPush.sendNotification = async ({endpoint}, payload) => {
    bodies.push(JSON.parse(payload));
    calls.push(endpoint);
    if (endpoint === devices[2].endpoint) throw Object.assign(new Error(), {statusCode:410});
    if (endpoint === devices[3].endpoint && calls.filter(value => value === endpoint).length === 1)
      throw Object.assign(new Error(), {statusCode:429});
    if (endpoint === devices[4].endpoint) throw Object.assign(new Error('Response lost'), {code:'ETIMEDOUT'});
  };
  try {
    await assert.rejects(api.status('', {}), {status:401});
    for (const device of devices) await api.subscribe(authorization, device);
    await api.subscribe(authorization, devices[0]);
    await assert.rejects(api.subscribe(other, devices[0]), {status:409});
    await api.unsubscribe(other, devices[0]);
    await api.unsubscribe(authorization, devices[5]);
    const migration = new CreateWebPush1795055400056();
    await assert.rejects(upgraded.transaction(manager => migration.down(manager.queryRunner)), /subscriptions exist/);
    // Exercise the rolling upgrade with a populated pre-snapshot inbox.
    const snapshots = new SnapshotAssignmentNoticeTitles1795055400058();
    await upgraded.transaction(manager => snapshots.down(manager.queryRunner));
    const title = 'Push fixture TSK-ABC123 ' + 'count deliveries '.repeat(8).trim();
    const { body: task } = await call('post','/tasks',adminSession,company.id).send({
      title, assignedEmployeeIds:[employee.id], departmentId:floor.id,
    }).expect(201);
    const inbox = new TaskAssignmentNotifications(core);
    const [notice] = (await inbox.list(authorization)).previews;
    assert.match(notice.message, /^New task assigned: Push fixture count deliveries/);
    assert.ok(notice.message.endsWith('...') && notice.message.length <= 120);
    assert.ok(!notice.message.includes('TSK-'));
    await upgraded.transaction(manager => snapshots.up(manager.queryRunner));
    await assert.rejects(upgraded.transaction(manager => snapshots.down(manager.queryRunner)), /Preserve assignment notification titles/);
    await upgraded.query('UPDATE public.tasks SET title=$3 WHERE company_id=$1 AND id=$2',
      [company.id, task.id, 'Renamed after assignment']);
    await Promise.all([worker.run(config), worker.run(config)]);
    assert.deepEqual(calls.slice().sort(),devices.slice(0,5).map(d => d.endpoint).sort());
    assert.equal((await api.status(authorization,devices[2])).subscribed,false);
    await upgraded.query('UPDATE public.web_push_deliveries SET next_attempt=now() WHERE next_attempt IS NOT NULL');
    await worker.run(config);
    assert.equal(calls.length,6);
    assert.equal(calls[5],devices[3].endpoint);
    assert.deepEqual(bodies, calls.map(() => ({ body: notice.message })));
    assert.equal((await inbox.list(authorization)).previews[0].message, notice.message);
    const [ambiguous] = await upgraded.query(`SELECT q.attempts, q.next_attempt FROM public.web_push_deliveries q
      JOIN public.web_push_devices d ON d.id=q.device_id WHERE d.endpoint=$1`, [devices[4].endpoint]);
    assert.deepEqual(ambiguous, {attempts:1, next_attempt:null});
    await core.logout(authorization);
    await worker.run(config);
    const [remaining] = await upgraded.query('SELECT count(*)::int AS count FROM public.web_push_devices');
    assert.equal(remaining.count,0);
    const [ledger] = await upgraded.query('SELECT count(*)::int AS count FROM public.web_push_deliveries');
    assert.equal(ledger.count, 0);
    const employeeSession = { bearer: (await core.login(email, password)).data.access_token };
    await verifyMessages({ api, core, worker, config, calls, bodies, keys, call, company, floor, upgraded,
      adminSession, employee, employeeSession, supervisor: storeLeads[0] });
    const storage = () => upgraded.query(`SELECT to_regclass('public.web_push_devices') IS NOT NULL AS devices,
      to_regclass('public.web_push_deliveries') IS NOT NULL AS deliveries`);
    await upgraded.transaction(manager => migration.down(manager.queryRunner));
    assert.deepEqual(await storage(), [{devices:false, deliveries:false}]);
    await upgraded.transaction(manager => migration.up(manager.queryRunner));
    assert.deepEqual(await storage(), [{devices:true, deliveries:true}]);
    console.log('PASS: timeout stays terminal, logout cascades to claims, populated rollback refuses, empty down/up succeeds.');
    console.log('PASS: push ownership, multiple devices, unsubscribe, concurrent claims, expiry, retry and logout.');
  } finally { webPush.sendNotification = original; }
};

async function verifyMessages({ api, core, worker, config, calls, bodies, keys, call, company,
  floor, upgraded, adminSession, employee, employeeSession, supervisor }) {
  const req = (method, path, actor = adminSession) => call(method, path, actor, company.id);
  const authorization = session => 'Bearer ' + session.bearer;
  const devices = new Map();
  for (const [recipient, session] of [['employee', employeeSession], ['supervisor', supervisor.session], ['admin', adminSession]]) {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/message-' + recipient;
    await api.subscribe(authorization(session), { endpoint, keys });
    devices.set(session, endpoint);
  }
  async function delivered(session, expected, inboxKind) {
    const start = calls.length;
    await worker.run(config);
    await worker.run(config);
    assert.deepEqual(calls.slice(start), [devices.get(session)], expected);
    assert.deepEqual(bodies.slice(start), [{ body: expected }]);
    if (inboxKind) {
      const inbox = inboxKind === 'assignment'
        ? await new TaskAssignmentNotifications(core).list(authorization(session))
        : (await req('get', '/task-' + inboxKind + '-notifications', session).expect(200)).body;
      assert.equal(inbox.previews[0].message, bodies[start].body);
    }
  }
  const create = async (title, assignee) => (await req('post', '/tasks').send({
    title, assignedEmployeeIds: [assignee], departmentId: floor.id,
  }).expect(201)).body;
  const forwarded = await create('Check boxes', supervisor.leader.id);
  await req('post', '/tasks/' + forwarded.id + '/forward', supervisor.session).send({ employeeId: employee.id }).expect(200);
  await delivered(employeeSession, 'Task forwarded: Check boxes', 'assignment');

  // The same lower-level handoff is used by WhatsApp, without an addressed bell row.
  const handoff = await create('Check labels', supervisor.leader.id);
  const { TaskService } = require('../src/modules/task/task.service.ts');
  const actor = await core.actor(authorization(supervisor.session));
  await core.scoped(actor, company.id, false, (manager, scope) =>
    new TaskService(core).forwardInCompany(manager, actor, scope, handoff.id, employee.id));
  await delivered(employeeSession, 'Task forwarded: Check labels');
  const [assigned] = await upgraded.query('SELECT id FROM public.task_assignments WHERE company_id=$1 AND task_id=$2 AND employee_id=$3',
    [company.id, handoff.id, employee.id]);
  const [{ tomorrow }] = await upgraded.query("SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date+1)::text AS tomorrow");
  const freeze = async () => (await req('post', '/tasks/' + handoff.id + '/assignments/' + assigned.id + '/reschedule-requests', employeeSession)
    .send({ requestedDate: tomorrow, reason: 'Awaiting delivery', idempotencyKey: randomUUID() }).expect(201)).body;
  const decide = async (row, session, action, message) => (await req('post', '/tasks/reschedule-requests/' + row.id + '/decision', session)
    .send({ action, revision: row.revision, idempotencyKey: randomUUID(), message }).expect(200)).body;
  await decide(await freeze(), supervisor.session, 'REJECT', 'Use existing stock');
  await delivered(employeeSession, 'Freeze request rejected: Use existing stock', 'reschedule');
  const pending = await decide(await freeze(), supervisor.session, 'APPROVE');
  await delivered(adminSession, 'Freeze request requires your review: Check labels');
  const returned = await decide(pending, adminSession, 'REJECT', 'Confirm the stock count');
  await delivered(supervisor.session, 'Request returned by Admin: Confirm the stock count', 'reschedule');
  await decide(returned, supervisor.session, 'REPLY', 'Count the spare labels');
  await delivered(employeeSession, 'New response: Count the spare labels', 'reschedule');

  const temporary = (await req('post', '/temporary-employees').send({ name: 'Temporary reporter', departmentId: floor.id }).expect(201)).body;
  const report = await create('Count cartons', supervisor.leader.id);
  const { body: routed } = await req('post', '/tasks/' + report.id + '/forward', supervisor.session)
    .send({ temporaryEmployeeId: temporary.id, collectorEmployeeId: employee.id }).expect(200);
  await delivered(employeeSession, 'Please collect the report for: Count cartons', 'reporting');
  const { assignmentId } = routed.task.temporaryEmployees.find(person => person.id === temporary.id);
  await req('patch', '/tasks/' + report.id + '/temporary-assignments/' + assignmentId + '/report-collector', supervisor.session)
    .send({ revision: 1, collectorEmployeeId: null }).expect(200);
  await delivered(employeeSession, 'Report collection responsibility removed: Count cartons', 'reporting');

  const admin = await core.actor(authorization(adminSession));
  const direct = await core.scoped(admin, company.id, false, (manager, scope) =>
    new TaskService(core).createInCompany(manager, admin, scope, {
      title: 'Sort stock', departmentId: floor.id, assignedEmployeeIds: [employee.id],
    }));
  await delivered(employeeSession, 'New task assigned: Sort stock');
  const beforeAssistance = calls.length;
  const { body: thread } = await req('post', '/assistance/tasks/' + direct.id, employeeSession)
    .send({ message: 'TSK-AB1234 Which shelf?' }).expect(201);
  const assistancePreview = async session =>
    (await req('get', '/assistance/notifications', session).expect(200)).body.previews[0].message;
  assert.equal(await assistancePreview(adminSession), 'Which shelf?');
  await req('post', '/assistance/' + thread.id + '/messages', adminSession).send({ message: 'Use the first shelf' }).expect(201);
  assert.equal(await assistancePreview(employeeSession), 'Use the first shelf');
  await worker.run(config);
  assert.equal(calls.length, beforeAssistance);
  await req('delete', '/tasks/' + direct.id).expect(204);
  await delivered(employeeSession, 'Task deleted: Sort stock', 'deletion');
  for (const [session, endpoint] of devices) await api.unsubscribe(authorization(session), { endpoint });
  console.log('PASS: inbox and delivered bodies match across both-channel events, with correct push-only forwarding and Admin review.');
}
