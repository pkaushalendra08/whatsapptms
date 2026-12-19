import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionStore, parseSessionUser, SESSION_KEY } from '../src/app/lib/session-store.ts';
import { createApiTransport, isAuthenticationFailure, logoutSession } from '../src/app/lib/api-transport.ts';
import { createSessionRefresher } from '../src/app/lib/session-refresh.ts';
import { createRequestSequence } from '../src/app/lib/request-sequence.ts';
import {
  createNavigationTracker,
  routeKey,
  sectionForPath,
} from '../src/app/lib/navigation-state.ts';
import {
  canAccessWorkspaceSection,
  canAccessWorkspacePath,
  getSectionPath,
  getWorkspaceLandingPath,
  getWorkspaceNavItems,
} from '../src/app/lib/workspace.ts';
import { loadEmployeeDetailRequests } from '../src/app/lib/employee-detail-requests.ts';
import { formatRoleName, formatRoleNames } from '../src/app/lib/roles.mjs';

const user = { id: 'synthetic-A', name: 'A', email: 'a@tms.invalid', roles: ['EMPLOYEE'] };
function setup() {
  const values = new Map();
  let revision = 0;
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  const makeStore = () =>
    createSessionStore(
      storage,
      () => {},
      () => `revision-${++revision}`,
    );
  const store = makeStore();
  store.save('synthetic-token-A', user);
  return { values, store, makeStore };
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const response = (status, value) =>
  new Response(status === 204 ? null : JSON.stringify(value), { status });
function transport(store, fetcher) {
  return createApiTransport(
    '/synthetic-api',
    {
      token: () => store.read().token,
      identity: store.identity,
      clear: store.clear,
      observe: store.updateUser,
      validUser: (data) => parseSessionUser(data)?.id === user.id,
    },
    fetcher,
  );
}

test('authenticated multipart uploads keep the browser boundary and photo reads return a blob', async () => {
  const { store } = setup();
  const upload = new FormData();
  upload.set('action', 'COMPLETED');
  upload.set('photo', new File(['fixture'], 'proof.png', { type: 'image/png' }));
  const request = transport(store, async (path, init) => {
    assert.equal(init.headers.get('authorization'), 'Bearer synthetic-token-A');
    if (path.endsWith('/progress')) {
      assert.equal(init.body, upload);
      assert.equal(init.headers.has('content-type'), false);
      return response(201, { status: 'COMPLETED' });
    }
    return new Response(new Blob(['fixture'], { type: 'image/png' }));
  });
  await request('/tasks/synthetic/progress', { method: 'POST', body: upload });
  const photo = await request('/tasks/synthetic/updates/event/photo', undefined, undefined, 'blob');
  assert.equal(photo.type, 'image/png');
  assert.equal(await photo.text(), 'fixture');
});

test('logout clears compatibility data and scope; signed-out tombstone blocks legacy resurrection', () => {
  const { store, values, makeStore } = setup();
  values.set('ems-dashboard-person-scope', 'private-scope');
  store.clear();
  for (const key of [
    'ems-token',
    'token',
    'ems-user',
    'roles',
    'email',
    'companyKey',
    'ems-dashboard-person-scope',
  ])
    assert.equal(values.has(key), false);
  assert.equal(store.read().user, null);
  assert.equal(store.read().token, '');
  assert.ok(values.has(SESSION_KEY));
  values.set('token', 'obsolete-legacy-token');
  assert.equal(makeStore().read().token, '');
});

test('same-token relogin and account switching invalidate old request ownership and late logout', () => {
  const { store } = setup();
  const sequence = createRequestSequence(store.identity);
  const original = store.identity();
  const request = sequence.begin();
  store.clear();
  store.save('synthetic-token-A', user);
  assert.notEqual(store.identity(), original);
  assert.equal(request.isCurrent(), false);
  store.clear(original);
  assert.equal(store.read().token, 'synthetic-token-A');
  store.save('synthetic-token-B', { ...user, id: 'synthetic-B', roles: ['ADMIN'] });
  store.updateUser(user, original);
  assert.equal(store.read().user.id, 'synthetic-B');
});

test('logout posts the current bearer and clears storage only after success or expiration', async () => {
  for (const code of [204, 401, 503]) {
    const { store } = setup();
    const request = transport(store, async (path, init) => {
      assert.equal(path, '/synthetic-api/auth/logout');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.get('authorization'), 'Bearer synthetic-token-A');
      assert.equal(store.read().token, 'synthetic-token-A');
      return response(code, {});
    });
    if (code === 503) {
      await assert.rejects(logoutSession(request, store), { status: 503 });
      assert.equal(store.read().token, 'synthetic-token-A');
    } else {
      await logoutSession(request, store);
      assert.equal(store.read().token, '');
    }
  }
});

