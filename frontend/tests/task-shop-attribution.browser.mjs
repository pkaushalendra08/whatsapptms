import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Start an isolated frontend with an unreachable API upstream. The browser serves fixtures for every API call.
const origin = new URL(process.env.TMS_BROWSER_ORIGIN || 'http://localhost:3010').origin;
assert.match(origin, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/);

const id = (number) => '40000000-0000-4000-8000-' + String(number).padStart(12, '0');
const saree = { id: id(1), name: 'Paras Saree Art', status: 'active', description: '', departments: [] };
const realEstate = { id: id(2), name: 'Paras Real Estate', status: 'active', description: '', departments: [] };
const department = (number, name) => ({ id: id(number), name, active: true });
const psaDepartment = department(3, 'Production');
const pdcDepartment = department(4, 'Production');
const shared = department(5, 'Production');
const legal = department(6, 'Legal');
const psa = { id: id(7), name: 'Shop 1', code: 'PSA', departments: [psaDepartment] };
const pdc = { id: id(8), name: 'Shop 2', code: 'PDC', departments: [pdcDepartment] };
const sareeOrganization = {
  allowsSubcategories: true,
  subcategories: [psa, pdc],
  uncategorizedDepartments: [shared],
};
const anOrganization = {
  allowsSubcategories: false,
  subcategories: [],
  uncategorizedDepartments: [legal],
};
const admin = { id: id(9), name: 'Preview Owner', email: 'admin@example.test', roles: ['ADMIN'] };
const placement = (department, shop) => ({
  departmentId: department.id, departmentName: department.name, subcategoryName: shop?.name ?? null, active: true,
});
const assignee = {
  id: id(10), name: 'Preview Employee', roles: ['EMPLOYEE'], active: true,
  companyId: saree.id, companyName: saree.name,
  organizationAssignments: [placement(psaDepartment, psa), placement(pdcDepartment, pdc), placement(shared)],
};
const staff = (number, name, company, organizationAssignments) => ({
  id: id(number), name, roles: ['EMPLOYEE'], active: true, companyId: company.id,
  companyName: company.name, organizationAssignments,
});
const psaOnly = staff(30, 'PSA Operator', saree, [placement(psaDepartment, psa)]);
const pdcOnly = staff(31, 'PDC Operator', saree, [placement(pdcDepartment, pdc)]);
const crossShop = staff(32, 'Both Shops Employee', saree, [placement(psaDepartment, psa), placement(pdcDepartment, pdc)]);
const commonPsa = staff(33, 'PSA and Shared Employee', saree, [placement(psaDepartment, psa), placement(shared)]);
const sharedOnly = staff(34, 'Shared Department Employee', saree, [placement(shared)]);
const legacy = { ...staff(35, 'Legacy Department Employee', saree, []), department: psaDepartment.name };
const supervisor = {
  ...staff(36, 'PDC Supervisor', saree, [placement(psaDepartment, psa)]),
  roles: ['SUPERVISOR'], supervisedDepartmentIds: [pdcDepartment.id], email: 'supervisor@example.test',
  memberships: [{ companyId: saree.id, companyName: saree.name, employeeId: id(36) }],
};
const estateWorker = staff(37, 'Legal Employee', realEstate, [placement(legal)]);
const peopleByCompany = new Map([
  [saree.id, [assignee, psaOnly, pdcOnly, crossShop, commonPsa, sharedOnly, legacy, supervisor]],
  [realEstate.id, [estateWorker]],
]);
const departmentIds = (person) => person.roles.includes('SUPERVISOR')
  ? person.supervisedDepartmentIds : person.organizationAssignments.map(({ departmentId }) => departmentId);
const tempPerson = (number, name, department) => ({
  id: id(number), name, companyId: saree.id, departmentId: department.id, isActive: true,
});
const psaTemp = tempPerson(40, 'PSA Temporary Worker', psaDepartment);
const pdcTemp = tempPerson(41, 'PDC Temporary Worker', pdcDepartment);
const temporaryPeople = [psaTemp, pdcTemp];
const employee = {
  ...assignee, email: 'employee@example.test',
  memberships: [{ companyId: saree.id, companyName: saree.name, employeeId: assignee.id }],
};
const users = { admin, employee, supervisor };
const task = (number, title, shopId) => ({
  id: id(number), title, shopId, referenceId: 'TASK-' + number, type: 'SIMPLE',
  status: 'IN_PROGRESS', isImportant: false, companyId: saree.id, companyName: saree.name,
  departmentId: shared.id, departmentName: shared.name, description: '',
  assignedEmployeeIds: [assignee.id], assignedEmployees: [assignee],
  assignedByName: admin.name, originalAssignerName: admin.name,
  dueDate: '2031-01-01T12:00:00.000Z', canManage: true,
});
const psaTask = task(11, 'PSA shared task', psa.id);
const psaDeadline = '2031-01-01T12:30:00.000Z';
Object.assign(psaTask, { dueDate: psaDeadline, targetQuantity: 12, quantityUnit: 'pieces' });
const pdcTask = task(12, 'PDC shared task', pdc.id);
// The UTC date is January 1, but the task editor must show January 2 in India.
pdcTask.dueDate = '2031-01-01T20:30:00.000Z';
const unassigned = task(13, 'Shared task without shop', null);
unassigned.dueDate = null;
const withoutDepartment = {
  ...task(16, 'Undated PSA task without department', psa.id),
  dueDate: null, departmentId: null, departmentName: null, originalAssignerName: null,
};
const unplacedSupervisorTask = {
  ...task(17, 'Unplaced Supervisor task', null), departmentId: null, departmentName: null,
  assignedEmployeeIds: [supervisor.id], assignedEmployees: [supervisor], canManage: false, canForward: false,
};
const records = [psaTask, pdcTask, unassigned, withoutDepartment, unplacedSupervisorTask];
const requests = [];
const writes = [];
const rosterGates = new Map();
const supervisorRepeatOnly = process.argv.includes('--supervisor-repeat-only');
let role = supervisorRepeatOnly ? 'supervisor' : 'admin';
let delayPsa;
let releasePsa;
let psaResponseFinished = false;

function holdRoster(scopeId) {
  const gate = { finished: false };
  gate.promise = new Promise((resolve) => { gate.release = resolve; });
  rosterGates.set(scopeId, gate);
  return gate;
}

