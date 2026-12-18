import { createHmac } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import {
  hashPassword,
  issueSessionToken,
  verifyPassword,
  verifySessionToken,
} from './credentials';

const id = '1e73ceff-9713-4de4-a552-4df92f559dde';
const secret = 'offline-test-signing-key-with-no-live-value';

function signedBearerWithLifetime(seconds: number) {
  const [header, body] = issueSessionToken(id, 7).split('.');
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  claims.exp = claims.iat + seconds;
  const payload =
    header + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(payload)
    .digest('base64url');
  return 'Bearer ' + payload + '.' + signature;
}

describe('session credentials', () => {
  const originalSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = secret;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  it('issues distinct signed JWTs without authorization claims', () => {
    const token = issueSessionToken(id, 7);
    expect(verifySessionToken('Bearer ' + token)).toMatchObject({
      id,
      version: 7,
    });
    expect(issueSessionToken(id, 7)).not.toBe(token);
    const [header, body] = token.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
    expect(claims).toMatchObject({
      sub: id,
      ver: 7,
      iss: 'tms',
      aud: 'tms-web',
    });
    expect(claims).not.toHaveProperty('role');
    expect(claims).not.toHaveProperty('companyId');
  });

  it('accepts a new session until the exact 15-day deadline', () => {
    const start = Date.UTC(2026, 0, 1);
    const end = Date.UTC(2026, 0, 16);
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const bearer = 'Bearer ' + issueSessionToken(id, 7);
    expect(verifySessionToken(bearer).expiresAt).toEqual(new Date(end));
    now.mockReturnValue(end - 1);
    expect(verifySessionToken(bearer).id).toBe(id);
    now.mockReturnValue(end);
    expect(() => verifySessionToken(bearer)).toThrow('Unauthorized');
  });

  it('honors the original expiry of a previously issued 12-hour session', () => {
    const start = Date.UTC(2026, 0, 1);
    const end = Date.UTC(2026, 0, 1, 12);
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const bearer = signedBearerWithLifetime(12 * 3600);
    now.mockReturnValue(end - 1);
    expect(verifySessionToken(bearer).expiresAt).toEqual(new Date(end));
    now.mockReturnValue(end);
    expect(() => verifySessionToken(bearer)).toThrow('Unauthorized');
  });

  it('rejects a signed lifetime longer than 15 days', () => {
    const bearer = signedBearerWithLifetime(15 * 24 * 3600 + 1);
    expect(() => verifySessionToken(bearer)).toThrow('Unauthorized');
  });

  it('rejects altered and retired bearer formats', () => {
    const token = issueSessionToken(id, 7);
    const [header, body] = token.split('.');
    expect(() => verifySessionToken('Bearer ' + token + 'extra')).toThrow(
      'Unauthorized',
    );
    expect(() =>
      verifySessionToken(`Bearer ${header}.${body}.${'A'.repeat(43)}`),
    ).toThrow('Unauthorized');
    const legacy =
      body + '.' + createHmac('sha256', secret).update(body).digest('hex');
    expect(() => verifySessionToken('Bearer ' + legacy)).toThrow(
      'Unauthorized',
    );
  });

  it('uses salted bcrypt hashes with 12 rounds and rejects wrong passwords or missing verifiers', async () => {
    const password = ' password with spaces ';
    const first = await hashPassword(password);
    const second = await hashPassword(password);
    expect(bcrypt.getRounds(first)).toBe(12);
    expect(first).not.toBe(second);
    await expect(verifyPassword(password, first)).resolves.toBe(true);
    await expect(verifyPassword(password.trim(), first)).resolves.toBe(false);
    await expect(verifyPassword(password, password)).resolves.toBe(false);
    await expect(verifyPassword(password, undefined)).resolves.toBe(false);
  });

  it('rejects passwords over the bcrypt UTF-8 limit without truncating', async () => {
    const password = 'é'.repeat(36);
    const verifier = await hashPassword(password);
    await expect(verifyPassword(password + '!', verifier)).resolves.toBe(false);
    await expect(hashPassword(password + '!')).rejects.toThrow(
      '72 UTF-8 bytes',
    );
  });
});