test('two tab stores read canonical account/role/logout changes without sharing the previous account', () => {
  const { store, makeStore, values } = setup();
  const tab = makeStore();
  const before = tab.identity();
  values.set('ems-dashboard-person-scope', 'scope-A');
  store.updateUser({ ...user, roles: ['ADMIN'] }, store.identity());
  assert.deepEqual(tab.read().user.roles, ['ADMIN']);
  assert.notEqual(tab.identity(), before);
  assert.equal(values.has('ems-dashboard-person-scope'), false);
  store.save('synthetic-token-B', { ...user, id: 'synthetic-B' });
  assert.equal(tab.read().user.id, 'synthetic-B');
  store.clear();
  assert.equal(tab.read().user, null);
});

test('profile-only refresh preserves requests/draft scope, but roles reset the session epoch', () => {
  const { store, values } = setup();
  const identity = store.identity();
  values.set('ems-dashboard-person-scope', 'scope-A');
  store.updateUser({ ...user, name: 'Renamed' }, identity);
  assert.equal(store.identity(), identity);
  assert.equal(values.has('ems-dashboard-person-scope'), false);
  store.updateUser({ ...user, roles: ['ADMIN'] }, identity);
  assert.notEqual(store.identity(), identity);
});

test('malformed canonical storage fails closed even if a legacy token exists', () => {
  const { values, makeStore } = setup();
  values.set(SESSION_KEY, '{broken');
  values.set('token', 'old');
  assert.equal(makeStore().read().token, '');
  assert.equal(makeStore().read().user, null);
});

test('the retired browser session keys cannot restore an Owner session', () => {
  const { values, makeStore } = setup();
  values.delete(SESSION_KEY);
  values.set('ems-session-v1', JSON.stringify({ revision: 'old', token: 'legacy', user }));
  values.set('token', 'legacy');
  values.set('ems-user', JSON.stringify({ ...user, roles: ['ADMIN'] }));
  values.set('roles', JSON.stringify(['ADMIN']));
  assert.equal(makeStore().read().token, '');
  const store = makeStore();
  store.save('new', user);
  for (const key of ['ems-session-v1', 'token', 'ems-user', 'roles'])
    assert.equal(values.has(key), false);
});

test('only the session endpoint can update the authenticated profile', async () => {
  const { store } = setup();
  const api = transport(store, async () => response(200, { ...user, roles: ['ADMIN'] }));
  await api('/employees');
  assert.deepEqual(store.read().user.roles, ['EMPLOYEE']);
  await api('/auth/session');
  assert.deepEqual(store.read().user.roles, ['ADMIN']);
});

test('logout removes stale legacy profile/scope even when the token was already removed', () => {
  const { values, makeStore } = setup();
  values.delete(SESSION_KEY);
  values.delete('token');
  values.delete('ems-token');
  values.set('ems-dashboard-person-scope', 'obsolete-person');
  const store = makeStore();
  store.clear();
  assert.equal(values.has('ems-user'), false);
  assert.equal(values.has('roles'), false);
  assert.equal(values.has('ems-dashboard-person-scope'), false);
  assert.equal(store.read().user, null);
});

test('204 succeeds and forbidden requests do not trigger session probes or logout', async () => {
  const { store } = setup();
  let calls = 0;
  const api = transport(store, async () =>
    response(++calls === 1 ? 204 : 403, { message: 'Forbidden' }),
  );
  assert.equal(await api('/delete'), undefined);
  await assert.rejects(
    api('/admin'),
    (error) => error.status === 403 && !isAuthenticationFailure(error),
  );
  assert.equal(calls, 2);
  assert.ok(store.read().token);
});

test('business 401 with valid session preserves identity; invalid session clears it', async () => {
  for (const valid of [true, false]) {
    const { store } = setup();
    const paths = [];
    const api = transport(store, async (path) => {
      paths.push(path);
      return path.endsWith('/auth/session')
        ? response(valid ? 200 : 401, valid ? user : {})
        : response(401, { message: 'Unauthorized action' });
    });
    await assert.rejects(
      api('/business'),
      (error) => error.status === 401 && isAuthenticationFailure(error) === !valid,
    );
    assert.equal(paths.length, 2);
    assert.equal(!!store.read().token, valid);
  }
});

