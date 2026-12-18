import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  Post,
  ServiceUnavailableException,
  ConflictException,
} from '@nestjs/common';
import { CoreService } from '../core/core.service';
import { verifySessionToken } from '../auth/credentials';
import { isIsolatedTest } from '../../testing/isolation';
import {
  BrowserSubscription,
  parseSubscription,
  pushConfig,
  pushEndpoint,
} from './push-transport';

@Controller('push')
export class PushController {
  constructor(private readonly core: CoreService) {}

  @Post('status')
  @Header('Cache-Control', 'private, no-store')
  async status(
    @Headers('authorization') auth: string,
    @Body() body: Partial<BrowserSubscription>,
  ) {
    const actor = await this.core.actor(auth);
    const config = !isIsolatedTest() && pushConfig();
    if (!config) return { publicKey: null, subscribed: false };
    let subscribed = false;
    if (body?.endpoint) {
      const keys = body.keys ? parseSubscription(body).keys : undefined;
      const db = await this.core.db();
      const rows = await db.query(
        `SELECT 1 FROM public.web_push_devices WHERE user_id=$1 AND endpoint=$2 AND session_fingerprint=$3
          AND ($4::text IS NULL OR (p256dh=$4 AND auth_secret=$5))`,
        [
          actor.id,
          pushEndpoint(body.endpoint),
          verifySessionToken(auth).fingerprint,
          keys?.p256dh ?? null,
          keys?.auth ?? null,
        ],
      );
      subscribed = rows.length > 0;
    }
    return { publicKey: config.publicKey, subscribed };
  }

  @Post('subscribe')
  @HttpCode(204)
  async subscribe(
    @Headers('authorization') auth: string,
    @Body() body: BrowserSubscription,
  ) {
    const actor = await this.core.actor(auth);
    if (isIsolatedTest() || !pushConfig())
      throw new ServiceUnavailableException('Push is unavailable.');
    const subscription = parseSubscription(body);
    const claims = verifySessionToken(auth);
    const db = await this.core.db();
    const rows = await db.query(
      `INSERT INTO public.web_push_devices
      (endpoint,p256dh,auth_secret,user_id,session_fingerprint,auth_version,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (endpoint) DO UPDATE SET expires_at=EXCLUDED.expires_at,
        session_fingerprint=EXCLUDED.session_fingerprint,
        subscribed_at=CASE WHEN web_push_devices.session_fingerprint=EXCLUDED.session_fingerprint
          THEN web_push_devices.subscribed_at ELSE clock_timestamp() END
      WHERE web_push_devices.user_id=EXCLUDED.user_id AND web_push_devices.auth_version=EXCLUDED.auth_version
        AND web_push_devices.p256dh=EXCLUDED.p256dh AND web_push_devices.auth_secret=EXCLUDED.auth_secret
        AND (web_push_devices.session_fingerprint=EXCLUDED.session_fingerprint OR web_push_devices.expires_at<=now()
          OR EXISTS (SELECT 1 FROM public.revoked_web_sessions r WHERE r.fingerprint=web_push_devices.session_fingerprint))
      RETURNING id`,
      [
        subscription.endpoint,
        subscription.keys.p256dh,
        subscription.keys.auth,
        actor.id,
        claims.fingerprint,
        claims.version,
        claims.expiresAt,
      ],
    );
    if (!rows.length)
      throw new ConflictException('Renew the subscription on this device.');
  }

  @Post('unsubscribe')
  @HttpCode(204)
  async unsubscribe(
    @Headers('authorization') auth: string,
    @Body() body: { endpoint: string },
  ) {
    const actor = await this.core.actor(auth);
    const db = await this.core.db();
    await db.query(
      'DELETE FROM public.web_push_devices WHERE endpoint=$1 AND user_id=$2 AND session_fingerprint=$3',
      [
        pushEndpoint(body?.endpoint),
        actor.id,
        verifySessionToken(auth).fingerprint,
      ],
    );
  }
}
