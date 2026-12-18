'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createECDH, randomBytes, randomInt, randomUUID } = require('node:crypto');

// Exercise the actual registration SQL and session guard in a private, disposable cluster.
test('device registration follows session expiry, renewal and revocation', async (t) => {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const root = path.resolve(tmpdir());
  const directory = await mkdtemp(path.join(root, 'tms-push-renewal-'));
  assert.equal(path.dirname(directory), root);
  assert.ok(path.basename(directory).startsWith('tms-push-renewal-'));
  const postgres = new EmbeddedPostgres({
    databaseDir: directory, user: 'fixture', password: randomBytes(24).toString('hex'),
    port: randomInt(49152, 65536), initdbFlags: ['--encoding=UTF8','--locale=C'],
    postgresFlags: ['-c','listen_addresses=127.0.0.1','-c','unix_socket_directories='], onLog() {},
  });
  await postgres.initialise();
  await postgres.start();
  const client = postgres.getPgClient('postgres', '127.0.0.1');
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE public.users (id uuid PRIMARY KEY, role text DEFAULT 'ADMIN', email text, display_name text,
        auth_version int DEFAULT 1, is_active boolean DEFAULT true);
      CREATE TABLE public.revoked_web_sessions (fingerprint text PRIMARY KEY, expires_at timestamptz);
      CREATE TABLE public.web_push_devices (id uuid DEFAULT gen_random_uuid(), endpoint text UNIQUE,
        user_id uuid, p256dh text, auth_secret text, auth_version int, session_fingerprint text,
        expires_at timestamptz, subscribed_at timestamptz DEFAULT clock_timestamp());`);
    const db = { query: async (sql, args) => (await client.query(sql, args)).rows };
    const source = require.resolve('../src/database/data-source.ts');
    require.cache[source] = { id:source, filename:source, loaded:true, exports:{ensureDataSourceInitialized: async () => db} };
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    require('../src/modules/push/push-transport.ts').pushConfig = () => ({publicKey:'fixture'});
    const { issueSessionToken, verifySessionToken } = require('../src/modules/auth/credentials.ts');
    const { CoreService } = require('../src/modules/core/core.service.ts');
    const { PushController } = require('../src/modules/push/push.controller.ts');
    const core = new CoreService();
    const api = new PushController(core);
    const account = randomUUID();
    const other = randomUUID();
    await client.query('INSERT INTO public.users (id) VALUES ($1), ($2)', [account, other]);
    const bearer = (id, version = 1) => 'Bearer ' + issueSessionToken(id, version);
    const original = bearer(account);
    const next = bearer(account);
    const device = { endpoint:'https://fcm.googleapis.com/fcm/send/fixture',
      keys:{ p256dh:createECDH('prime256v1').generateKeys().toString('base64url'), auth:randomBytes(16).toString('base64url') } };
    const rows = () => db.query('SELECT id, subscribed_at, expires_at FROM public.web_push_devices');
    await api.subscribe(original, device);
    const [first] = await rows();
    assert.deepEqual(first.expires_at, verifySessionToken(original).expiresAt);
    const deadline = first.expires_at.getTime();
    const clock = t.mock.method(Date, 'now', () => deadline - 1);
    try {
      assert.equal((await core.getSession(original)).id, account);
      assert.equal((await api.status(original, device)).subscribed, true);
      clock.mock.mockImplementation(() => deadline);
      await assert.rejects(core.getSession(original), { status:401 });
      await assert.rejects(api.status(original, device), { status:401 });
    } finally {
      clock.mock.restore();
    }
    await api.subscribe(original, device);
    assert.deepEqual(await rows(), [first]);
    await assert.rejects(api.subscribe(next, device), { status:409 });
    await client.query("UPDATE public.web_push_devices SET expires_at=now()-interval '1 second'");
    await assert.rejects(api.subscribe(bearer(other), device), { status:409 });
    await assert.rejects(api.subscribe(next, { ...device, keys:{...device.keys, auth:randomBytes(16).toString('base64url')} }), {status:409});
    await api.subscribe(next, device);
    const [renewed] = await rows();
    assert.equal(renewed.id, first.id);
    const nextClaims = verifySessionToken(next);
    assert.deepEqual(renewed.expires_at, nextClaims.expiresAt);
    assert.ok(renewed.subscribed_at > first.subscribed_at);
    assert.equal((await api.status(next, device)).subscribed, true);
    assert.equal((await api.status(original, device)).subscribed, false);
    await api.unsubscribe(original, device);
    assert.equal((await api.status(next, device)).subscribed, true);
    await core.logout(next);
    const [revoked] = await db.query('SELECT expires_at FROM public.revoked_web_sessions WHERE fingerprint=$1', [nextClaims.fingerprint]);
    assert.deepEqual(revoked.expires_at, nextClaims.expiresAt);
    await assert.rejects(api.subscribe(next, device), { status:401 });
    const relogin = bearer(account);
    await api.subscribe(relogin, device);
    assert.equal((await api.status(relogin, device)).subscribed, true);
    await core.logout(relogin);
    await client.query('UPDATE public.users SET auth_version=2 WHERE id=$1', [account]);
    const active = bearer(account, 2);
    await assert.rejects(api.subscribe(active, device), {status:409});
    await client.query('UPDATE public.users SET is_active=false WHERE id=$1', [account]);
    await assert.rejects(core.getSession(active), {status:401});
    await assert.rejects(api.status(active, device), {status:401});
    assert.equal((await rows()).length, 1);
  } finally {
    await client.end();
    await postgres.stop();
    await rm(directory, {recursive:true, force:true, maxRetries:8, retryDelay:200});
  }
});