test('unavailable or malformed session probes preserve identity and surface original errors', async () => {
  for (const probe of [
    () => response(503, {}),
    () => response(200, {}),
    () => {
      throw new Error('offline');
    },
  ]) {
    const { store } = setup();
    const api = transport(store, async (path) =>
      path.endsWith('/auth/session') ? probe() : response(401, { message: 'Original failure' }),
    );
    await assert.rejects(
      api('/business'),
      (error) => error.message === 'Original failure' && !isAuthenticationFailure(error),
    );
    assert.ok(store.read().token);
  }
});

test('concurrent business 401 responses share one in-flight validation probe', async () => {
  const { store } = setup();
  const gate = deferred();
  let probes = 0;
  const api = transport(store, async (path) => {
    if (path.endsWith('/auth/session')) {
      probes++;
      return gate.promise;
    }
    return response(401, {});
  });
  const first = api('/first').catch((error) => error);
  const second = api('/second').catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(probes, 1);
  gate.resolve(response(200, user));
  await Promise.all([first, second]);
  assert.ok(store.read().token);
});

test('late responses, including 401, cannot modify the next account', async () => {
  const { store } = setup();
  const gate = deferred();
  let calls = 0;
  const api = transport(store, async () => {
    calls++;
    return gate.promise;
  });
  const result = api('/old-account');
  store.save('synthetic-token-B', { ...user, id: 'synthetic-B' });
  gate.resolve(response(401, {}));
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal(store.read().user.id, 'synthetic-B');
});

test('explicit other-account credentials cannot observe or invalidate the current session', async () => {
  const { store } = setup();
  let calls = 0;
  const api = transport(store, async () =>
    response(++calls === 1 ? 200 : 401, { ...user, roles: ['ADMIN'] }),
  );
  await api('/other', {}, 'other-token');
  await assert.rejects(
    api('/other', { headers: { authorization: 'Bearer other-token' } }),
    (error) => !isAuthenticationFailure(error),
  );
  assert.deepEqual(store.read().user.roles, ['EMPLOYEE']);
  assert.equal(calls, 2);
});

test('malformed success JSON surfaces an error and cancellation prevents observation', async () => {
  const { store } = setup();
  await assert.rejects(
    transport(store, async () => new Response('not json'))('/bad'),
    /Invalid JSON/,
  );
  const controller = new AbortController();
  const gate = deferred();
  const result = transport(store, async () => gate.promise)('/cancelled', {
    signal: controller.signal,
  });
  controller.abort();
  gate.resolve(response(200, { ...user, roles: ['ADMIN'] }));
  await assert.rejects(result, { name: 'AbortError' });
  assert.deepEqual(store.read().user.roles, ['EMPLOYEE']);
});

test('shared rendering validation deduplicates navigation/focus, expires and isolates accounts', async () => {
  const { store } = setup();
  let now = 0;
  let calls = 0;
  const gate = deferred();
  const refresh = createSessionRefresher(
    store.identity,
    () => store.read().token,
    () => store.read().user,
    () => {
      calls++;
      return calls === 1 ? gate.promise : Promise.resolve(store.read().user);
    },
    () => now,
  );
  const first = refresh();
  assert.equal(refresh(), first);
  gate.resolve(user);
  await first;
  await refresh();
  assert.equal(calls, 1);
  now = 30001;
  await refresh();
  assert.equal(calls, 2);
  store.save('B', { ...user, id: 'B' });
  await refresh();
  assert.equal(calls, 3);
  store.clear();
  assert.equal(await refresh(), null);
  assert.equal(calls, 3);
});

test('failed and obsolete-account validations never mark a new account fresh', async () => {
  const { store } = setup();
  let calls = 0;
  const gate = deferred();
  const refresh = createSessionRefresher(
    store.identity,
    () => store.read().token,
    () => store.read().user,
    () => {
      calls++;
      if (calls === 1) return Promise.reject(new Error('offline'));
      if (calls === 2) return gate.promise;
      return Promise.resolve(store.read().user);
    },
  );
  await assert.rejects(refresh(), /offline/);
  const old = refresh();
  store.save('B', { ...user, id: 'B' });
  gate.resolve(user);
  await old;
  await refresh();
  assert.equal(calls, 3);
});