async function mock(request) {
  const url = new URL(request.url);
  const route = url.pathname.slice('/api'.length);
  const headers = new Headers(request.headers);
  const companyId = headers.get('x-company-id');
  const query = Object.fromEntries(url.searchParams);
  const body = request.postData ? JSON.parse(request.postData) : undefined;
  requests.push({ route, companyId, query, method: request.method, body });
  if (route === '/auth/session') return [200, users[role]];
  if (route === '/companies') return [200, role === 'admin' ? [saree, realEstate] : [saree]];
  if (route.endsWith('/organization')) {
    if (role === 'supervisor') return [200, { ...sareeOrganization, subcategories: [pdc], uncategorizedDepartments: [] }];
    return [200, route.includes(realEstate.id) ? anOrganization : sareeOrganization];
  }
  if (route === '/employees') {
    await rosterGates.get(companyId)?.promise;
    return [200, peopleByCompany.get(companyId) ?? []];
  }
  if (route === '/tasks/assignees') {
    await rosterGates.get(query.departmentId)?.promise;
    const departmentName = [psaDepartment, pdcDepartment, shared, legal]
      .find(({ id }) => id === query.departmentId)?.name;
    const people = (peopleByCompany.get(companyId) ?? [])
      .filter((person) => departmentIds(person).includes(query.departmentId))
      .map(({ id, name, roles, active }) => ({ id, name, roles, active, department: departmentName, companyId }));
    return [200, people];
  }
  if (route === '/temporary-employees' && request.method === 'POST') {
    const department = [psaDepartment, pdcDepartment, shared].find(({ id }) => id === body.departmentId);
    if (!department || companyId !== saree.id) return [400, { message: 'Choose a department.' }];
    const created = tempPerson(42 + temporaryPeople.length, body.name, department);
    temporaryPeople.push(created);
    return [201, created];
  }
  if (route === '/temporary-employees') return [200, temporaryPeople.filter((person) =>
    person.companyId === companyId && (!query.departmentId || person.departmentId === query.departmentId))];
  if (route === '/tasks/daily-update') return [200, {
    localDate: '2030-12-31', nextRolloverAt: '2030-12-31T18:30:00.000Z', status: 'NOT_SUBMITTED',
    eligibleTaskCount: records.length, updatedTaskCount: 0, pendingTaskCount: records.length,
    canSubmit: false, receipt: null, latestUpdates: [],
  }];
  if (route === '/task-recurrences') return [200, []];
  if (route === '/tasks' && request.method === 'POST') {
    writes.push({ companyId, body });
    return [201, body.items ? { ids: body.items.map((_, index) => id(20 + index)) } : { ...psaTask, ...body }];
  }
  if (route === '/tasks') {
    if (query.shopId === psa.id && delayPsa) await delayPsa;
    const items = companyId === saree.id
      ? records.filter(({ shopId, departmentId, assignedEmployeeIds }) =>
        (!query.shopId || shopId === query.shopId) && (!query.departmentId || departmentId === query.departmentId) &&
        (!query.employeeIds || assignedEmployeeIds.includes(query.employeeIds)) &&
        (role !== 'supervisor' || assignedEmployeeIds.includes(supervisor.id)))
      : [];
    if (!query.page) return [200, items];
    return [200, { items, page: Number(query.page ?? 1), perPage: 25, total: companyId === saree.id ? 52 : 0 }];
  }
  if (route.endsWith('/updates') || route.endsWith('/assignment-history')) {
    return [200, { items: [], total: 0, page: 1, perPage: 25 }];
  }
  if (route.startsWith('/tasks/')) {
    const record = records.find(({ id }) => route === '/tasks/' + id);
    if (!record || companyId !== saree.id) return [404, { message: 'Task not found.' }];
    if (request.method === 'PATCH') {
      writes.push({ companyId, body, taskId: record.id });
      if (Object.hasOwn(body, 'dueDate')) {
        // Mirror the API's date-only input contract to check the resulting display.
        record.dueDate = /^\d{4}-\d{2}-\d{2}$/.test(body.dueDate)
          ? new Date(body.dueDate + 'T23:59:59+05:30').toISOString()
          : body.dueDate;
      }
    }
    return [200, record];
  }
  return [200, { unread: 0, previews: [] }];
}

