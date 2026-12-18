import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createECDH } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Run against an isolated production build with a loopback-only upstream.
const upstream = new URL(process.env.TMS_BROWSER_ORIGIN);
assert.match(upstream.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const user = { id:'fixture-employee', name:'PWA fixture', email:'device@example.invalid', roles:['EMPLOYEE'] };
const nextUser = { ...user, id:'second-employee', email:'second@example.invalid' };
const publicKey = createECDH('prime256v1').generateKeys().toString('base64url');
const deviceEndpoint = 'https://fcm.googleapis.com/fcm/send/fixture';
const actions = [];
const devices = new Map();
const inactive = new Set();
const firstSession = 'Bearer mock-device';
const renewedSession = 'Bearer renewed-device';
const secondSession = 'Bearer next-device';
let failNextSubscribe = false;
// Closing this loopback proxy disconnects both the page and its independent worker.
const proxy = createServer(async (incoming, outgoing) => {
  if (incoming.url.startsWith('/api/')) {
    const owner = incoming.headers.authorization;
    if (incoming.url === '/api/auth/login') {
      let body = '';
      for await (const part of incoming) body += part;
      const sameAccount = JSON.parse(body).email === user.email;
      const profile = sameAccount ? user : nextUser;
      outgoing.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({
        data:{...profile, access_token:sameAccount ? 'renewed-device' : 'next-device'},
      }));
      return;
    }
    if (![firstSession,renewedSession,secondSession].includes(owner) || inactive.has(owner)) {
      outgoing.writeHead(401).end();
      return;
    }
    let result = {};
    if (incoming.url === '/api/auth/session') result = owner === secondSession ? nextUser : user;
    if (incoming.url === '/api/auth/logout') inactive.add(owner);
    if (incoming.url.startsWith('/api/push/')) {
      let body = '';
      for await (const part of incoming) body += part;
      const { endpoint } = JSON.parse(body);
      const action = incoming.url.split('/').pop();
      actions.push([action, owner, endpoint]);
      if (action === 'status') result = {publicKey, subscribed:devices.get(endpoint) === owner};
      else {
        if (action === 'subscribe') {
          if (failNextSubscribe) {
            failNextSubscribe = false;
            outgoing.writeHead(503).end();
            return;
          }
          const previous = devices.get(endpoint);
          const renewal = previous === firstSession && inactive.has(previous) && owner === renewedSession;
          if (previous && previous !== owner && !renewal) {
            outgoing.writeHead(409).end();
            return;
          }
          devices.set(endpoint, owner);
        } else if (devices.get(endpoint) === owner) devices.delete(endpoint);
        outgoing.writeHead(204).end();
        return;
      }
    }
    if (!incoming.url.startsWith('/api/auth/') && !incoming.url.startsWith('/api/push/')) {
      outgoing.writeHead(503).end();
      return;
    }
    outgoing.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result));
    return;
  }
  const forwarded = request({ hostname: upstream.hostname, port: upstream.port,
    path: incoming.url, method: incoming.method, headers: incoming.headers }, response => {
    outgoing.writeHead(response.statusCode, response.headers);
    response.pipe(outgoing);
  });
  forwarded.on('error', () => outgoing.destroy());
  incoming.pipe(forwarded);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const origin = 'http://127.0.0.1:' + proxy.address().port;