test('a verified login skips the initial session request for its own identity only', async () => {
  const { store } = setup();
  let calls = 0;
  const refresh = createSessionRefresher(
    store.identity,
    () => store.read().token,
    () => store.read().user,
    async () => {
      calls++;
      if (calls === 1) throw new Error('offline');
      return store.read().user;
    },
  );
  const loginIdentity = store.identity();
  refresh.markVerified(loginIdentity);
  assert.deepEqual(await refresh(), user);
  assert.equal(calls, 0);
  await assert.rejects(refresh(true), /offline/);
  assert.deepEqual(await refresh(), user);
  assert.equal(calls, 2);
  store.save('B', { ...user, id: 'B' });
  refresh.markVerified(loginIdentity);
  assert.equal((await refresh()).id, 'B');
  assert.equal(calls, 3);
});

function navigation() {
  const callbacks = new Map();
  let id = 0;
  let visible = false;
  const tracker = createNavigationTracker(
    (value) => {
      visible = value;
    },
    (callback, delay) => {
      callbacks.set(++id, { callback, delay });
      return id;
    },
    (timer) => callbacks.delete(timer),
  );
  const run = (delay) => {
    for (const [key, entry] of [...callbacks])
      if (entry.delay === delay) {
        callbacks.delete(key);
        entry.callback();
      }
  };
  return { tracker, callbacks, run, visible: () => visible };
}
test('navigation ignores same route/hash/external links and tracks query-only transitions', () => {
  const n = navigation();
  const current = 'https://tms.invalid/companies';
  for (const href of [
    '/companies',
    '#notes',
    'https://other.invalid/tasks',
    'mailto:a@tms.invalid',
  ])
    n.tracker.start(href, current);
  assert.equal(n.visible(), false);
  assert.equal(n.callbacks.size, 0);
  n.tracker.start('/companies?page=2', current);
  assert.equal(n.visible(), true);
  n.tracker.complete(current);
  n.run(280);
  assert.equal(n.visible(), true);
  n.tracker.complete(`${current}?page=2`);
  n.run(280);
  assert.equal(n.visible(), false);
  assert.equal(routeKey('javascript:alert(1)', current), null);
});
test('rapid navigation cannot let an older route commit or timer dismiss the newest overlay', () => {
  const n = navigation();
  const base = 'https://tms.invalid/dashboard';
  n.tracker.start('/tasks', base);
  n.tracker.complete('https://tms.invalid/tasks');
  const oldHide = [...n.callbacks.values()].find((entry) => entry.delay === 280).callback;
  n.tracker.start('/companies', base);
  oldHide();
  n.tracker.complete('https://tms.invalid/tasks');
  n.run(280);
  assert.equal(n.visible(), true);
  n.tracker.complete('https://tms.invalid/companies');
  n.run(280);
  assert.equal(n.visible(), false);
});
test('history/session reset, timeout and unmount clean pending navigation timers', () => {
  const n = navigation();
  const base = 'https://tms.invalid/dashboard';
  n.tracker.start('/tasks', base);
  n.tracker.reset();
  assert.equal(n.callbacks.size, 0);
  assert.equal(n.visible(), false);
  n.tracker.start('/tasks', base);
  n.run(8000);
  assert.equal(n.visible(), false);
  n.tracker.start('/tasks', base);
  n.tracker.dispose();
  assert.equal(n.callbacks.size, 0);
});
test('sidebar section follows nested routes and browser-history targets', () => {
  assert.equal(sectionForPath('/dashboard'), 'overview');
  for (const section of ['tasks', 'companies', 'employees'])
    for (const suffix of ['', '/new', '/synthetic/edit'])
      assert.equal(sectionForPath(`/${section}${suffix}`), section);
  assert.equal(sectionForPath('/my-account'), 'account');
  assert.equal(sectionForPath('/owners'), 'employees');
  assert.equal(sectionForPath('/tasks/repeat'), 'repeat-tasks');
  assert.equal(sectionForPath('/tasks/repeat/schedule'), 'repeat-tasks');
  assert.equal(sectionForPath('/companies-unrelated'), null);
});

test('workspace navigation links to the remaining modules', () => {
  assert.deepEqual(
    getWorkspaceNavItems().map(({ key }) => getSectionPath(key)),
    [
      '/dashboard',
      '/tasks',
      '/tasks/repeat',
      '/assistance',
      '/employees',
      '/companies',
      '/daily-reports',
      '/activity',
    ],
  );
  assert.equal(sectionForPath('/daily-reports'), 'daily-reports');
  assert.equal(sectionForPath('/assistance'), 'assistance');
  assert.equal(sectionForPath('/notes'), null);
});

