import assert from 'node:assert/strict';
import { formatNotificationMessage } from '../../backend/src/modules/core/notification-message.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRescheduleChecks } from './reschedule-create.browser.mjs';
import { verifyDecisions } from './freeze-decisions.browser.mjs';

// Run with the existing loopback-only CDP driver: task-forwarding.browser.mjs --reschedules-only
export function createRescheduleBrowser({ company, satelliteCompany, task, supervisor, priya, meera, dispatch }) {
  const create = createRescheduleChecks({ companyId: company.id, task: task('reschedule-create', 'Prepare dispatch documents', [priya]) });
  const listPath = '/api/tasks/reschedule-requests';
  const inboxPath = '/api/task-reschedule-notifications';
  const stamp = new Date().toISOString();
  const roles = { employee: priya.id, supervisor: supervisor.id, admin: 'owner' };
  const makeRow = (id, taskTitle, changes = {}) => ({
    id, taskId: 'task-' + id, assignmentId: 'assignment-' + id, companyId: company.id,
    taskTitle, referenceId: 'FW-' + id.toUpperCase(), departmentId: dispatch.id, routingDepartmentIds: [dispatch.id],
    employeeId: priya.id, employeeName: priya.name, assignmentType: 'INTERNAL', requesterUserId: priya.id,
    requestedDate: '2031-02-03', reason: 'Waiting for a confirmed delivery slot.', approvedDate: null,
    effectiveDueAt: '2031-02-01T18:29:59.000Z', createdAt: stamp, frozenAt: stamp, releasedAt: null,
    stage: 'PENDING_SUPERVISOR', revision: 1, supervisorUserId: null, adminMessage: null, supervisorMessage: null,
    ...changes,
  });
  const rows = {
    approve: makeRow('approve', 'Confirm warehouse delivery'),
    reject: makeRow('reject', 'Check dispatch quantities'),
    returned: makeRow('returned', 'Recheck courier booking'),
    stale: makeRow('stale', 'Reconcile invoice copies'),
    adminNotice: makeRow('original-note', 'Confirm parcel pickup', {
      stage: 'AWAITING_SUPERVISOR_REPLY', supervisorUserId: supervisor.id, adminMessage: 'Please explain the delivery cutoff to the team.',
    }),
    employeeNotice: makeRow('employee-note', 'Review packing labels', {
      stage: 'RETURNED_TO_EMPLOYEE', releasedAt: stamp, supervisorUserId: supervisor.id,
      adminMessage: 'Internal routing instruction.', supervisorMessage: 'Please use the existing labels for today’s dispatch.',
    }),
    other: makeRow('satellite', 'Review satellite arrival list', {
      companyId: satelliteCompany.id, departmentId: 'satellite-dispatch', routingDepartmentIds: ['satellite-dispatch'],
      employeeId: meera.id, employeeName: meera.name, requesterUserId: meera.id,
    }),
    packing: makeRow('packing', 'Check carton seals', { departmentId: 'packing', routingDepartmentIds: ['packing'] }),
  };
  const notices = [];
  function addNotice(row, recipient, kind, message) {
    notices.push({ id: 'notice-' + notices.length, companyId: row.companyId, requestId: row.id, taskId: row.taskId,
      assignmentId: row.assignmentId, taskTitle: row.taskTitle, createdAt: stamp, kind, message: formatNotificationMessage(kind, message, row.stage === 'RETURNED_TO_EMPLOYEE' ? 'REPLY' : 'REJECT'), recipient, read: false });
  }
  addNotice(rows.adminNotice, 'supervisor', 'ADMIN_RETURN', rows.adminNotice.adminMessage);
  addNotice(rows.employeeNotice, 'employee', 'SUPERVISOR_MESSAGE', rows.employeeNotice.supervisorMessage);

  function project(row, role) {
    const allowedActions = (role === 'supervisor' && row.stage === 'PENDING_SUPERVISOR') ||
      (role === 'admin' && row.stage === 'PENDING_ADMIN') ? ['APPROVE', 'REJECT'] :
      role === 'supervisor' && row.supervisorUserId === supervisor.id && row.stage === 'AWAITING_SUPERVISOR_REPLY' ? ['REPLY'] : [];
    return { ...row, allowedActions, adminMessage: role === 'employee' ? null : row.adminMessage };
  }

  async function mock(url, method, body, scope, role) {
    const created = await create.mock(url, method, body, scope);
    if (created) return created;
    const { pathname, searchParams } = url;
    if (pathname === listPath) {
      assert.equal(method, 'GET');
      assert.ok(scope === company.id || (role === 'admin' && scope === satelliteCompany.id));
      const filter = searchParams.get('scope') || 'open';
      const page = Number(searchParams.get('page') || 1);
      const perPage = Number(searchParams.get('perPage') || 25);
      const matched = Object.values(rows).filter((r) => r.companyId === scope
        && (role !== 'employee' || r.requesterUserId === roles[role])
        && (filter === 'all' || (filter === 'history') === Boolean(r.releasedAt))
        && (!searchParams.get('stage') || searchParams.get('stage') === r.stage));
      return [200, { items: matched.slice((page - 1) * perPage, page * perPage).map((r) => project(r, role)), page, perPage, total: matched.length }];
    }
    if (pathname.startsWith(listPath + '/') && pathname.endsWith('/decision')) {
      const row = Object.values(rows).find((r) => pathname === listPath + '/' + r.id + '/decision');
      assert.ok(row);
      assert.equal(scope, row.companyId);
      assert.equal(method, 'POST');
      assert.ok(project(row, role).allowedActions.includes(body.action));
      assert.equal(row.revision, body.revision);
      assert.match(body.idempotencyKey, /^[a-f0-9-]{36}$/i);
      await sleep(250);
      if (row === rows.stale && row.revision === 1) {
        row.stage = 'PENDING_ADMIN';
        row.supervisorUserId = 'second-supervisor';
        row.revision++;
        return [409, { message: 'Another supervisor already reviewed this request.' }];
      }
      if (body.action === 'APPROVE') {
        assert.equal(body.message, undefined);
        if (role === 'admin') { row.stage = 'APPROVED_FROZEN'; row.approvedDate = row.requestedDate; }
        else { row.stage = 'PENDING_ADMIN'; row.supervisorUserId = supervisor.id; }
      } else {
        assert.ok(body.message.trim());
        if (role === 'admin') {
          row.stage = 'AWAITING_SUPERVISOR_REPLY';
          row.adminMessage = body.message;
          addNotice(row, 'supervisor', 'ADMIN_RETURN', body.message);
        } else {
          row.stage = body.action === 'REPLY' ? 'RETURNED_TO_EMPLOYEE' : 'SUPERVISOR_REJECTED';
          row.supervisorMessage = body.message;
          row.releasedAt = stamp;
          addNotice(row, 'employee', 'SUPERVISOR_MESSAGE', body.message);
        }
      }
      row.revision++;
      return [200, project(row, role)];
    }
    if (pathname === inboxPath) {
      const visible = notices.filter((n) => n.recipient === role && !n.read);
      return [200, { unread: visible.length, latestChangeId: visible.at(-1)?.id ?? null, previews: visible.slice(-5) }];
    }
    if (pathname.startsWith(inboxPath + '/')) {
      const notice = notices.find((n) => n.recipient === role && pathname === inboxPath + '/' + n.id + '/read');
      assert.ok(notice);
      assert.equal(method, 'PATCH');
      assert.equal(scope, notice.companyId);
      notice.read = true;
      return [200, { id: notice.id }];
    }
  }

  async function run(ctx) {
    await verifyWorkspaceFilters(ctx);
    await create.run(ctx);
    await verifyDecisions({ ...ctx, rows, notices, company, satelliteCompany, supervisor, priya });
    await verifyBell(ctx, 'supervisor', rows.adminNotice, 'ADMIN_RETURN', rows.adminNotice.adminMessage);
    await verifyBell(ctx, 'employee', rows.employeeNotice, 'SUPERVISOR_MESSAGE', rows.employeeNotice.supervisorMessage);
    assert.deepEqual(ctx.errors, []);
    console.log('PASS: Supervisor and employee notice text, scoped deep links, read acknowledgments and independent release state.');
  }

  async function verifyWorkspaceFilters({ viewport, switchRole, select, enterValue, evaluate, wait, tab, pressKey }) {
    const companyPicker = select('select[aria-label="Company"]');
    const departmentPicker = select('select[aria-label="Department"]');
    const list = select('section[aria-label="Reschedule requests"]');
    const has = (row) => '(' + list + ')?.innerText.includes(' + JSON.stringify(row.taskTitle) + ')';
    await viewport(1366);
    await switchRole('admin', '/tasks');
    await wait('(' + tab('Active Tasks') + ')?.getAttribute("aria-selected") === "true"');
    await evaluate('(' + tab('Active Tasks') + ').focus()');
    for (const [key, code, label] of [['End',35,'Freeze Tasks'], ['ArrowLeft',37,'Done Tasks'], ['Home',36,'Active Tasks'], ['ArrowLeft',37,'Freeze Tasks']]) {
      await pressKey(key, code);
      await wait('document.activeElement === (' + tab(label) + ') && (' + tab(label) + ')?.getAttribute("aria-selected") === "true"');
      assert.equal(await evaluate('new URL(location.href).searchParams.get("view")'), label.split(' ')[0].toLowerCase());
    }
    await wait('(' + companyPicker + ')?.value === "all" && ' + has(rows.other) + ' && ' + has(rows.approve));
    await enterValue(companyPicker, company.id);
    await wait('!(' + has(rows.other) + ') && ' + has(rows.approve) + ' && ' + has(rows.packing));
    await wait('Array.from((' + departmentPicker + ')?.options ?? []).some(o => o.value === "packing")');
    await enterValue(departmentPicker, 'packing');
    await wait(has(rows.packing) + ' && !(' + has(rows.approve) + ') && !(' + has(rows.other) + ')');
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
    console.log('PASS: keyboard focus and URL tab navigation; Admin combined queue, company switch and department filtering.');
  }

  async function verifyBell(ctx, role, row, kind, message) {
    const { switchRole, tap, select, wait, tab, viewport, evaluate, until, requests, screenshot } = ctx;
    const bell = select('button[aria-label^="Notifications"], button[aria-label^="Assistance notifications"]');
    const list = select('ul[aria-label="Unread reschedule notifications"]');
    const link = select('ul[aria-label="Unread reschedule notifications"] a[href*="requestId=' + row.id + '"]');
    const displayed = notices.find((notice) => notice.kind === kind && notice.requestId === row.id).message;
    const ack = select('button[aria-label="Mark as read: ' + displayed + '"]');
    const before = requests.filter((r) => r.path.endsWith('/decision')).length;
    const stage = row.stage;
    await viewport(role === 'supervisor' ? 1366 : 375);
    await switchRole(role, '/tasks');
    await wait('!!(' + bell + ')');
    await tap(bell);
    await wait('(' + list + ')?.innerText.includes(' + JSON.stringify(message) + ') && !!(' + link + ')');
    if (role === 'employee') assert.ok(!(await evaluate('document.body.innerText')).includes(row.adminMessage));
    await screenshot('reschedule-' + role + '-notice');
    await tap(link);
    await wait('location.search.includes(' + JSON.stringify('requestId=' + row.id) + ') && (' + tab('Freeze Tasks') + ')?.getAttribute("aria-selected") === "true"');
    await wait('(' + select('section[aria-label="Reschedule requests"]') + ')?.innerText.includes(' + JSON.stringify(row.taskTitle) + ')');
    assert.equal(await evaluate('new URL(location.href).searchParams.get("company")'), row.companyId);
    await tap(bell);
    await wait('!!(' + ack + ')');
    await tap(ack);
    await until(() => notices.some((n) => n.requestId === row.id && n.kind === kind && n.read), 'Addressed notice marked as read');
    await wait('!(' + ack + ')');
    assert.equal(row.stage, stage);
    assert.equal(requests.filter((r) => r.path.endsWith('/decision')).length, before);
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
  }
  return { mock, run };
}
