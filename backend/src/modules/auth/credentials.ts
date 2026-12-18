import { requireJwtSecret } from './session-config';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriveLegacy = promisify(scrypt);
export const legacyVerifierPattern = /^[0-9a-f]{32}:[0-9a-f]{128}$/;
const bcryptPattern = /^\$2[ab]\$(?:0[4-9]|1[0-4])\$[./A-Za-z0-9]{53}$/;
const bcryptRounds = 12;
let absentVerifier: Promise<string> | undefined;
const tokenHeader = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString(
  'base64url',
);
const sessionLifetimeSeconds = 15 * 24 * 60 * 60;
// Previously issued 12-hour JWTs can still be used or revoked until their signed expiry.
const acceptedLifetimes = new Set([sessionLifetimeSeconds, 12 * 60 * 60]);
const accountId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validLoginPassword(password: unknown): password is string {
  return (
    typeof password === 'string' &&
    password.length > 0 &&
    password.length <= 1024
  );
}

export async function hashPassword(password: unknown) {
  if (!validLoginPassword(password) || password.length < 8) {
    throw new BadRequestException('Enter a password of at least 8 characters.');
  }
  if (Buffer.byteLength(password, 'utf8') > 72) {
    throw new BadRequestException('Passwords must be 72 UTF-8 bytes or fewer.');
  }
  return bcrypt.hash(password, bcryptRounds);
}

export function canUpgradePassword(password: string, verifier: string) {
  return (
    legacyVerifierPattern.test(verifier) &&
    password.length >= 8 &&
    Buffer.byteLength(password, 'utf8') <= 72
  );
}

export async function verifyPassword(password: unknown, verifier: unknown) {
  if (!validLoginPassword(password)) return false;
  if (typeof verifier === 'string' && legacyVerifierPattern.test(verifier)) {
    const [salt, digest] = verifier.split(':');
    return timingSafeEqual(
      (await deriveLegacy(password, salt, 64)) as Buffer,
      Buffer.from(digest, 'hex'),
    );
  }
  if (Buffer.byteLength(password, 'utf8') > 72) return false;
  if (typeof verifier === 'string' && bcryptPattern.test(verifier))
    return bcrypt.compare(password, verifier);
  absentVerifier ??= bcrypt.hash(randomBytes(32), bcryptRounds);
  await bcrypt.compare(password, await absentVerifier);
  return false;
}

function sign(value: string) {
  return createHmac('sha256', requireJwtSecret()).update(value).digest();
}

type Claims = {
  sub: string;
  jti?: string;
  ver: number;
  iat: number;
  exp: number;
  iss: string;
  aud: string;
};

export function issueSessionToken(id: string, version: number) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const claims: Claims = {
    sub: id,
    jti: randomBytes(16).toString('base64url'),
    ver: version,
    iat: issuedAt,
    exp: issuedAt + sessionLifetimeSeconds,
    iss: 'tms',
    aud: 'tms-web',
  };
  const value =
    tokenHeader +
    '.' +
    Buffer.from(JSON.stringify(claims)).toString('base64url');
  return value + '.' + sign(value).toString('base64url');
}

export function verifySessionToken(authorization?: string) {
  const parts =
    /^Bearer ([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{1,1024})\.([A-Za-z0-9_-]{43})$/i.exec(
      authorization ?? '',
    );
  if (!parts || parts[1] !== tokenHeader) throw new UnauthorizedException();
  const digest = sign(parts[1] + '.' + parts[2]);
  if (
    !timingSafeEqual(digest, Buffer.from(parts[3], 'base64url')) ||
    digest.toString('base64url') !== parts[3]
  ) {
    throw new UnauthorizedException();
  }
  let claims: Partial<Claims>;
  try {
    claims = JSON.parse(Buffer.from(parts[2], 'base64url').toString('utf8'));
  } catch {
    throw new UnauthorizedException();
  }
  const now = Math.floor(Date.now() / 1000);
  if (
    !claims ||
    typeof claims.sub !== 'string' ||
    !accountId.test(claims.sub) ||
    !Number.isSafeInteger(claims.ver) ||
    claims.ver < 1 ||
    claims.ver > 2147483647 ||
    !Number.isSafeInteger(claims.iat) ||
    !Number.isSafeInteger(claims.exp) ||
    claims.iat > now ||
    claims.exp <= now ||
    !acceptedLifetimes.has(claims.exp - claims.iat) ||
    claims.iss !== 'tms' ||
    claims.aud !== 'tms-web'
  ) {
    throw new UnauthorizedException();
  }
  return {
    id: claims.sub,
    version: claims.ver,
    fingerprint: parts[3],
    expiresAt: new Date(claims.exp * 1000),
  };
}
