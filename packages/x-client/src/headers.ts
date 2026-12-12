import { CHROME_120_USER_AGENT } from './http-client.js';
import { getXClientLogger } from './logger.js';
import { addClientTransactionId } from './transaction-id.js';
import type { XAuthCookies } from './types.js';

// Rotating set of realistic Chrome user agents across major platforms. A
// single static UA across all accounts is a strong bot signal.
//
// All entries are Chrome 120 because the TLS/HTTP2 fingerprint emitted by
// cycletls in http-client.ts is locked to Chrome 120. UA-major and JA3-major
// disagreeing is itself a fingerprint: the OS varies, the version does not.
const USER_AGENT_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
];

/**
 * Returns a stable but varied user agent derived from the account's auth
 * token. The same account always gets the same UA; different accounts differ.
 * An override is honoured verbatim.
 */
export function pickUserAgent(authToken: string, override?: string): string {
  if (override) return override;
  const hash = authToken.split('').reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0);
  return USER_AGENT_POOL[hash % USER_AGENT_POOL.length] ?? CHROME_120_USER_AGENT;
}

function extractChromiumMajorVersion(userAgent: string): string {
  const edgeMatch = userAgent.match(/Edg\/(\d+)/);
  if (edgeMatch?.[1]) return edgeMatch[1];
  const chromeMatch = userAgent.match(/Chrome\/(\d+)/);
  if (chromeMatch?.[1]) return chromeMatch[1];
  return '120';
}

/** sec-ch-ua hint matching the UA, so the hint always tracks the UA. */
export function getSecChUa(userAgent: string): string {
  const version = extractChromiumMajorVersion(userAgent);
  if (userAgent.includes('Edg/')) {
    return `"Microsoft Edge";v="${version}", "Chromium";v="${version}", "Not-A.Brand";v="99"`;
  }
  return `"Chromium";v="${version}", "Google Chrome";v="${version}", "Not-A.Brand";v="99"`;
}

export function getSecChUaMobile(userAgent: string): string {
  return userAgent.includes('Mobile') ? '?1' : '?0';
}

export function getSecChUaPlatform(userAgent: string): string {
  if (userAgent.includes('Windows NT')) return '"Windows"';
  if (userAgent.includes('Macintosh')) return '"macOS"';
  if (userAgent.includes('Linux')) return '"Linux"';
  return '"Windows"';
}

export interface CommonHeaderOptions {
  referer?: string;
}

/**
 * Cookies bound to the browser IP that set them. Forwarding these from a
 * different (proxy) IP is a strong bot signal, so they are dropped from an
 * imported jar even though the rest of the jar is kept.
 */
const IP_BOUND_COOKIES = new Set(['__cf_bm', 'cf_clearance', 'cf_bm']);

/**
 * The `cookie` header for an authenticated request.
 *
 * When the session carries a full jar (a real browser export), it is sent in
 * export order so the request looks like a genuine session rather than the
 * three-cookie shape Cloudflare's bot-fight flags. auth_token, ct0 and twid
 * always reflect the current (possibly rotated) credential values, and the
 * IP-bound Cloudflare cookies are stripped.
 */
export function buildCookieHeader(auth: XAuthCookies): string {
  if (auth.jar && auth.jar.length > 0) {
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const { name, value } of auth.jar) {
      if (IP_BOUND_COOKIES.has(name) || seen.has(name)) continue;
      seen.add(name);
      if (name === 'auth_token') parts.push(`auth_token=${auth.authToken}`);
      else if (name === 'ct0') parts.push(`ct0=${auth.ct0}`);
      else if (name === 'twid') parts.push(auth.twid ? `twid=${auth.twid}` : '');
      else parts.push(`${name}=${value}`);
    }
    if (!seen.has('auth_token')) parts.unshift(`auth_token=${auth.authToken}`);
    if (!seen.has('ct0')) parts.push(`ct0=${auth.ct0}`);
    if (auth.twid && !seen.has('twid')) parts.push(`twid=${auth.twid}`);
    return parts.filter(Boolean).join('; ');
  }
  let cookieStr = `auth_token=${auth.authToken}; ct0=${auth.ct0}`;
  if (auth.twid) cookieStr += `; twid=${auth.twid}`;
  return cookieStr;
}

/**
 * The header set the x.com web client sends on every authenticated XHR.
 */
