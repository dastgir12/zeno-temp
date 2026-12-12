import { describe, expect, it } from 'vitest';
import { CookieParseError, parseCookieHeader, parseCookieInput } from './cookies.js';

const A = 'a'.repeat(40);
const C = 'c'.repeat(64);

describe('parseCookieInput', () => {
  it('takes a raw DevTools Cookie header, with or without the "Cookie:" prefix, in order', () => {
    const raw = `Cookie: guest_id=v1%3A1; gt=209; twid=u%3D42; auth_token=${A}; lang=en; ct0=${C}; cf_clearance=zz; g_state={"i_l":0}`;
    const s = parseCookieInput(raw);
    expect(s.authToken).toBe(A);
    expect(s.ct0).toBe(C);
    expect(s.twid).toBe('u%3D42');
    expect(s.jar?.map((c) => c.name)).toEqual(['guest_id', 'gt', 'twid', 'auth_token', 'lang', 'ct0', 'cf_clearance', 'g_state']);
    // A value containing '=' survives intact.
    expect(s.jar?.find((c) => c.name === 'g_state')?.value).toBe('{"i_l":0}');
    expect(parseCookieInput(raw.replace('Cookie: ', ''))).toEqual(s);
  });

  it('takes a Cookie-Editor export as JSON text or as an array, keeping only X domains', () => {
    const arr = [
      { name: 'auth_token', value: A, domain: '.x.com' },
      { name: 'ct0', value: C, domain: '.x.com' },
      { name: 'twid', value: 'u%3D7', domain: '.x.com' },
      { name: 'kdt', value: 'k', domain: 'x.com' },
      { name: 'unrelated', value: 'no', domain: '.google.com' },
    ];
    const fromArray = parseCookieInput(arr);
    expect(fromArray.jar?.map((c) => c.name)).toEqual(['auth_token', 'ct0', 'twid', 'kdt']);
    expect(parseCookieInput(JSON.stringify(arr))).toEqual(fromArray);
  });

  it('explains what is missing instead of failing vaguely', () => {
    expect(() => parseCookieInput(`ct0=${C}; lang=en`)).toThrow(/Missing auth_token, twid/);
    expect(() => parseCookieInput('[not json')).toThrow(CookieParseError);
    expect(() => parseCookieInput('hello world')).toThrow(/raw Cookie header/);
    expect(() => parseCookieInput(`auth_token=short; ct0=${C}; twid=u%3D1`)).toThrow(/truncated/);
  });

  it('parseCookieHeader ignores empty segments and keeps the first of a duplicated name', () => {
    expect(parseCookieHeader('a=1;; b=2; a=3')).toEqual([
      { name: 'a', value: '1' },
      { name: 'b', value: '2' },
      { name: 'a', value: '3' },
    ]);
    const s = parseCookieInput(`auth_token=${A}; ct0=${C}; twid=u%3D1; auth_token=other`);
    expect(s.authToken).toBe(A);
    expect(s.jar?.filter((c) => c.name === 'auth_token')).toHaveLength(1);
  });
});
