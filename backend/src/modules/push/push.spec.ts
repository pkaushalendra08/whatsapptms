import { createECDH, randomBytes } from 'node:crypto';
import { failureAction, PushWorker } from './push-worker';
import type { CoreService } from '../core/core.service';
import * as webPush from 'web-push';
import { parseSubscription, pushConfig, pushEndpoint } from './push-transport';
import * as transport from './push-transport';
import * as isolation from '../../testing/isolation';
import * as credentials from '../auth/credentials';
import { PushController } from './push.controller';

jest.mock('../../database/data-source', () => ({
  ensureDataSourceInitialized: jest.fn(),
}));

describe('Web Push', () => {
  const pair = createECDH('prime256v1');
  const publicKey = pair.generateKeys().toString('base64url');
  const endpoint = 'https://fcm.googleapis.com/fcm/send/example';
  const keys = {
    auth: randomBytes(16).toString('base64url'),
    p256dh: publicKey,
  };

  it('checks the session and optional encryption keys for the current endpoint', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([{}])
      .mockResolvedValueOnce([]);
    const controller = new PushController({
      actor: async () => ({ id: 'user' }),
      db: async () => ({ query }),
    } as unknown as CoreService);
    const config = jest.spyOn(transport, 'pushConfig').mockReturnValue({
      publicKey,
      privateKey: 'fixture',
      subject: 'mailto:test@example.invalid',
    });
    const isolated = jest
      .spyOn(isolation, 'isIsolatedTest')
      .mockReturnValue(false);
    const session = jest
      .spyOn(credentials, 'verifySessionToken')
      .mockReturnValue({
        id: 'user',
        fingerprint: 'session',
        expiresAt: new Date(),
        version: 1,
      });
    try {
      expect(await controller.status('fixture', { endpoint })).toEqual({
        publicKey,
        subscribed: true,
      });
      expect(await controller.status('fixture', { endpoint, keys })).toEqual({
        publicKey,
        subscribed: false,
      });
      expect(query.mock.calls.map(([, params]) => params)).toEqual([
        ['user', endpoint, 'session', null, null],
        ['user', endpoint, 'session', keys.p256dh, keys.auth],
      ]);
    } finally {
      session.mockRestore();
      isolated.mockRestore();
      config.mockRestore();
    }
  });

  it('requires a matching private key and returns no config by default', () => {
    expect(pushConfig({})).toBeNull();
    const env = {
      WEB_PUSH_PUBLIC_KEY: publicKey,
      WEB_PUSH_PRIVATE_KEY: pair.getPrivateKey().toString('base64url'),
      WEB_PUSH_SUBJECT: 'mailto:tms@example.invalid',
    };
    expect(pushConfig(env)?.publicKey).toBe(publicKey);
    expect(() => pushConfig({ ...env, WEB_PUSH_PRIVATE_KEY: 'bad' })).toThrow();
  });
  it('accepts valid browser keys and rejects malformed material', () => {
    expect(parseSubscription({ endpoint, keys })).toEqual({ endpoint, keys });
    expect(() =>
      parseSubscription({ endpoint, keys: { ...keys, p256dh: 'invalid' } }),
    ).toThrow();
  });
  it.each([
    'http://fcm.googleapis.com/a',
    'https://localhost/a',
    'https://fcm.googleapis.com.evil.invalid/a',
    'https://fcm.googleapis.com:4433/a',
    'https://user@web.push.apple.com/a',
  ])('rejects unsupported endpoint %s', (url) => {
    expect(() => pushEndpoint(url)).toThrow();
  });
  it('retires expired subscriptions and retries only explicit temporary errors', () => {
    for (const status of [404, 410])
      expect(failureAction(status)).toBe('expire');
    for (const status of [429, 503])
      expect(failureAction(status)).toBe('retry');
    for (const status of [403, 408, 500, 502, 504, undefined])
      expect(failureAction(status)).toBe('stop');
  });
  it('isolates provider failures across devices and requeues only the rejected delivery', async () => {
    const claimed = [1, 2, 3, 4].map((i) => ({
      endpoint: endpoint + i,
      keys,
      device_id: 'device' + i,
      event_id: 'event',
      kind: 'assignment',
      message_kind: 'ASSIGNED',
      detail: 'Check stock',
      attempts: 1,
    }));
    const query = jest.fn(async (sql: string) =>
      sql.includes('WITH due AS') ? claimed.splice(0) : [],
    );
    const send = jest
      .spyOn(webPush, 'sendNotification')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ statusCode: 410 })
      .mockRejectedValueOnce({ statusCode: 503 })
      .mockRejectedValueOnce(new Error('Unknown acceptance'));
    try {
      const worker = new PushWorker({
        db: async () => ({ query }),
      } as unknown as CoreService);
      const config = {
        subject: 'mailto:tms@example.invalid',
        publicKey,
        privateKey: pair.getPrivateKey().toString('base64url'),
      };
      await worker.run(config);
      await worker.run(config);
      expect(send).toHaveBeenCalledTimes(4);
      expect(send.mock.calls[0][1]).toBe(
        JSON.stringify({ body: 'New task assigned: Check stock' }),
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('WHERE id=$1'),
        ['device2'],
      );
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('SET next_attempt=now()'),
        ['device3', 'assignment', 'event', 2],
      );
      expect(
        query.mock.calls.filter(([sql]) =>
          sql.includes('SET next_attempt=now()'),
        ),
      ).toHaveLength(1);
    } finally {
      send.mockRestore();
    }
  });
});