test('workspace navigation and direct route policy agree for owners and employees', () => {
  const sections = getWorkspaceNavItems();
  assert.deepEqual(
    sections.filter(({ key }) => !canAccessWorkspaceSection(key, ['ADMIN'])).map(({ key }) => key),
    [],
  );
  assert.equal(sections.some(({ key }) => key === 'account'), false);
  assert.deepEqual(
    sections
      .filter(({ key }) => canAccessWorkspaceSection(key, ['EMPLOYEE']))
      .map(({ key }) => getSectionPath(key)),
    ['/tasks', '/assistance', '/activity'],
  );
  for (const path of [
    '/dashboard',
    '/daily-reports/',
    '/employees',
    '/employees/new',
    '/employees/one',
    '/employees/one/edit',
    '/companies/one/edit',
    '/owners',
  ]) {
    assert.equal(canAccessWorkspacePath(path, ['EMPLOYEE']), false, path);
  }
  for (const path of ['/tasks', '/assistance', '/my-account', '/activity']) {
    assert.equal(canAccessWorkspacePath(path, ['EMPLOYEE']), true, path);
  }
  assert.equal(getWorkspaceLandingPath(['ADMIN']), '/dashboard');
  assert.equal(getWorkspaceLandingPath(['EMPLOYEE']), '/tasks');
  assert.equal(getWorkspaceLandingPath([]), '/tasks');
});

test('Supervisor navigation and direct routes allow only the permitted modules', () => {
  const role = ['SUPERVISOR'];
  assert.deepEqual(
    getWorkspaceNavItems().filter(({ key }) => canAccessWorkspaceSection(key, role)).map(({ key }) => key),
    ['overview', 'tasks', 'repeat-tasks', 'assistance', 'employees'],
  );
  assert.equal(getWorkspaceLandingPath(role), '/dashboard');
  for (const path of ['/dashboard', '/tasks', '/tasks/new', '/tasks/one/edit', '/tasks/repeat', '/tasks/repeat/schedule', '/assistance', '/employees', '/employees/one', '/my-account']) {
    assert.equal(canAccessWorkspacePath(path, role), true, path);
    assert.equal(canAccessWorkspacePath(path, []), false, path);
  }
  for (const path of ['/employees/new', '/employees/one/edit', '/owners', '/companies', '/daily-reports', '/activity']) {
    assert.equal(canAccessWorkspacePath(path, role), false, path);
  }
  assert.deepEqual(parseSessionUser({ ...user, roles: role })?.roles, role);
});

test('direct employee routes allow task progress and block admin pages and task creation', () => {
  for (const path of ['/tasks', '/tasks/task-id/edit', '/activity', '/my-account']) {
    assert.equal(canAccessWorkspacePath(path, ['EMPLOYEE']), true, path);
    assert.equal(canAccessWorkspacePath(path, []), false, path);
  }
  for (const path of ['/tasks/new', '/tasks/repeat', '/tasks/repeat/edit', '/employees/one/edit', '/companies', '/owners', '/daily-reports']) {
    assert.equal(canAccessWorkspacePath(path, ['EMPLOYEE']), false, path);
    assert.equal(canAccessWorkspacePath(path, ['ADMIN']), true, path);
    assert.equal(canAccessWorkspacePath(path, ['ADMIN', 'EMPLOYEE']), false, path);
  }
});

test('the session store keeps the company name for an employee profile', () => {
  const { store } = setup();
  store.save('synthetic-token', user);
  store.updateUser({ ...user, companyName: ' Company A ' }, store.identity());
  assert.equal(store.read().user.companyName, 'Company A');
  assert.equal(
    parseSessionUser({ ...user, roles: ['ADMIN'], companyName: 'Company A' }).companyName,
    undefined,
  );
});

