import type { XAuthCookies, XCookie } from './types.js';

/**
 * Turns whatever a user can easily copy out of their browser into a session:
 *
 *  - the raw `Cookie` request header from DevTools ("a=1; b=2; …", with or
 *    without a leading "Cookie:"),
 *  - a Cookie-Editor JSON export (an array of {name, value, domain, …}),
 *  - or an already-split list of {name, value} pairs.
 *
 * Nobody should have to pick auth_token, ct0 and twid out by hand.
 */

const X_DOMAINS = ['x.com', 'twitter.com'];

export class CookieParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CookieParseError';
  }
}

/** "Cookie: a=1; b=2" or "a=1; b=2" -> ordered pairs. */
export function parseCookieHeader(raw: string): XCookie[] {
  return raw
    .replace(/^\s*cookie\s*:/i, '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq === -1) return { name: part, value: '' };
      return { name: part.slice(0, eq).trim(), value: part.slice(eq + 1).trim() };
    })
    .filter((c) => c.name.length > 0);
}

/** A Cookie-Editor export (or any array of {name, value, domain?}) -> ordered pairs for X's domains. */
export function parseCookieExport(value: unknown): XCookie[] {
  if (!Array.isArray(value)) {
    throw new CookieParseError('Expected a JSON array of cookies (Cookie-Editor: Export, then Export as JSON)');
  }
  const pairs: XCookie[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const { name, value: v, domain } = entry as { name?: unknown; value?: unknown; domain?: unknown };
    if (typeof name !== 'string' || typeof v !== 'string' || name.length === 0) continue;
    const d = typeof domain === 'string' ? domain.toLowerCase() : '';
    if (d && !X_DOMAINS.some((x) => d.includes(x))) continue;
    pairs.push({ name, value: v });
  }
  return pairs;
}

/** Ordered pairs -> a session, insisting on the three cookies X needs. */
export function sessionFromCookies(pairs: XCookie[]): XAuthCookies {
  const jar: XCookie[] = [];
  const seen = new Set<string>();
  let authToken: string | undefined;
  let ct0: string | undefined;
  let twid: string | undefined;
  for (const { name, value } of pairs) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (name === 'auth_token') authToken = value;
    else if (name === 'ct0') ct0 = value;
    else if (name === 'twid') twid = value;
    jar.push({ name, value });
  }
  const missing = [!authToken && 'auth_token', !ct0 && 'ct0', !twid && 'twid'].filter(Boolean);
  if (missing.length > 0 || !authToken || !ct0 || !twid) {
    throw new CookieParseError(
      `Missing ${missing.join(', ')}. Copy the cookies while signed in to x.com; a signed-out page does not have them.`,
    );
  }
  if (authToken.length < 10 || ct0.length < 10) {
    throw new CookieParseError('auth_token and ct0 look truncated; copy the whole Cookie header');
  }
  return { authToken, ct0, twid, jar };
}

/**
 * The one entry point: a raw header string, JSON text of a Cookie-Editor
 * export, or an already-parsed array. Format is detected, never asked for.
 */
export function parseCookieInput(input: string | unknown[]): XAuthCookies {
  if (Array.isArray(input)) return sessionFromCookies(parseCookieExport(input));
  const text = input.trim();
  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CookieParseError('That looks like JSON but does not parse; paste the whole Cookie-Editor export');
    }
    return sessionFromCookies(parseCookieExport(parsed));
  }
  if (text.includes('=')) return sessionFromCookies(parseCookieHeader(text));
  throw new CookieParseError('Paste either your raw Cookie header (name=value; …) or the Cookie-Editor JSON export');
}
