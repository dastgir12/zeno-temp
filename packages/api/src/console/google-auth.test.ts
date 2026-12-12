import { describe, expect, it, vi } from 'vitest';
import { GoogleVerifier } from './google-auth.js';

function fakeFetch(status: number, body: Record<string, unknown>) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

const base = { clientId: 'client-1', allowedDomain: 'outbound-group.com' };

describe('GoogleVerifier', () => {
  it('accepts a verified token for the allowed domain and caches it until expiry', async () => {
    const now = 1_000_000;
    const fetchImpl = fakeFetch(200, {
      aud: 'client-1',
      email: 'Bjarne@Outbound-Group.com',
      email_verified: 'true',
      hd: 'outbound-group.com',
      name: 'Bjarne',
      exp: String(Math.floor(now / 1000) + 3600),
    });
    const v = new GoogleVerifier({ ...base, fetchImpl, now: () => now });
    const user = await v.verify('tok');
    expect(user).toMatchObject({ email: 'bjarne@outbound-group.com', name: 'Bjarne', expiresAt: now + 3_600_000 });
    await v.verify('tok');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects other domains, other audiences, unverified emails and invalid tokens', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ aud: 'client-1', email: 'x@gmail.com', email_verified: 'true' }, 'WRONG_DOMAIN'],
      [{ aud: 'client-1', email: 'x@outbound-group.com', email_verified: 'true', hd: 'evil.example' }, 'WRONG_DOMAIN'],
      [{ aud: 'other', email: 'x@outbound-group.com', email_verified: 'true', hd: 'outbound-group.com' }, 'INVALID_TOKEN'],
      [{ aud: 'client-1', email: 'x@outbound-group.com', email_verified: 'false', hd: 'outbound-group.com' }, 'INVALID_TOKEN'],
      [{ error: 'invalid_token' }, 'INVALID_TOKEN'],
    ];
    for (const [body, code] of cases) {
      const v = new GoogleVerifier({ ...base, fetchImpl: fakeFetch(body.error ? 400 : 200, body) });
      await expect(v.verify('t')).rejects.toMatchObject({ code });
    }
  });
});
