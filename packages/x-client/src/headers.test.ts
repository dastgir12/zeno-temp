import { describe, expect, it } from 'vitest';
import { applySetCookieRotation, buildCommonHeaders, buildCookieHeader, getSecChUa, getSecChUaPlatform, pickUserAgent } from './headers.js';
import { CHROME_120_USER_AGENT } from './http-client.js';

describe('pickUserAgent', () => {
  it('is stable for the same account and honours an override verbatim', () => {
    const a = pickUserAgent('token-a');
    expect(pickUserAgent('token-a')).toBe(a);
    expect(a).toContain('Chrome/120');
    expect(pickUserAgent('token-a', 'custom-ua')).toBe('custom-ua');
  });
});

describe('client hints', () => {
  it('derives sec-ch-ua from the UA major version', () => {
    expect(getSecChUa(CHROME_120_USER_AGENT)).toBe('"Chromium";v="120", "Google Chrome";v="120", "Not-A.Brand";v="99"');
    expect(getSecChUa('Mozilla/5.0 Chrome/125.0 Edg/125.0')).toContain('"Microsoft Edge";v="125"');
  });

  it('derives the platform hint from the UA', () => {
    expect(getSecChUaPlatform(CHROME_120_USER_AGENT)).toBe('"macOS"');
    expect(getSecChUaPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('"Windows"');
    expect(getSecChUaPlatform('Mozilla/5.0 (X11; Linux x86_64)')).toBe('"Linux"');
  });
});

describe('buildCommonHeaders', () => {
  it('sends only the three session cookies and the CSRF echo', () => {
    const headers = buildCommonHeaders({ authToken: 'A', ct0: 'C', twid: 'u%3D1' }, 'BEARER', CHROME_120_USER_AGENT);
    expect(headers.cookie).toBe('auth_token=A; ct0=C; twid=u%3D1');
    expect(headers['x-csrf-token']).toBe('C');
    expect(headers.authorization).toBe('Bearer BEARER');
    expect(headers['user-agent']).toBe(CHROME_120_USER_AGENT);
    expect(headers['sec-ch-ua']).toContain('v="120"');
    expect(headers.priority).toBe('u=1, i');
    expect(headers.referer).toBe('https://x.com/messages');
  });

  it('sends the full jar in order when present, with rotated auth values and CF cookies stripped', () => {
    const auth = {
      authToken: 'NEWAUTH',
      ct0: 'NEWCT0',
      twid: 'u%3D42',
      jar: [
        { name: 'guest_id', value: 'v1%3A1' },
        { name: 'auth_token', value: 'STALE' },
        { name: '__cf_bm', value: 'ipbound' },
        { name: 'ct0', value: 'STALECT0' },
        { name: 'kdt', value: 'abc' },
        { name: 'twid', value: 'u%3D42' },
        { name: 'personalization_id', value: '"v1_x"' },
      ],
    };
    const cookie = buildCookieHeader(auth);
    // Jar order preserved, __cf_bm dropped, auth_token/ct0 use the current values.
    expect(cookie).toBe('guest_id=v1%3A1; auth_token=NEWAUTH; ct0=NEWCT0; kdt=abc; twid=u%3D42; personalization_id="v1_x"');
    expect(cookie).not.toContain('__cf_bm');
    expect(cookie).not.toContain('STALE');
  });

  it('appends missing auth cookies when the jar lacks them', () => {
    const cookie = buildCookieHeader({ authToken: 'A', ct0: 'C', twid: 'u%3D1', jar: [{ name: 'guest_id', value: 'g' }] });
    expect(cookie).toBe('auth_token=A; guest_id=g; ct0=C; twid=u%3D1');
  });
});

describe('applySetCookieRotation', () => {
  it('updates ct0, auth_token and twid from Set-Cookie and reports the change', () => {
    const auth = { authToken: 'old', ct0: 'oldct0', twid: 'u%3D1' };
    const headers = new Headers();
    headers.append('set-cookie', 'ct0=newct0; Path=/; Secure');
    headers.append('set-cookie', 'auth_token=newauth; HttpOnly');
    expect(applySetCookieRotation(auth, headers)).toBe(true);
    expect(auth).toEqual({ authToken: 'newauth', ct0: 'newct0', twid: 'u%3D1' });
  });

  it('ignores empty values and unrelated cookies', () => {
    const auth = { authToken: 'a', ct0: 'c' };
    const headers = new Headers();
    headers.append('set-cookie', 'ct0=""; Path=/');
    headers.append('set-cookie', '__cf_bm=zzz; Path=/');
    expect(applySetCookieRotation(auth, headers)).toBe(false);
    expect(auth).toEqual({ authToken: 'a', ct0: 'c' });
  });

  it('keeps the jar in step: updates a rotated jar cookie, appends a new one, drops CF cookies', () => {
    const auth = {
      authToken: 'a',
      ct0: 'c',
      twid: 'u%3D1',
      jar: [
        { name: 'guest_id', value: 'old' },
        { name: 'auth_token', value: 'a' },
      ],
    };
    const headers = new Headers();
    headers.append('set-cookie', 'guest_id=new; Path=/');
    headers.append('set-cookie', 'att=freshatt; Path=/');
    headers.append('set-cookie', '__cf_bm=ignore; Path=/');
    expect(applySetCookieRotation(auth, headers)).toBe(true);
    expect(auth.jar).toEqual([
      { name: 'guest_id', value: 'new' },
      { name: 'auth_token', value: 'a' },
      { name: 'att', value: 'freshatt' },
    ]);
  });
});