const profile = await mkdtemp(join(tmpdir(), 'tms-task-shop-browser-'));
const browser = spawn(process.env.TMS_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', '--disable-gpu', '--disable-background-networking', '--disable-extensions',
  '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
let diagnostics = '';
browser.stderr.on('data', (chunk) => { diagnostics += chunk; });
browser.on('error', (error) => { diagnostics += error.message; });
let socket;
async function run() {
  let tab;
  for (let attempt = 0; attempt < 40 && !tab && browser.exitCode === null; attempt++) {
    try {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      tab = tabs.find(({ type }) => type === 'page');
    } catch { await sleep(250); }
  }
  assert.ok(tab, diagnostics);
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const pending = new Map();
  const errors = [];
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  socket.addEventListener('close', () => {
    for (const { reject } of pending.values()) reject(new Error(diagnostics.slice(-1600)));
  });
  socket.addEventListener('message', async ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const call = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    if (message.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = message.params;
    const url = new URL(request.url);
    const delayedPsaRequest = request.method === 'GET' && url.pathname === '/api/tasks' &&
      url.searchParams.get('shopId') === psa.id && Boolean(delayPsa);
    const rosterGate = url.pathname === '/api/tasks/assignees'
      ? rosterGates.get(url.searchParams.get('departmentId'))
      : url.pathname === '/api/employees' && rosterGates.get(new Headers(request.headers).get('x-company-id'));
    try {
      if (url.origin !== origin) await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      else if (!url.pathname.startsWith('/api/')) await send('Fetch.continueRequest', { requestId });
      else {
        const [responseCode, payload] = await mock(request);
        await send('Fetch.fulfillRequest', {
          requestId, responseCode,
          responseHeaders: [{ name: 'content-type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify(payload)).toString('base64'),
        });
      }
    } catch (error) {
      if (!/Invalid InterceptionId|Invalid Interception|Target closed/i.test(error.message)) errors.push(error.message);
    } finally {
      if (delayedPsaRequest) psaResponseFinished = true;
      if (rosterGate) rosterGate.finished = true;
    }
  });
  async function evaluate(expression) {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true });
    assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description);
    return response.result.value;
  }
  async function until(predicate, description) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await predicate()) return;
      await sleep(200);
    }
    throw new Error('Timed out waiting for ' + description);
  }
  async function wait(expression) {
    try {
      await until(() => evaluate(expression).catch(() => false), expression);
    } catch (error) {
      console.error(await evaluate('document.body.innerText.slice(0, 800)').catch(() => 'Browser unavailable'));
      throw error;
    }
  }
  const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: width < 600,
  });
  const screenshot = async (name) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(profile, name + '.png'), Buffer.from(data, 'base64'));
  };
  const navigate = (path) => send('Page.navigate', { url: origin + path });
  const select = (label) => `[...document.querySelectorAll('select')].find((node) =>
    node.getAttribute('aria-label') === ${JSON.stringify(label)} || node.labels[0]?.firstChild?.textContent.trim() === ${JSON.stringify(label)})`;
  const choose = (label, value) => evaluate(`(() => {
    const node = ${select(label)};
    if (!node || ![...node.options].some((option) => option.value === ${JSON.stringify(value)})) return false;
    node.value = ${JSON.stringify(value)};
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`).then((changed) => assert.ok(changed, 'Missing option for ' + label + ': ' + value));
  const textVisible = (value) => `document.body.innerText.includes(${JSON.stringify(value)})`;
  const taskRow = (title) => `([...document.querySelectorAll('li h2')].find((node) =>
    node.textContent.trim() === ${JSON.stringify(title)})?.closest('li'))`;
  const employeeTask = (title) => `([...document.querySelectorAll('article')].find((node) =>
    node.querySelector('p')?.textContent === ${JSON.stringify(title)}))`;
  const linkedDetails = `document.querySelector('section[aria-label="Task details"]')`;
  const conversation = `document.querySelector('section[aria-label="Task conversation"]')`;
  const type = (selector, value) => evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, ${JSON.stringify(value)});
    node.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const taskDepartment = 'Task department';
  const personSearch = 'input[placeholder="Search by name"]';
  const taskTitle = 'input[placeholder="Enter a task title"]';
  const selectedValue = (label) => `(${select(label)})?.value`;
  const optionIds = (label) => `Array.from((${select(label)})?.options ?? [], ({ value }) => value).filter(Boolean)`;
  const checkbox = (person) => `[...document.querySelectorAll('input[type="checkbox"]')].find((node) =>
    node.labels[0]?.textContent.includes(${JSON.stringify(person.name)}))`;
  const checked = (person) => `(${checkbox(person)})?.checked === true`;
  const selectedCount = (count) => `document.querySelector('[aria-labelledby="task-assignees"] [aria-live="polite"]')
    ?.innerText.trim() === ${JSON.stringify(`${count} selected`)}`;
  const chooseAssignee = async (person = assignee) => {
    await type(personSearch, person.name);
    await wait(`Boolean(${checkbox(person)})`);
    await evaluate(`(${checkbox(person)}).click()`);
  };
  const openSareeCreation = async () => {
    await navigate('/tasks/new?company=' + saree.id);
    await wait(`Boolean(${select(taskDepartment)}) && ${selectedValue('Company')} === ${JSON.stringify(saree.id)}`);
  };
  const assertAssignmentLayout = async () => {
    assert.ok(await evaluate(`(() => {
      const header = document.querySelector('section[aria-label="Task details"] header');
      const mode = header.querySelector('fieldset');
      return mode.offsetHeight < 44 && parseFloat(getComputedStyle(mode).borderRadius) >= mode.offsetHeight / 2;
    })()`), 'Assignment mode is a compact capsule');
    assert.equal(await evaluate(`document.querySelector('section[aria-label="Task details"] details:has(> textarea)').open`), false);
    assert.ok(await evaluate(`(() => {
      const title = document.querySelector(${JSON.stringify(taskTitle)});
      const titleLabel = title.labels[0].getBoundingClientRect();
      const important = [...title.closest('section').querySelectorAll('label')]
        .find((label) => label.textContent.trim() === 'Important').getBoundingClientRect();
      return important.left >= titleLabel.right &&
        Math.abs(titleLabel.top + titleLabel.height / 2 - important.top - important.height / 2) < 1;
    })()`), 'Important shares the Task title label row');
    assert.ok(await evaluate(`(() => {
      const shop = (${select('Shop')}).getBoundingClientRect();
      const department = (${select(taskDepartment)}).getBoundingClientRect();
      return shop.right <= department.left && Math.abs(shop.top - department.top) < 1;
    })()`), 'Shop and Task department are side by side');
  };
  const waitWrite = (index) => until(() => writes.length > index, 'task write #' + (index + 1));
  const waitTasks = (from, check) => until(() =>
    requests.slice(from).some((entry) => entry.route === '/tasks' && entry.method === 'GET' && check(entry)), 'matching task list request');
  const waitRoster = (from, company, department) => until(() => requests.slice(from).some((entry) =>
    entry.route === '/tasks/assignees' && entry.method === 'GET' && entry.companyId === company.id &&
      entry.query.departmentId === department.id), `${company.name} roster for ${department.id}`);
  const addTask = async (index, title, deadline) => {
    await evaluate(`[...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Add another task').click()`);
    await type(`fieldset:nth-of-type(${index}) input[required]`, title);
    const selector = `fieldset:nth-of-type(${index}) input[type="date"]`;
    assert.ok(await evaluate(`document.querySelector(${JSON.stringify(selector)})?.value === ''`));
    if (deadline) await type(selector, deadline);
  };
  const submit = async (title, destination = '/tasks') => {
    const index = writes.length;
    const button = `button[title="${title}"]`;
    await wait(`document.querySelector(${JSON.stringify(button)})?.disabled === false`);
    await click(button);
    await waitWrite(index);
    await wait(`location.pathname === ${JSON.stringify(destination)}`);
    return writes[index];
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `const role = sessionStorage.getItem('task-shop-test-role') || ${JSON.stringify(role)};
      localStorage.setItem('ems-session-v2', JSON.stringify({ revision: role, token: 'preview-' + role, user: ${JSON.stringify(users)}[role] }));`,
  });

  const repeatFrequency = 'Repeat frequency';
  const scheduleTitle = 'Schedule repeat task';
  const repeatGroup = (legend) => `[...document.querySelectorAll('fieldset')].find((group) =>
    group.querySelector(':scope > legend')?.textContent === ${JSON.stringify(legend)})`;
  const repeatButtons = (legend) => `Array.from((${repeatGroup(legend)})?.querySelectorAll('button') ?? [])`;
  const dayButton = (legend, label) => `(${repeatButtons(legend)}).find((button) => button.textContent.trim() === ${JSON.stringify(label)})`;
  const week = 'Days of the week';
  const monthDropdown = `(${repeatGroup('Days of the month')})?.querySelector('details')`;
  const monthOptions = `Array.from((${monthDropdown})?.querySelectorAll('input[type="checkbox"]') ?? [])`;

  async function verifySupervisorRepeats() {
    await click('button[aria-label="Open navigation"]');
    await wait(`document.querySelector('aside[data-open="true"] nav button[aria-label="Repeat Task"]')?.getBoundingClientRect().left >= 0`);
    await screenshot('supervisor-repeat-navigation');
    await click('nav button[aria-label="Repeat Task"]');
    const createRepeat = 'a[aria-label="Create Repeat Task"]';
    for (const frequency of ['DAILY', 'WEEKLY', 'MONTHLY']) {
      await viewport(frequency === 'WEEKLY' ? 1280 : 375, 812);
      await wait(`location.pathname === '/tasks/repeat' && Boolean(document.querySelector('${createRepeat}'))`);
      await click(createRepeat);
      await wait(`${selectedValue(repeatFrequency)} === 'DAILY'`);
      await type(taskTitle, 'Supervisor ' + frequency);
      await wait(`Boolean(document.querySelector('${personSearch}'))`);
      await chooseAssignee(pdcOnly);
      await choose(repeatFrequency, frequency);
      if (frequency === 'WEEKLY') {
        await click('button[title="Schedule repeat task"]');
        await wait(textVisible('Choose at least one day of the week.'));
        await evaluate(`(${dayButton(week, 'Mon')}).click()`);
        await screenshot('supervisor-repeat-weekly');
      }
      if (frequency === 'MONTHLY') {
        await evaluate(`(${monthDropdown}).querySelector('summary').click()`);
        await evaluate(`(${monthOptions})[14].click()`);
      }
      const scheduled = await submit(scheduleTitle, '/tasks/repeat');
      assert.equal(scheduled.companyId, saree.id);
      assert.equal(scheduled.body.departmentId, pdcDepartment.id);
      assert.deepEqual(scheduled.body.assignedEmployeeIds, [pdcOnly.id]);
      assert.equal(scheduled.body.repeat.frequency, frequency);
      if (frequency === 'WEEKLY') assert.deepEqual(scheduled.body.repeat.weekdays, [1]);
      if (frequency === 'MONTHLY') assert.deepEqual(scheduled.body.repeat.monthDays, [15]);
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
    }
  }

  if (supervisorRepeatOnly) {
    await viewport(375, 812);
    await navigate('/tasks');
    await wait(`Boolean(${taskRow(unplacedSupervisorTask.title)})`);
    await verifySupervisorRepeats();
    assert.deepEqual(errors, []);
    console.log('PASS: Supervisor daily, weekly and monthly repeat-task creation.');
    console.log('Screenshots: ' + profile);
    return;
  }

  await viewport(1280, 850);
  await navigate('/tasks');
  await wait(textVisible(unassigned.title));
  assert.ok(await evaluate(`${taskRow(unassigned.title)}.innerText.includes('No deadline')`));
  assert.ok(await evaluate(`${taskRow(psaTask.title)}.querySelector('time')?.dateTime === ${JSON.stringify(psaDeadline)}`));
  assert.equal(await evaluate(`${taskRow(psaTask.title)}.querySelector('time').textContent`), '01 Jan 2031');
  await wait(`Boolean(${select('Shop')})`);
  await wait(`Boolean(${taskRow(psaTask.title)}) && Boolean(${taskRow(pdcTask.title)})`);
  assert.equal(await evaluate(`[...(${select('Shop')}).options].find((option) =>
    option.value === ${JSON.stringify(psa.id)})?.text`), 'PSA — Shop 1 · ' + saree.name);
  assert.equal(await evaluate(`(${select('Shop')}).selectedOptions[0].text`), 'All shops');
  await screenshot('desktop-shop-filter');
  await waitTasks(0, ({ companyId, query }) => companyId === saree.id && !Object.hasOwn(query, 'page') && !Object.hasOwn(query, 'shopId'));
  const beforeSaree = requests.length;
  await choose('Company', saree.id);
  await waitTasks(beforeSaree, ({ companyId, query }) => companyId === saree.id && query.page === '1');
  await wait('document.querySelector("[aria-label=\x27Next page\x27]")?.disabled === false');
  const nextPage = requests.length;
  await click('button[aria-label="Next page"]');
  await waitTasks(nextPage, ({ query }) => query.page === '2');
  await choose('Department', psaDepartment.id);
  const beforePsa = requests.length;
  delayPsa = new Promise((resolve) => { releasePsa = resolve; });
  await choose('Shop', psa.id);
  await waitTasks(beforePsa, ({ query }) => query.shopId === psa.id && query.page === '1');
  const beforePdc = requests.length;
  await choose('Shop', pdc.id);
  await waitTasks(beforePdc, ({ query }) => query.shopId === pdc.id && query.page === '1' && !Object.hasOwn(query, 'departmentId'));
  await wait(textVisible(pdcTask.title));
  releasePsa();
  await until(() => psaResponseFinished, 'completion or cancellation of the stale PSA response');
  assert.ok(await evaluate(textVisible(pdcTask.title)));
  assert.ok(!await evaluate(textVisible(psaTask.title)));
  const beforeAn = requests.length;
  await choose('Company', realEstate.id);
  await waitTasks(beforeAn, ({ companyId, query }) => companyId === realEstate.id && !Object.hasOwn(query, 'shopId'));
  await wait(`!(${select('Shop')}) && !(${textVisible(pdcTask.title)})`);

  await openSareeCreation();
  await wait(`Boolean(${select('Filter by department')})`);
  await choose('Filter by department', psaDepartment.id);
  await wait(`Boolean(${checkbox(psaOnly)}) && !(${checkbox(pdcOnly)})`);
  assert.equal(await evaluate(selectedValue(taskDepartment)), '', 'Filtering people does not place the task');
  await choose('Filter by department', '');

  assert.ok(await evaluate(`(${select('Shop')}).compareDocumentPosition(${select(taskDepartment)}) & Node.DOCUMENT_POSITION_FOLLOWING`));
  await choose('Shop', psa.id);
  await wait(`Boolean(${checkbox(psaOnly)}) && !(${checkbox(pdcOnly)})`);
  assert.deepEqual(await evaluate(`${optionIds(taskDepartment)}.sort()`), [psaDepartment.id, shared.id].sort());
  const beforePsaDepartment = requests.length;
  await choose(taskDepartment, psaDepartment.id);
  await waitRoster(beforePsaDepartment, saree, psaDepartment);
  await wait(`Boolean(${checkbox(psaOnly)}) && !(${checkbox(sharedOnly)})`);
  await chooseAssignee(psaOnly);
  await wait(`${checked(psaOnly)} && ${selectedCount(1)}`);
  await chooseAssignee(psaOnly);
  await wait(`${selectedCount(0)} && ${selectedValue(taskDepartment)} === ${JSON.stringify(psaDepartment.id)} &&
    ${selectedValue('Shop')} === ${JSON.stringify(psa.id)}`);
  await chooseAssignee(psaOnly);
  await assertAssignmentLayout();
  await screenshot('desktop-task-assignment');
  await type(taskTitle, 'PSA task from shop and department');
  const psaSelection = await submit('Assign task');
  assert.equal(psaSelection.companyId, saree.id);
  assert.deepEqual(psaSelection.body, {
    title: 'PSA task from shop and department', description: '', isImportant: false,
    departmentId: psaDepartment.id, assignedEmployeeIds: [psaOnly.id],
  });

  await openSareeCreation();
  await choose('Shop', psa.id);
  const stalePsa = holdRoster(psaDepartment.id);
  const beforeStaleRoster = requests.length;
  await choose(taskDepartment, psaDepartment.id);
  await waitRoster(beforeStaleRoster, saree, psaDepartment);
  await choose('Shop', pdc.id);
  await wait(`${selectedValue(taskDepartment)} === '' && Boolean(${checkbox(pdcOnly)}) && !(${checkbox(psaOnly)})`);
  assert.deepEqual(await evaluate(`${optionIds(taskDepartment)}.sort()`), [pdcDepartment.id, shared.id].sort());
  const beforePdcDepartment = requests.length;
  await choose(taskDepartment, pdcDepartment.id);
  await waitRoster(beforePdcDepartment, saree, pdcDepartment);
  await wait(`Boolean(${checkbox(pdcOnly)}) && !(${checkbox(sharedOnly)})`);
  stalePsa.release();
  await until(() => stalePsa.finished, 'completion or cancellation of stale PSA department roster');
  rosterGates.delete(psaDepartment.id);
  assert.ok(await evaluate(`Boolean(${checkbox(pdcOnly)}) && !(${checkbox(psaOnly)})`));
  await chooseAssignee(pdcOnly);
  await type(taskTitle, 'PDC task from shop and department');
  const pdcSelection = await submit('Assign task');
  assert.deepEqual(pdcSelection.body, {
    title: 'PDC task from shop and department', description: '', isImportant: false,
    departmentId: pdcDepartment.id, assignedEmployeeIds: [pdcOnly.id],
  });

  await openSareeCreation();
  const inferredRoster = holdRoster(psaDepartment.id);
  const beforeInference = requests.length;
  await chooseAssignee(psaOnly);
  await waitRoster(beforeInference, saree, psaDepartment);
  await wait(`${selectedCount(1)} && ${selectedValue(taskDepartment)} === ${JSON.stringify(psaDepartment.id)} &&
    ${selectedValue('Shop')} === ${JSON.stringify(psa.id)}`);
  inferredRoster.release();
  await until(() => inferredRoster.finished, 'completion of inferred PSA department roster');
  rosterGates.delete(psaDepartment.id);
  await wait(`${checked(psaOnly)} && ${selectedCount(1)}`);
  await chooseAssignee(commonPsa);
  await type(personSearch, '');
  await wait(`${checked(psaOnly)} && ${checked(commonPsa)} && ${selectedCount(2)}`);
  await chooseAssignee(commonPsa);
  await type(personSearch, '');
  await wait(`${checked(psaOnly)} && ${selectedCount(1)} && ${selectedValue(taskDepartment)} === ${JSON.stringify(psaDepartment.id)}`);
  await chooseAssignee(commonPsa);
  await type(taskTitle, 'Direct selection retains the PSA employee');
  const inferred = await submit('Assign task');
  assert.equal(inferred.body.departmentId, psaDepartment.id);
  assert.deepEqual(inferred.body.assignedEmployeeIds, [psaOnly.id, commonPsa.id]);
  assert.equal(Object.hasOwn(inferred.body, 'shopId'), false);

  await openSareeCreation();
  for (const shopChoice of ['', psa.id]) {
    if (shopChoice) await choose('Shop', shopChoice);
    await chooseAssignee(psaOnly);
    await wait(`${checked(psaOnly)} && ${selectedCount(1)} && ${selectedValue(taskDepartment)} === ${JSON.stringify(psaDepartment.id)} &&
      ${selectedValue('Shop')} === ${JSON.stringify(psa.id)}`);
    await chooseAssignee(psaOnly);
    await wait(`${selectedCount(0)} && ${selectedValue(taskDepartment)} === '' && ${selectedValue('Shop')} === ${JSON.stringify(shopChoice)}`);
    await type(personSearch, '');
  }

  await openSareeCreation();
  await chooseAssignee(psaOnly);
  await wait(`${checked(psaOnly)} && ${selectedValue(taskDepartment)} === ${JSON.stringify(psaDepartment.id)}`);
  await chooseAssignee(psaTemp);
  await wait(`${checked(psaTemp)} && ${selectedCount(2)}`);
  await chooseAssignee(psaOnly);
  await type(personSearch, '');
  await wait(`${checked(psaTemp)} && ${selectedCount(1)} && ${selectedValue(taskDepartment)} === ${JSON.stringify(psaDepartment.id)}`);
  await chooseAssignee(psaTemp);
  await wait(`${selectedCount(0)} && ${selectedValue(taskDepartment)} === '' && ${selectedValue('Shop')} === ''`);

  await openSareeCreation();
  await chooseAssignee(crossShop);
  await wait(`${checked(crossShop)} && ${selectedCount(1)}`);
  assert.equal(await evaluate(selectedValue(taskDepartment)), '', 'One multi-placement employee is ambiguous');
  assert.equal(await evaluate(selectedValue('Shop')), '');
  const beforeSharedInference = requests.length;
  await chooseAssignee(commonPsa);
  await waitRoster(beforeSharedInference, saree, psaDepartment);
  await type(personSearch, '');
  await wait(`${checked(crossShop)} && ${checked(commonPsa)} && ${selectedCount(2)} &&
    ${selectedValue(taskDepartment)} === ${JSON.stringify(psaDepartment.id)} && ${selectedValue('Shop')} === ${JSON.stringify(psa.id)}`);
  await type(taskTitle, 'Two employees share one compatible department');
  const common = await submit('Assign task');
  assert.equal(common.body.departmentId, psaDepartment.id);
  assert.deepEqual(common.body.assignedEmployeeIds, [crossShop.id, commonPsa.id]);

  await openSareeCreation();
  const beforeAmbiguity = requests.length;
  await chooseAssignee(crossShop);
  await chooseAssignee(sharedOnly);
  await chooseAssignee(legacy);
  await wait(`${checked(legacy)} && ${selectedCount(3)}`);
  for (const person of [crossShop, sharedOnly]) {
    await type(personSearch, person.name);
    await wait(`${checked(person)} && ${selectedCount(3)}`);
  }
  assert.equal(await evaluate(selectedValue(taskDepartment)), '', 'Incompatible and legacy placements stay unresolved');
  assert.equal(await evaluate(selectedValue('Shop')), '');
  assert.equal(requests.slice(beforeAmbiguity).some(({ route }) => route === '/tasks/assignees'), false);
  await type(taskTitle, 'Unresolved employees remain assigned');
  const unresolved = await submit('Assign task');
  assert.equal(unresolved.body.departmentId, null);
  assert.equal(Object.hasOwn(unresolved.body, 'shopId'), false);
  assert.deepEqual(unresolved.body.assignedEmployeeIds, [crossShop.id, sharedOnly.id, legacy.id]);

  await openSareeCreation();
  const beforeSupervisor = requests.length;
  await chooseAssignee(supervisor);
  await waitRoster(beforeSupervisor, saree, pdcDepartment);
  await wait(`${checked(supervisor)} && ${selectedCount(1)} &&
    ${selectedValue(taskDepartment)} === ${JSON.stringify(pdcDepartment.id)} && ${selectedValue('Shop')} === ${JSON.stringify(pdc.id)}`);
  await type(personSearch, '');
  await wait(`Boolean(${checkbox(pdcOnly)}) && !(${checkbox(psaOnly)})`);
  await type(taskTitle, 'Supervisor assignment follows the managed department');
  const supervisorSelection = await submit('Assign task');
  assert.equal(supervisorSelection.body.departmentId, pdcDepartment.id);
  assert.deepEqual(supervisorSelection.body.assignedEmployeeIds, [supervisor.id]);

  await openSareeCreation();
  await choose('Shop', psa.id);
  await choose(taskDepartment, psaDepartment.id);
  await chooseAssignee(psaTemp);
  await chooseAssignee(crossShop);
  await wait(`${checked(crossShop)} && ${selectedCount(2)}`);
  await choose('Shop', pdc.id);
  await wait(`${selectedValue(taskDepartment)} === '' && ${checked(crossShop)} && ${selectedCount(1)}`);
  await type(personSearch, '');
  assert.ok(!await evaluate(`Boolean(${checkbox(psaTemp)})`));
  await evaluate(`[...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Add Temporary Employee').click()`);
  await wait('Boolean(document.querySelector("dialog[open]"))');
  assert.deepEqual(await evaluate(`${optionIds('Department')}.sort()`), [pdcDepartment.id, shared.id].sort());
  await choose('Department', pdcDepartment.id);
  const addedTemporary = { name: 'Added PDC Worker' };
  await type('dialog input', addedTemporary.name);
  await click('dialog button[type="submit"]');
  await wait(`!document.querySelector('dialog[open]') && ${selectedValue(taskDepartment)} === ${JSON.stringify(pdcDepartment.id)} &&
    ${checked(crossShop)} && ${selectedCount(1)} && Boolean(${checkbox(pdcTemp)}) && (${checkbox(addedTemporary)})?.checked === false`);
  assert.ok(!await evaluate(`Boolean(${checkbox(psaTemp)})`));
  await chooseAssignee(addedTemporary);
  await wait(`${checked(addedTemporary)} && ${selectedCount(2)}`);
  await type(taskTitle, 'Temporary assignment follows the new shop');
  const temporarySelection = await submit('Assign task');
  assert.deepEqual(temporarySelection.body.assignedEmployeeIds, [crossShop.id]);
  assert.deepEqual(temporarySelection.body.temporaryEmployeeIds, [temporaryPeople.at(-1).id]);
  assert.equal(temporarySelection.body.departmentId, pdcDepartment.id);
  assert.equal(Object.hasOwn(temporarySelection.body, 'shopId'), false);

  await viewport(360, 800);
  await openSareeCreation();
  await wait(`Boolean(${select('Shop')})`);
  await assertAssignmentLayout();
  assert.ok(await evaluate(`(() => {
    const company = (${select('Company')});
    const header = document.querySelector('section[aria-label="Task details"] header');
    const picker = company.getBoundingClientRect();
    const mode = header.querySelector('fieldset').getBoundingClientRect();
    const heading = header.querySelector('h2').getBoundingClientRect();
    const back = header.querySelector('a[title="Back to Tasks"]').getBoundingClientRect();
    const center = (rect) => rect.top + rect.height / 2;
    return header.contains(company) && picker.width < 176 && mode.right <= picker.left &&
      Math.abs(center(mode) - center(picker)) < 1 &&
      heading.right <= back.left && Math.abs(center(heading) - center(back)) < 1;
  })()`), 'The mobile header aligns the heading with Back and the assignment mode with Company');
  await choose(taskDepartment, shared.id);
  await choose('Shop', psa.id);
  await type('input[placeholder="Enter a task title"]', 'New PSA batch task');
  await type('input[type="date"]', '2031-01-01');
  await chooseAssignee();
  await addTask(1, 'Second PSA batch task', '2031-01-03');
  await addTask(2, 'Undated PSA batch task');
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
  await screenshot('mobile-shop-editor');
  const mixedBatch = await submit('Assign task');
  assert.deepEqual(mixedBatch.body.items.map(({ shopId, departmentId }) => [shopId, departmentId]),
    [[psa.id, shared.id], [psa.id, shared.id], [psa.id, shared.id]]);
  assert.equal(mixedBatch.body.items[0].dueDate, '2031-01-01');
  assert.equal(mixedBatch.body.items[1].dueDate, '2031-01-03');
  assert.equal(Object.hasOwn(mixedBatch.body.items[2], 'dueDate'), false);

  await openSareeCreation();
  await choose('Shop', 'no-shop');
  await chooseAssignee(sharedOnly);
  await wait(`${checked(sharedOnly)} && ${selectedValue(taskDepartment)} === ${JSON.stringify(shared.id)}`);
  await type(taskTitle, 'Shared department with explicitly no shop');
  const explicitlyUnattributed = await submit('Assign task');
  assert.equal(explicitlyUnattributed.body.departmentId, shared.id);
  assert.equal(explicitlyUnattributed.body.shopId, null);

  await openSareeCreation();
  await choose(taskDepartment, pdcDepartment.id);
  await wait(`${selectedValue('Shop')} === ${JSON.stringify(pdc.id)} && Boolean(${checkbox(pdcOnly)})`);
  await type('input[placeholder="Enter a task title"]', 'New derived PDC task');
  await type('input[type="date"]', '2031-01-01');
  await chooseAssignee();
  const datedSingle = await submit('Assign task');
  assert.equal(datedSingle.body.departmentId, pdcDepartment.id);
  assert.equal(Object.hasOwn(datedSingle.body, 'shopId'), false);
  assert.equal(datedSingle.body.dueDate, '2031-01-01');

  for (const choice of [undefined, 'no-shop', pdc.id]) {
    await navigate('/tasks/' + psaTask.id + '/edit');
    await wait(`(${select('Shop')})?.value === ${JSON.stringify(psa.id)}`);
    if (choice !== undefined) await choose('Shop', choice);
    const { body, taskId } = await submit('Save changes');
    assert.equal(body.shopId, choice === 'no-shop' ? null : choice);
    assert.equal(Object.hasOwn(body, 'shopId'), choice !== undefined);
    assert.equal(taskId, psaTask.id);
    assert.deepEqual(body.assignedEmployeeIds, [assignee.id]);
    assert.equal(Object.hasOwn(body, 'targetQuantity'), false);
    assert.equal(Object.hasOwn(body, 'quantityUnit'), false);
    assert.equal(Object.hasOwn(body, 'dueDate'), false);
    assert.equal(psaTask.dueDate, psaDeadline);
  }
  await navigate('/tasks/' + unassigned.id + '/edit');
  await wait(`${selectedValue('Shop')} === 'no-shop' && ${textVisible('No deadline')}`);
  const undatedEdit = await submit('Save changes');
  assert.equal(Object.hasOwn(undatedEdit.body, 'dueDate'), false);

  await navigate('/tasks/' + pdcTask.id + '/edit');
  await wait(`${selectedValue('Shop')} === ${JSON.stringify(pdc.id)} &&
    document.querySelector('input[type="date"]')?.value === '2031-01-02'`);
  await type('input[type="date"]', '');
  const clearedEdit = await submit('Save changes');
  assert.equal(clearedEdit.body.dueDate, null);
  assert.equal(pdcTask.dueDate, null);

  await navigate('/tasks/' + psaTask.id + '/edit');
  await wait(`document.querySelector('input[type="date"]')?.value === '2031-01-01'`);
  await type('input[type="date"]', '2031-01-02');
  const changedEdit = await submit('Save changes');
  assert.equal(changedEdit.body.dueDate, '2031-01-02');
  assert.equal(psaTask.dueDate, '2031-01-02T18:29:59.000Z');

  const beforeEmployee = requests.length;
  await navigate('/employees/' + assignee.id + '?company=' + saree.id);
  await wait(`${employeeTask(unassigned.title)}?.innerText.includes('No deadline')`);
  assert.match(await evaluate(`${employeeTask(psaTask.title)}.innerText`), /Due:? .+11:59(?::59)?\s*pm/i);
  await waitTasks(beforeEmployee, ({ companyId, query }) => companyId === saree.id && query.employeeIds === assignee.id);

  await viewport(1280, 850);
  await openSareeCreation();
  await wait(`Boolean(${select('Shop')})`);
  await choose(taskDepartment, shared.id);
  await choose('Shop', psa.id);
  await chooseAssignee(assignee);
  await wait(`${checked(assignee)} && ${selectedCount(1)}`);
  const draftDescription = 'Instructions before company switch';
  const draftTitle = 'Draft before company switch';
  const draftNote = 'section[aria-label="Task details"] textarea';
  const draftImportance = 'section[aria-label="Task details"] input[type="checkbox"]';
  await type(taskTitle, draftTitle);
  const descriptionToggle = 'section[aria-label="Task details"] details:has(> textarea) > summary';
  assert.equal(await evaluate(`document.querySelector('${descriptionToggle}').parentElement.open`), false);
  await click(descriptionToggle);
  await type(draftNote, draftDescription);
  await click(descriptionToggle);
  assert.equal(await evaluate(`document.querySelector('${descriptionToggle}').parentElement.open`), false);
  await type('input[type="date"]', '2031-01-03');
  await click(draftImportance);
  await addTask(1, 'Additional draft before company switch');
  await evaluate('void (window.originalTaskForm = document.querySelector("main form"))');
  const estateRoster = holdRoster(realEstate.id);
  const beforeCompanySwitch = requests.length;
  await choose('Company', realEstate.id);
  await until(() => requests.slice(beforeCompanySwitch).some(({ route, companyId }) =>
    route === '/employees' && companyId === realEstate.id), 'the new company employee roster request');
  await wait(`${selectedCount(0)} && !(${checkbox(assignee)}) && !${textVisible('Loading task')}`);
  const readDraft = () => evaluate(`({
    sameForm: Boolean(window.originalTaskForm) && window.originalTaskForm === document.querySelector('main form'),
    title: document.querySelector(${JSON.stringify(taskTitle)})?.value,
    note: document.querySelector(${JSON.stringify(draftNote)})?.value,
    deadline: document.querySelector('input[type="date"]')?.value,
    important: document.querySelector(${JSON.stringify(draftImportance)})?.checked,
    additional: document.querySelector('fieldset input[required]')?.value,
  })`);
  const expectedDraft = {
    sameForm: true, title: draftTitle, note: draftDescription, deadline: '2031-01-03',
    important: true, additional: 'Additional draft before company switch',
  };
  assert.deepEqual(await readDraft(), expectedDraft);
  assert.ok(await evaluate('document.querySelector(\'button[title="Assign task"]\')?.disabled'));
  await screenshot('desktop-company-switch-loading-roster');
  estateRoster.release();
  await until(() => estateRoster.finished, 'completion of the new company employee roster');
  rosterGates.delete(realEstate.id);
  await wait(`!(${select('Shop')}) && Boolean((${select(taskDepartment)})?.querySelector('option[value="${legal.id}"]'))`);
  await wait(`Boolean(${checkbox(estateWorker)}) && ${selectedCount(0)} && ${selectedValue(taskDepartment)} === ''`);
  assert.deepEqual(await readDraft(), expectedDraft);
  const beforeLegalRoster = requests.length;
  await chooseAssignee(estateWorker);
  await waitRoster(beforeLegalRoster, realEstate, legal);
  await wait(`${checked(estateWorker)} && ${selectedCount(1)} && ${selectedValue(taskDepartment)} === ${JSON.stringify(legal.id)} && !(${select('Shop')})`);
  await evaluate(`[...document.querySelectorAll('fieldset button')].find((node) => node.textContent.trim() === 'Remove task 2').click()`);
  await type('input[type="date"]', '');
  const undatedSingle = await submit('Assign task');
  assert.equal(undatedSingle.companyId, realEstate.id);
  assert.equal(undatedSingle.body.title, draftTitle);
  assert.equal(undatedSingle.body.description, draftDescription);
  assert.equal(undatedSingle.body.isImportant, true);
  assert.equal(undatedSingle.body.departmentId, legal.id);
  assert.deepEqual(undatedSingle.body.assignedEmployeeIds, [estateWorker.id]);
  assert.equal(Object.hasOwn(undatedSingle.body, 'shopId'), false);
  assert.equal(Object.hasOwn(undatedSingle.body, 'dueDate'), false);

  await viewport(390, 844);
  await navigate('/tasks/new?company=' + realEstate.id);
  await wait(`!(${select('Shop')}) && Boolean((${select(taskDepartment)})?.querySelector('option[value="${legal.id}"]'))`);
  await choose(taskDepartment, legal.id);
  await type('input[placeholder="Enter a task title"]', 'First undated AN batch task');
  await chooseAssignee(estateWorker);
  await addTask(1, 'Second undated AN batch task');
  const undatedBatch = await submit('Assign task');
  assert.equal(undatedBatch.body.items.length, 2);
  assert.ok(undatedBatch.body.items.every((item) => !Object.hasOwn(item, 'dueDate')));

  const openRepeat = async () => {
    await openSareeCreation();
    await evaluate('document.querySelectorAll(\'input[name="assignment-mode"]\')[1].click()');
    await wait(`Boolean(${select(repeatFrequency)})`);
    await assertAssignmentLayout();
    const start = await evaluate(`(() => {
      const input = (${repeatGroup('Repeat schedule')}).querySelector('input[type="date"]');
      return { value: input.value, required: input.required };
    })()`);
    assert.deepEqual(start, { value: '', required: false });
    assert.ok(!await evaluate(textVisible('Add another task')));
  };

  await viewport(1280, 850);
  await openRepeat();
  await choose(repeatFrequency, 'WEEKLY');
  await wait(`(${repeatButtons(week)}).length === 7`);
  assert.deepEqual(await evaluate(`(${repeatButtons(week)}).map((button) => button.textContent.trim())`),
    ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
  assert.equal(await evaluate(`new Set((${repeatButtons(week)}).map((button) => getComputedStyle(button).borderColor)).size`), 7);
  await evaluate(`(${dayButton(week, 'Mon')}).click()`);
  await evaluate(`(${dayButton(week, 'Sun')}).click()`);
  assert.deepEqual(await evaluate(`(${repeatButtons(week)}).filter((button) => button.ariaPressed === 'true').map((button) => button.textContent.trim())`), ['Mon', 'Sun']);
  await screenshot('desktop-repeat-weekdays');
  await type(taskTitle, 'Weekly repeat without a start');
  await chooseAssignee(psaOnly);
  const weekly = await submit(scheduleTitle, '/tasks/repeat');
  assert.deepEqual(weekly.body.repeat, { frequency: 'WEEKLY', weekdays: [0, 1], endDate: null, dueAfterDays: null, dueTime: null });

  await viewport(360, 800);
  await openRepeat();
  await screenshot('mobile-repeat-editor');
  await choose(repeatFrequency, 'MONTHLY');
  await wait(`(${monthDropdown})?.open === false && (${monthOptions}).length === 31`);
  await evaluate(`(${monthDropdown}).querySelector('summary').click()`);
  await wait(`(${monthDropdown}).open`);
  assert.deepEqual(await evaluate(`(${monthOptions}).map((input) => input.labels[0].textContent.trim())`),
    Array.from({ length: 31 }, (_, index) => String(index + 1)));
  for (const day of [31, 1, 29]) await evaluate(`(${monthOptions})[${day - 1}].click()`);
  await evaluate(`(${monthDropdown}).querySelector('summary').click()`);
  await wait(`!(${monthDropdown}).open && (${monthDropdown}).querySelector('summary').textContent.trim() === '1, 29, 31'`);
  await choose('If the month is shorter', 'LAST_DAY');
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
  await evaluate(`(${repeatGroup('Repeat schedule')}).scrollIntoView({ block: 'start' })`);
  await screenshot('mobile-repeat-month-days');
  await type(taskTitle, 'Monthly repeat without a start');
  await chooseAssignee(psaOnly);
  const monthly = await submit(scheduleTitle, '/tasks/repeat');
  assert.deepEqual(monthly.body.repeat, { frequency: 'MONTHLY', monthDays: [1, 29, 31], missingDatePolicy: 'LAST_DAY',
    endDate: null, dueAfterDays: null, dueTime: null });

  role = 'supervisor';
  await evaluate(`sessionStorage.setItem('task-shop-test-role', 'supervisor')`);
  await navigate('/tasks');
  await wait(`Boolean(${taskRow(unplacedSupervisorTask.title)})`);
  assert.equal(await evaluate(`Boolean(${taskRow(unplacedSupervisorTask.title)}.querySelector('button[title="Forward task"]'))`), false);

  await verifySupervisorRepeats();

  role = 'employee';
  await evaluate(`sessionStorage.setItem('task-shop-test-role', 'employee')`);
  await navigate('/tasks?taskId=' + withoutDepartment.id);
  await wait(`${taskRow(withoutDepartment.title)}?.innerText.includes('No deadline') &&
    (${linkedDetails})?.innerText.includes(${JSON.stringify(saree.name + ' · PSA — Shop 1')})`);
  await navigate('/tasks/' + withoutDepartment.id + '/edit');
  await wait(`(${conversation})?.innerText.includes('No deadline') &&
    (${conversation})?.innerText.includes(${JSON.stringify(saree.name)}) &&
    (${conversation})?.innerText.includes('PSA — Shop 1') &&
    (${conversation})?.innerText.includes('Preview Employee') &&
    (${conversation})?.innerText.includes('Task assigner: Preview Owner')`);
  await screenshot('mobile-undated-employee-task');
  assert.deepEqual(errors, []);
  console.log('PASS: Admin assignment company switching, placement, temporary assignments, one-time batch and saved-shop writes, weekly and monthly repeat requests, and unplaced-task forwarding.');
  console.log('Screenshots: ' + profile);
}

try {
  await run();
} catch (error) {
  console.error('Browser diagnostics:', diagnostics.slice(-1500));
  throw error;
} finally {
  releasePsa?.();
  for (const gate of rosterGates.values()) gate.release();
  socket?.close();
  browser.kill();
}