export function buildCommonHeaders(
  auth: XAuthCookies,
  bearerToken: string,
  userAgent: string,
  options: CommonHeaderOptions = {},
): Record<string, string> {
  const resolvedUa = pickUserAgent(auth.authToken, userAgent);
  const cookieStr = buildCookieHeader(auth);
  return {
    authorization: `Bearer ${bearerToken}`,
    'x-csrf-token': auth.ct0,
    cookie: cookieStr,
    'content-type': 'application/json',
    'user-agent': resolvedUa,
    'x-twitter-client-language': 'en',
    'x-twitter-active-user': 'yes',
    'x-twitter-auth-type': 'OAuth2Session',
    accept: '*/*',
    'accept-encoding': 'gzip, deflate, br, zstd',
    'accept-language': 'en-US,en;q=0.9',
    origin: 'https://x.com',
    referer: options.referer ?? 'https://x.com/messages',
    'sec-ch-ua': getSecChUa(resolvedUa),
    'sec-ch-ua-mobile': getSecChUaMobile(resolvedUa),
    'sec-ch-ua-platform': getSecChUaPlatform(resolvedUa),
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    // Chrome's fetch priority hint, sent on every same-origin XHR. Its
    // absence is one of the cheaper bot signals to detect.
    priority: 'u=1, i',
  };
}

export interface GraphqlHeaderOptions extends CommonHeaderOptions {
  proxyUrl?: string;
  method?: string;
  /** When false, a failed transaction-id bootstrap is logged and the request proceeds without the header. */
  requireTransactionId?: boolean;
  skipTransactionId?: boolean;
}

export async function buildGraphqlHeaders(
  auth: XAuthCookies,
  bearerToken: string,
  userAgent: string,
  requestUrl: string,
  options: GraphqlHeaderOptions = {},
): Promise<Record<string, string>> {
  const headers = buildCommonHeaders(auth, bearerToken, userAgent, options);
  if (options.skipTransactionId) return headers;
  try {
    await addClientTransactionId(headers, options.method ?? 'GET', requestUrl, options.proxyUrl);
  } catch (err) {
    if (options.requireTransactionId === false) {
      getXClientLogger().warn(
        { err: (err as Error)?.message ?? err },
        'Continuing request without x-client-transaction-id after optional bootstrap failure',
      );
      return headers;
    }
    throw err;
  }
  return headers;
}

/**
 * X rotates `ct0` (and occasionally `auth_token`/`twid`) on certain auth
 * events via Set-Cookie. Without this hook every subsequent request would
 * carry the stale `ct0` and get 403'd, which the classifier could misread as
 * session expiry. Mutates `auth` in place; returns true when anything changed.
 */
export function applySetCookieRotation(auth: XAuthCookies, headers: Headers): boolean {
  const getter = (headers as { getSetCookie?: () => string[] }).getSetCookie;
  let setCookies: string[];
  if (typeof getter === 'function') {
    setCookies = getter.call(headers);
  } else {
    const single = headers.get('set-cookie');
    setCookies = single ? [single] : [];
  }
  if (setCookies.length === 0) return false;

  let changed = false;
  for (const raw of setCookies) {
    const firstSegment = raw.split(';', 1)[0] ?? '';
    const eq = firstSegment.indexOf('=');
    if (eq === -1) continue;
    const name = firstSegment.slice(0, eq).trim();
    const value = firstSegment.slice(eq + 1).trim();
    if (!value || value === '""') continue;
    if (name === 'ct0' && value !== auth.ct0) {
      auth.ct0 = value;
      changed = true;
    } else if (name === 'auth_token' && value !== auth.authToken) {
      auth.authToken = value;
      changed = true;
    } else if (name === 'twid' && value !== auth.twid) {
      auth.twid = value;
      changed = true;
    }
    // Keep the rest of the jar in step so a rotated non-auth cookie (kdt, att,
    // guest_id, …) is not sent stale on the next request.
    if (auth.jar && !IP_BOUND_COOKIES.has(name)) {
      const entry = auth.jar.find((c) => c.name === name);
      if (entry) {
        if (entry.value !== value) {
          entry.value = value;
          changed = true;
        }
      } else if (name !== 'auth_token' && name !== 'ct0' && name !== 'twid') {
        auth.jar.push({ name, value });
        changed = true;
      }
    }
  }
  return changed;
}
