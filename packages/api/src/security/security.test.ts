import { describe, expect, it } from 'vitest';
import { CustomerGoogleAuthError, CustomerGoogleVerifier } from './google-customer.js';
import { JWT_AUDIENCE, JWT_ISSUER, signCustomerAccessToken, verifyCustomerAccessToken } from './jwt.js';
import {
  hashPassword,
  MAX_PASSWORD_LENGTH,
  needsPasswordRehash,
  verifyDummyPassword,
  verifyPassword,
} from './password.js';

const TEST_SECRET = 'dGVzdC1qd3Qtc2VjcmV0LTMyLWJ5dGVzLWZvci10ZXN0cy0xMjM=';

describe('password security', () => {
  it('hashes with Argon2id OWASP baseline and verifies round-trip', async () => {
    const phc = await hashPassword('CorrectHorseBattery99!');
    expect(phc.startsWith('$argon2id$v=19$m=19456,t=2,p=1$')).toBe(true);
    expect(needsPasswordRehash(phc)).toBe(false);

    const ok = await verifyPassword('CorrectHorseBattery99!', phc);
    expect(ok).toEqual({ valid: true, needsRehash: false });

    const bad = await verifyPassword('WrongPassword', phc);
    expect(bad).toEqual({ valid: false, needsRehash: false });
  });

  it('flags weaker parameters for rehash and rejects overlong passwords', async () => {
    expect(needsPasswordRehash('$argon2id$v=19$m=4096,t=2,p=1$salt$hash')).toBe(true);
    expect(needsPasswordRehash('$scrypt$N=16384,r=8,p=1$salt$hash')).toBe(true);

    const tooLong = 'x'.repeat(MAX_PASSWORD_LENGTH + 1);
    await expect(hashPassword(tooLong)).rejects.toThrow(/between 8 and 128/);
    expect(await verifyPassword(tooLong, '$argon2id$v=19$m=19456,t=2,p=1$abc$def')).toEqual({
      valid: false,
      needsRehash: false,
    });
    await expect(verifyDummyPassword('unknown-user-pass')).resolves.toBeUndefined();
  });
});

describe('customer JWT security', () => {
  it('signs and verifies pinned HS256 tokens with required claims', async () => {
    const token = await signCustomerAccessToken({
      userId: 'user-1',
      tenantId: 'tenant-1',
      tokenVersion: 2,
      secret: TEST_SECRET,
      ttlSeconds: 900,
    });

    const claims = await verifyCustomerAccessToken(token, TEST_SECRET);
    expect(claims).toEqual({
      userId: 'user-1',
      tenantId: 'tenant-1',
      tokenVersion: 2,
      type: 'customer',
    });
  });

  it('rejects alg:none tokens, wrong secret, and expired tokens', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: 'user-1',
        tid: 'tenant-1',
        tv: 1,
        type: 'customer',
        iss: JWT_ISSUER,
        aud: JWT_AUDIENCE,
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
    ).toString('base64url');
    expect(await verifyCustomerAccessToken(`${header}.${payload}.`, TEST_SECRET)).toBeNull();

    const signed = await signCustomerAccessToken({
      userId: 'user-1',
      tenantId: 'tenant-1',
      tokenVersion: 1,
      secret: TEST_SECRET,
      ttlSeconds: 60,
    });
    expect(await verifyCustomerAccessToken(signed, 'different-secret-that-is-32-bytes-long!!')).toBeNull();

    const expired = await signCustomerAccessToken({
      userId: 'user-1',
      tenantId: 'tenant-1',
      tokenVersion: 1,
      secret: TEST_SECRET,
      ttlSeconds: -10,
    });
    expect(await verifyCustomerAccessToken(expired, TEST_SECRET)).toBeNull();
  });
});

describe('CustomerGoogleVerifier', () => {
  it('accepts verified Google accounts on any domain and checks aud, iss, exp, email_verified', async () => {
    const nowMs = 1_700_000_000_000;
    const expSec = Math.floor(nowMs / 1000) + 600;
    const verifier = new CustomerGoogleVerifier({
      clientId: 'customer-client.apps.googleusercontent.com',
      now: () => nowMs,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            aud: 'customer-client.apps.googleusercontent.com',
            iss: 'https://accounts.google.com',
            sub: 'google-sub-123',
            email: 'Founder@Example.com',
            email_verified: 'true',
            name: 'Amna',
            exp: String(expSec),
          }),
          { status: 200 },
        )) as typeof fetch,
    });

    const user = await verifier.verify('id-token-1');
    expect(user).toEqual({
      sub: 'google-sub-123',
      email: 'founder@example.com',
      name: 'Amna',
      expiresAt: expSec * 1000,
    });

    const badAud = new CustomerGoogleVerifier({
      clientId: 'customer-client.apps.googleusercontent.com',
      now: () => nowMs,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            aud: 'other-client',
            iss: 'accounts.google.com',
            sub: 's',
            email: 'a@b.com',
            email_verified: true,
            exp: String(expSec),
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    await expect(badAud.verify('id-token-2')).rejects.toBeInstanceOf(CustomerGoogleAuthError);

    const unverified = new CustomerGoogleVerifier({
      clientId: 'customer-client.apps.googleusercontent.com',
      now: () => nowMs,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            aud: 'customer-client.apps.googleusercontent.com',
            iss: 'accounts.google.com',
            sub: 's',
            email: 'a@b.com',
            email_verified: false,
            exp: String(expSec),
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    await expect(unverified.verify('id-token-3')).rejects.toThrow(/verified email/);
  });
});