const profile = await mkdtemp(join(tmpdir(), 'tms-pwa-'));
const browser = spawn(process.env.TMS_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', '--disable-background-networking', '--disable-gpu', '--disable-extensions',
  '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
let socket;
try {
  let targets;
  for (let attempt = 0; attempt < 80 && !targets; attempt++) {
    try {
      const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    } catch { await sleep(250); }
  }
  assert.ok(targets, 'Browser debugging port unavailable.');
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  const pending = new Map();
  let sequence = 0;
  let registrationId;
  const backgroundEvents = [];
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.method === 'BackgroundService.backgroundServiceEventReceived') {
      backgroundEvents.push(message.params.backgroundServiceEvent);
    }
    if (message.method === 'ServiceWorker.workerRegistrationUpdated') {
      const registration = message.params.registrations.find(r => r.scopeURL === origin + '/' && !r.isDeleted);
      if (registration) registrationId = registration.registrationId;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(Error(message.error.message));
    else request.resolve(message.result);
  };
  const command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timed out')); }, 15000);
    pending.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async (expression, userGesture = false) => {
    const value = await command('Runtime.evaluate', {expression, userGesture, awaitPromise:true, returnByValue:true});
    if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
    return value.result.value;
  };
  async function until(expression) {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (typeof expression === 'function' ? expression() : await evaluate(expression)) return;
      await sleep(250);
    }
    assert.fail(expression + ' ' + JSON.stringify(backgroundEvents));
  }
  await command('Page.enable');
  await command('ServiceWorker.enable');
  for (const service of ['pushMessaging', 'notifications']) {
    await command('BackgroundService.startObserving', {service});
    await command('BackgroundService.setRecording', {service, shouldRecord:true});
  }
  await command('Browser.grantPermissions', {origin,permissions:['notifications']});
  await command('Page.navigate', {url:origin + '/auth/login'});
  await until("!!document.querySelector('link[rel=manifest]') && !!navigator.serviceWorker.controller");
  const manifest = await evaluate("fetch(document.querySelector('link[rel=manifest]').href).then(r => r.json())");
  assert.equal(manifest.display, 'standalone');
  for (const icon of manifest.icons) {
    const dimensions = await evaluate(`(async () => {
      const response = await fetch(${JSON.stringify(icon.src)});
      const bitmap = await createImageBitmap(await response.blob());
      return bitmap.width + 'x' + bitmap.height;
    })()`);
    assert.equal(dimensions, icon.sizes);
  }
  assert.ok(registrationId);
  await until("navigator.serviceWorker.ready.then(r => r.active?.state === 'activated' && navigator.serviceWorker.controller?.state === 'activated')");
  const notificationBody = 'New task assigned: Count the incoming deliveries';
  await command('ServiceWorker.deliverPushMessage', { origin, registrationId,
    data: JSON.stringify({ body: notificationBody, title: 'Ignored title' }) });
  // getNotifications() lists alerts still present. Edge can remove one after displaying it.
  const workerEvents = name => backgroundEvents.filter(event => event.origin === origin + '/' &&
    event.serviceWorkerRegistrationId === registrationId && event.eventName === name);
  await until(() => workerEvents('Push event completed').some(event =>
    event.eventMetadata.some(({key, value}) => key === 'Status' && value === 'Success')) &&
    workerEvents('Notification displayed').length > 0);
  const displayed = workerEvents('Notification displayed');
  assert.equal(displayed.length, 1);
  assert.equal(displayed[0].instanceId, 'tms-task-updates');
  const copy = Object.fromEntries(displayed[0].eventMetadata.map(({key, value}) => [key, value]));
  assert.equal(copy.Title, 'TMS');
  assert.equal(copy.Body, notificationBody);
  // Preserve the synthetic subscription across visits like the native push service.
  const setPermission = setting => command('Browser.setPermission', {origin, permission:{name:'notifications'}, setting});
  await setPermission('prompt');
  await evaluate(`localStorage.setItem('ems-session-v2', JSON.stringify(${JSON.stringify({revision:'fixture',token:'mock-device',user})}))`);
  await command('Page.addScriptToEvaluateOnNewDocument', {source:`
    window.prompts = 0;
    Notification.requestPermission = async () => { window.prompts++; return Notification.permission; };
    const key = Uint8Array.from(atob(${JSON.stringify(publicKey)}.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
    PushManager.prototype.getSubscription = async () => {
      const endpoint = localStorage.getItem('mock-endpoint');
      if (!endpoint) return null;
      return { endpoint, expirationTime:localStorage.getItem('expired') ? 1 : null,
        options:{applicationServerKey:localStorage.getItem('wrong-key') ? new Uint8Array(65).buffer : key.buffer},
        toJSON() { return { endpoint, keys:{ p256dh:${JSON.stringify(publicKey)}, auth:'AAAAAAAAAAAAAAAAAAAAAA' } }; },
        async unsubscribe() {
          for (const name of ['mock-endpoint','expired','wrong-key']) localStorage.removeItem(name);
          return true;
        } };
    };
    PushManager.prototype.permissionState = async () => localStorage.getItem('push-permission') || 'granted';
    PushManager.prototype.subscribe = async options => {
      if (Notification.permission !== 'granted') throw Error('Unexpected permission prompt');
      if (localStorage.getItem('gesture') && !navigator.userActivation.isActive)
        throw new DOMException('User gesture required', 'NotAllowedError');
      if (!options.userVisibleOnly || options.applicationServerKey.length !== 65) throw Error('Invalid enrollment');
      if (localStorage.getItem('mock-endpoint')) throw Error('Unexpected replacement of existing subscription');
      localStorage.setItem('mock-endpoint', ${JSON.stringify(deviceEndpoint)} + crypto.randomUUID());
      return PushManager.prototype.getSubscription();
    };
  `});
  const visit = (path = '/my-account') => command('Page.navigate', {url:origin + path});
  const endpoint = () => evaluate("localStorage.getItem('mock-endpoint')");
  const calls = () => actions.splice(0).map(([action]) => action);
  const settled = () => evaluate("navigator.locks.request('tms-device-push', () => {})");
  const waitForAction = action => until(() => actions.some(([name]) => name === action));
  const bell = "document.querySelector('button[aria-label*=notifications i]')";
  async function clickBell() {
    await until(`!!${bell}`);
    const {x,y} = await evaluate(`(() => { const r = ${bell}.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    for (const type of ['mousePressed','mouseReleased'])
      await command('Input.dispatchMouseEvent', {type,x,y,button:'left',clickCount:1});
  }
  async function login(email) {
    await until("location.pathname === '/auth/login' && !!document.querySelector('#login-email')");
    for (const [id, value] of [['login-email',email],['login-password','fixture-password']]) {
      await evaluate(`document.getElementById('${id}').focus()`);
      await command('Input.insertText', {text:value});
    }
    await evaluate("document.querySelector('form').requestSubmit()");
    await until("location.pathname === '/tasks'");
  }
  const noCard = () => evaluate("!['Device notifications','Enable on this device','Disable on this device'].some(t => document.body.innerText.includes(t))");
  await visit();
  await waitForAction('status');
  await settled();
  assert.ok(await noCard());
  assert.equal(await evaluate('window.prompts'), 0);
  assert.deepEqual(calls(), ['status']);
  await clickBell();
  await until('window.prompts === 1');
  await clickBell();
  await clickBell();
  assert.equal(await evaluate('window.prompts'), 1);
  await visit();
  await until(`!!${bell}`);
  await settled();
  await clickBell();
  assert.equal(await evaluate('window.prompts'), 0);
  assert.deepEqual(calls(), []);

  await setPermission('granted');
  await until(() => devices.size === 1);
  const first = await endpoint();
  assert.equal(devices.get(first), firstSession);
  assert.deepEqual(calls(), ['status','subscribe']);
  await visit('/tasks');
  await waitForAction('status');
  await settled();
  assert.deepEqual(calls(), ['status']);

  devices.clear();
  failNextSubscribe = true;
  await visit();
  await waitForAction('subscribe');
  await settled();
  assert.equal(devices.size, 0);
  assert.deepEqual(calls(), ['status','subscribe']);
  await evaluate("window.dispatchEvent(new Event('online'))");
  await until(() => devices.has(first));
  await settled();
  assert.equal(await endpoint(), first);
  assert.deepEqual(calls(), ['status','subscribe']);

  for (const invalid of ['expired','wrong-key']) {
    const previous = await endpoint();
    await evaluate(`localStorage.setItem('${invalid}','1')`);
    if (invalid === 'expired') await evaluate("window.dispatchEvent(new Event('focus'))");
    else await visit();
    await waitForAction('subscribe');
    await settled();
    assert.notEqual(await endpoint(), previous);
    assert.deepEqual(calls(), ['status','unsubscribe','subscribe']);
    assert.equal(devices.size, 1);
  }
  const replacement = deviceEndpoint + '-replaced-by-browser';
  await evaluate(`localStorage.setItem('mock-endpoint', ${JSON.stringify(replacement)}); window.dispatchEvent(new Event('focus'))`);
  await until(() => devices.has(replacement));
  assert.deepEqual(calls(), ['unsubscribe','status','subscribe']);
  assert.equal(devices.size, 1);

  await setPermission('denied');
  await until(() => devices.size === 0);
  await settled();
  assert.equal(await endpoint(), null);
  await evaluate("window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('online'))");
  await clickBell();
  assert.equal(await evaluate('window.prompts'), 0);
  assert.deepEqual(calls(), ['unsubscribe']);

  // A distinct push permission can be blocked even when notification permission is granted.
  await evaluate("localStorage.setItem('push-permission','denied')");
  await setPermission('granted');
  await waitForAction('status');
  await settled();
  assert.deepEqual(calls(), ['status']);
  assert.equal(await endpoint(), null);
  await evaluate("localStorage.removeItem('push-permission'); localStorage.setItem('gesture','1')");
  await visit();
  await waitForAction('status');
  await settled();
  assert.equal(await endpoint(), null);
  await clickBell();
  await until(() => devices.size === 1);
  assert.deepEqual(calls(), ['status','subscribe']);
  await evaluate("localStorage.removeItem('gesture')");

  // Expiry clears authentication. A new login renews the existing browser endpoint on the landing page.
  const originalEndpoint = await endpoint();
  inactive.add(firstSession);
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await login(user.email);
  await until(() => devices.get(originalEndpoint) === renewedSession);
  assert.equal(await endpoint(), originalEndpoint);
  assert.deepEqual(calls(), ['status','subscribe']);

  await until("!!document.querySelector('[aria-label=\"Account menu\"]')");
  await evaluate("document.querySelector('[aria-label=\"Account menu\"]').click()");
  await evaluate("Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Log Out of Account')).click()");
  await login(nextUser.email);
  await until(() => Array.from(devices.values()).includes(secondSession));
  assert.ok(inactive.has(renewedSession));
  assert.notEqual(await endpoint(), originalEndpoint);
  assert.equal(devices.get(originalEndpoint), renewedSession);
  assert.deepEqual(calls(), ['status','subscribe','unsubscribe','subscribe']);
  // Honor a device opt-out left by the previous UI until browser permission is reset and granted.
  await evaluate("localStorage.setItem('tms-device-push-disabled','1')");
  await visit();
  await waitForAction('unsubscribe');
  await settled();
  assert.equal(await endpoint(), null);
  assert.deepEqual(calls(), ['unsubscribe']);
  await setPermission('denied');
  await until("!localStorage.getItem('tms-device-push-disabled')");
  await setPermission('granted');
  await until(() => Array.from(devices.values()).includes(secondSession));
  assert.deepEqual(calls(), ['status','subscribe']);
  await visit();
  await waitForAction('status');
  await settled();
  assert.deepEqual(calls(), ['status']);
  for (const width of [375,1280]) {
    await command('Emulation.setDeviceMetricsOverride', {width, height:800, deviceScaleFactor:1, mobile:false});
    assert.ok(await noCard());
    assert.ok(await evaluate("document.querySelector('h1')?.textContent === 'My Account' && document.body.scrollWidth <= innerWidth"));
    if (process.argv.includes('--screenshots')) {
      const {data} = await command('Page.captureScreenshot', {format:'png'});
      const path = join(profile, 'account-' + width + '.png');
      await writeFile(path, Buffer.from(data, 'base64'));
      console.log(path);
    }
  }
  assert.deepEqual(await evaluate('caches.keys()'), []);
  proxy.close();
  proxy.closeAllConnections();
  await command('Page.navigate', {url:origin + '/tasks'});
  await until("document.body?.textContent.includes('You are offline')");
  assert.deepEqual(await evaluate('caches.keys()'), []);
  console.log('PASS: PWA, background push, one-time permission gesture, expiry, revocation, retry, reauthentication, shared-device isolation, account layout and offline navigation.');
} finally {
  if (proxy.listening) proxy.close();
  proxy.closeAllConnections();
  socket?.close();
  browser.kill();
}