test('a company switch replaces company-scoped identity while preserving the authenticated token', () => {
  const { store } = setup();
  const memberships = [
    { companyId: 'company-a', companyName: 'Garment', employeeId: user.id },
    { companyId: 'company-b', companyName: 'Real Estate', employeeId: 'site-profile' },
  ];
  const initial = { ...user, roles: ['EMPLOYEE'], companyId: 'company-a', companyName: 'Garment', memberships };
  store.save('shared-token', initial);
  const firstIdentity = store.identity();
  const switched = { ...initial, id: 'site-profile', companyId: 'company-b', companyName: 'Real Estate' };
  store.updateUser(switched, firstIdentity);
  assert.equal(store.read().token, 'shared-token');
  assert.deepEqual(store.read().user, switched);
  assert.notEqual(store.identity(), firstIdentity);
  store.updateUser(initial, firstIdentity);
  assert.equal(store.read().user.companyId, 'company-b');
  assert.equal(parseSessionUser({ ...switched, companyId: 'unapproved' }), null);
});

test('role labels use Owner and Employee without changing session role values', () => {
  assert.equal(formatRoleName('ADMIN'), 'Owner');
  assert.equal(formatRoleName('EMPLOYEE'), 'Employee');
  const { store } = setup();
  store.save('synthetic-token', { ...user, roles: ['ADMIN'] });
  assert.deepEqual(store.read().user.roles, ['ADMIN']);
});

test('unsupported role strings never grant access or appear in labels', () => {
  const roles = ['UNSUPPORTED_ROLE', 'EMPLOYEE', 'EMPLOYEE'];
  assert.equal(parseSessionUser({ ...user, roles }), null);
  assert.equal(parseSessionUser({ ...user, roles: ['UNSUPPORTED_ROLE'] }), null);
  assert.equal(parseSessionUser({ ...user, roles: ['ADMIN', 'EMPLOYEE'] }), null);
  assert.equal(parseSessionUser({ ...user, roles: [] }), null);
  assert.equal(canAccessWorkspaceSection('employees', ['ADMIN', 'EMPLOYEE']), false);
  assert.equal(parseSessionUser({ ...user, roles: [null] }), null);
  assert.equal(formatRoleNames(roles), 'Employee');
  assert.equal(canAccessWorkspaceSection('employees', ['UNSUPPORTED_ROLE']), false);
});

test('employee detail loads its employee and assignment-scoped tasks', async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const data = [[{ id: 'employee/one', active: true }], [{ id: 'task', notes: [], media: [] }]];
  const result = await loadEmployeeDetailRequests(
    async (path, init) => {
      calls.push({ path, signal: init.signal });
      return data[calls.length - 1];
    },
    'employee/one',
    signal,
  );
  assert.deepEqual(result, data);
  assert.deepEqual(calls, [
    { path: '/employees', signal },
    { path: '/tasks?employeeIds=employee%2Fone', signal },
  ]);
});

test('employee detail errors propagate without fallback and subsequent loads fetch fresh relationships', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(
    loadEmployeeDetailRequests(
      async (path) => {
        if (path.startsWith('/tasks')) throw new Error('denied');
        return [];
      },
      'employee',
      signal,
    ),
    /denied/,
  );
  let directoryReads = 0;
  const read = async (path) => (path === '/employees' ? [{ generation: ++directoryReads }] : []);
  assert.equal((await loadEmployeeDetailRequests(read, 'employee', signal))[0][0].generation, 1);
  assert.equal((await loadEmployeeDetailRequests(read, 'employee', signal))[0][0].generation, 2);
});

test('employee detail sends the link company to both scoped requests', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  await loadEmployeeDetailRequests(async (path, init) => {
    calls.push({ path, ...init });
    return [];
  }, 'employee', signal, 'other-company');
  assert.deepEqual(calls, [
    { path: '/employees', signal, headers: { 'x-company-id': 'other-company' } },
    { path: '/tasks?employeeIds=employee', signal, headers: { 'x-company-id': 'other-company' } },
  ]);
});

test('late employee-detail results cannot replace a newer employee or another account', async () => {
  let identity = 'account-A';
  const requests = createRequestSequence(() => identity);
  const gate = deferred();
  let displayed;
  const first = requests.begin();
  const pending = loadEmployeeDetailRequests(
    async () => gate.promise,
    'older-employee',
    first.signal,
  ).then((value) => {
    if (first.isCurrent()) displayed = value;
  });
  const second = requests.begin();
  const newer = await loadEmployeeDetailRequests(
    async () => ['newer-employee'],
    'newer-employee',
    second.signal,
  );
  if (second.isCurrent()) displayed = newer;
  gate.resolve(['older-employee']);
  await pending;
  assert.deepEqual(displayed, newer);
  identity = 'account-B';
  assert.equal(second.isCurrent(), false);
});
