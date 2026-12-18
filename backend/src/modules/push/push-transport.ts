import { BadRequestException } from '@nestjs/common';
import { createECDH, ECDH } from 'node:crypto';
import { Agent } from 'node:https';
import * as webPush from 'web-push';

const agent = new Agent({ rejectUnauthorized: true });

export interface BrowserSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

const sender: {
  sendNotification(
    subscription: BrowserSubscription,
    payload: string,
    options: {
      TTL: number;
      timeout: number;
      urgency: string;
      topic: string;
      agent: Agent;
      vapidDetails: { subject: string; publicKey: string; privateKey: string };
    },
  ): Promise<unknown>;
} = webPush;

export function pushConfig(env = process.env) {
  const publicKey = env.WEB_PUSH_PUBLIC_KEY;
  const privateKey = env.WEB_PUSH_PRIVATE_KEY;
  const subject = env.WEB_PUSH_SUBJECT;
  if (!publicKey && !privateKey && !subject) return null;
  try {
    if (
      !subject ||
      !/^mailto:[^\s@]+@[^\s@]+$/.test(subject) ||
      !privateKey ||
      !publicKey
    )
      throw Error();
    const pair = createECDH('prime256v1');
    pair.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    if (pair.getPublicKey().toString('base64url') !== publicKey) throw Error();
  } catch {
    throw new Error('Invalid Web Push VAPID configuration.');
  }
  return { subject, publicKey, privateKey };
}

export function pushEndpoint(value: unknown) {
  if (typeof value === 'string' && value.length <= 2048) {
    try {
      const url = new URL(value);
      const allowed = [
        'fcm.googleapis.com',
        'push.services.mozilla.com',
        'web.push.apple.com',
      ];
      if (
        url.protocol === 'https:' &&
        !url.port &&
        !url.username &&
        !url.password &&
        !url.hash &&
        url.pathname.length > 1 &&
        (allowed.includes(url.hostname) ||
          url.hostname.endsWith('.push.services.mozilla.com') ||
          url.hostname.endsWith('.push.apple.com') ||
          url.hostname.endsWith('.notify.windows.com'))
      )
        return url.href;
    } catch {
      /* Invalid URL. */
    }
  }
  throw new BadRequestException('Unsupported push service endpoint.');
}

export function parseSubscription(
  input: Partial<BrowserSubscription> | null,
): BrowserSubscription {
  const endpoint = pushEndpoint(input?.endpoint);
  const key = input?.keys?.p256dh;
  const auth = input?.keys?.auth;
  if (
    typeof key === 'string' &&
    /^[\w-]{87}$/.test(key) &&
    typeof auth === 'string' &&
    /^[\w-]{22}$/.test(auth)
  ) {
    try {
      const point = Buffer.from(key, 'base64url');
      if (point[0] === 4 && ECDH.convertKey(point, 'prime256v1'))
        return { endpoint, keys: { p256dh: key, auth } };
    } catch {
      /* Invalid curve point. */
    }
  }
  throw new BadRequestException('Invalid device subscription keys.');
}

export function deliver(
  subscription: BrowserSubscription,
  config: NonNullable<ReturnType<typeof pushConfig>>,
  message: string,
) {
  return sender.sendNotification(
    subscription,
    JSON.stringify({ body: message }),
    {
      TTL: 300,
      timeout: 10000,
      urgency: 'normal',
      topic: 'tms-task-updates',
      vapidDetails: config,
      agent,
    },
  );
}
