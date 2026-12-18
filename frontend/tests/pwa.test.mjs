import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
function worker(fetch) {
  const handlers = {};
  const calls = [];
  const self = {
    location: new URL('https://tms.invalid'),
    addEventListener: (event, listener) => { handlers[event] = listener; },
    registration: { showNotification: (...args) => calls.push(args) },
    clients: { openWindow: url => calls.push(url) },
  };
  vm.runInNewContext(script, { self, fetch, URL, Response });
  return { handlers, calls };
}

test('private API, cross-origin, and non-navigation requests bypass worker storage', () => {
  const { handlers } = worker(assert.fail);
  for (const [path, mode, method] of [
    ['/api/auth/session','navigate','GET'], ['/api/reports','navigate','GET'],
    ['https://other.invalid/','navigate','GET'], ['/tasks','cors','GET'], ['/tasks','navigate','POST'],
  ]) handlers.fetch({ request: { url: new URL(path,'https://tms.invalid').href, mode, method }, respondWith: assert.fail });
});

test('offline navigation returns a generic no-store page and preserves online authorization responses', async () => {
  for (const offline of [true,false]) {
    const { handlers } = worker(async () => {
      if (offline) throw Error();
      return new Response(null,{status:403});
    });
    let response;
    handlers.fetch({ request: { url:'https://tms.invalid/tasks',mode:'navigate',method:'GET' }, respondWith: p => { response = p; } });
    const result = await response;
    assert.equal(result.status, offline ? 503 : 403);
    if (offline) assert.equal(result.headers.get('Cache-Control'),'no-store');
  }
});

test('push shows exactly the supplied body, a fixed TMS title, icon, tag and local click target', () => {
  const { handlers,calls } = worker(assert.fail);
  const body = 'New task assigned: Check stock';
  const event = { waitUntil() {}, data: { json: () => ({ body, title: 'Other', url: 'https://other.invalid' }) } };
  handlers.push(event);
  handlers.notificationclick({ ...event, notification:{ close() {} } });
  assert.equal(calls[0][1].tag,'tms-task-updates');
  assert.equal(calls[0][0], 'TMS');
  assert.equal(calls[0][1].body, body);
  assert.equal(calls[0][1].icon, '/tms-192.png');
  assert.equal(calls[1],'/tasks');
});

test('old, missing or malformed push payloads can still be displayed', () => {
  const { handlers, calls } = worker(assert.fail);
  for (const data of [undefined, { json: () => ({}) }, { json: () => ({ body: 42 }) },
    { json() { throw new SyntaxError(); } }]) {
    handlers.push({ data, waitUntil() {} });
  }
  assert.ok(calls.every(([title, options]) => title === 'TMS' && options.body === 'Open TMS to check your task updates.'));
});
