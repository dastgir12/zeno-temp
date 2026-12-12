/**
 * Browser-impersonating HTTP client for all x.com requests.
 *
 * Wraps `cycletls` (Go-based TLS-impersonation HTTP client). The Node TLS
 * stack used by `undici` advertises a JA3/JA4 fingerprint that Cloudflare
 * flags as bot; X serves bot-fingerprinted clients lower 429 thresholds and
 * occasional 403s. By advertising a real Chrome JA3 + HTTP/2 fingerprint we
 * look indistinguishable from the actual web app at the transport layer.
 *
 * Ported from Scweet's `curl_cffi` usage with `impersonate="chrome120"`.
 *
 * Lifecycle: one CycleTLS process is spawned per Node process (sidecar Go
 * binary, communicates over an internal port). Call `disposeHttpClient()`
 * on shutdown.
 *
 * FINGERPRINT NOTE: every value in this file was captured from a real Chrome
 * 120 session and they must be changed together. Do not bump the UA major
 * without a fresh JA3/HTTP2 capture for that version; Chrome randomises TLS
 * extension order since 110, so a hand-edited JA3 is worse than an old,
 * self-consistent one.
 */
import zlib from 'node:zlib';
import cycletlsModule, { type CycleTLSClient, type CycleTLSResponse } from 'cycletls';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { getXClientLogger } from './logger.js';

/** Host of a proxy URL for logs, without leaking credentials. */
function proxyHostOnly(proxyUrl: string | undefined): string {
  if (!proxyUrl) return '<direct>';
  try {
    return new URL(proxyUrl).host;
  } catch {
    return '<unparseable>';
  }
}

// cycletls is CommonJS and sets both `module.exports` and `.default` to the
// init function. Under Node ESM the default import is the function itself;
// the typings describe the namespace, so resolve whichever shape we got.
type InitCycleTLS = typeof cycletlsModule.default;
const initCycleTLS: InitCycleTLS =
  typeof cycletlsModule === 'function'
    ? (cycletlsModule as unknown as InitCycleTLS)
    : (cycletlsModule as { default: InitCycleTLS }).default;

// JA3 string format: SSLVersion,Cipher,SSLExtension,EllipticCurve,EllipticCurvePointFormat
export const CHROME_120_JA3 =
  '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0';

// HTTP/2 fingerprint matches Chrome 120 SETTINGS, WINDOW_UPDATE, and pseudo-header order.
export const CHROME_120_HTTP2 = '1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p';

/**
 * Header order Chrome 120 actually emits for authenticated XHR/fetch requests
 * to x.com. Cloudflare's bot heuristics inspect the order. cycletls sends
 * headers in this order when `headerOrder` is set; unknown headers follow
 * after, in insertion order.
 */
export const CHROME_120_HEADER_ORDER = [
  'content-length',
  'pragma',
  'cache-control',
  'sec-ch-ua',
  'content-type',
  'sec-ch-ua-mobile',
  'authorization',
  'user-agent',
  'x-csrf-token',
  'x-twitter-auth-type',
  'x-twitter-client-language',
  'x-twitter-active-user',
  'x-client-transaction-id',
  'sec-ch-ua-platform',
  'accept',
  'origin',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'referer',
  'accept-encoding',
  'accept-language',
  'cookie',
  'priority',
];

// User-agent string matches the JA3/HTTP2 profile. Mixing these across versions
// is a strong tell (UA says Chrome 134 but TLS handshake is Chrome 120).
export const CHROME_120_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

let clientPromise: Promise<CycleTLSClient> | null = null;
let clientInstance: CycleTLSClient | null = null;

async function getClient(): Promise<CycleTLSClient> {
  if (clientInstance) return clientInstance;
  if (!clientPromise) {
    clientPromise = initCycleTLS({
      // WebSocket-init deadline in milliseconds. 30 s gives the Go sidecar
      // room to bind its port on slow hosts.
      timeout: 30_000,
      // Clean up the sidecar if the parent exits without calling exit().
      autoExit: true,
    }).then((c) => {
      clientInstance = c;
      return c;
    });
  }
  return clientPromise;
}

export interface ImpersonatedFetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD' | 'PATCH';
  headers?: Record<string, string>;
  body?: string;
  proxyUrl?: string;
  /** Total request timeout in milliseconds. Default 30s. */
  timeoutMs?: number;
  /** Disable JA3 spoofing (used only for health checks, not real requests). */
  disableJa3?: boolean;
}

export interface ImpersonatedResponse {
  status: number;
  /** `true` when status is in [200,300). Mirrors `Response.ok`. */
  ok: boolean;
  /** Real `Headers` instance: supports `.get()`, `.getSetCookie()`. */
  headers: Headers;
  finalUrl: string;
  /** Body is already buffered; async only to match the fetch signature. */
  text(): Promise<string>;
  json<T = unknown>(): Promise<T | null>;
}

function buildHeaders(raw: CycleTLSResponse['headers']): Headers {
  const out = new Headers();
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (Array.isArray(value)) {
      for (const v of value) {
        out.append(lower, String(v));
      }
    } else if (lower === 'set-cookie' && typeof value === 'string' && value.includes('\n')) {
      // cycletls sometimes joins multiple Set-Cookie values with a newline.
      for (const v of value.split(/\r?\n/).filter(Boolean)) {
        out.append(lower, v);
      }
    } else if (value != null) {
      out.append(lower, String(value));
    }
  }
  return out;
}

function toRawBuffer(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (
    typeof data === 'object' &&
    data !== null &&
    (data as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((data as { data?: unknown }).data)
  ) {
    return Buffer.from((data as { data: number[] }).data);
  }
  return null;
}

/**
 * cycletls's Go sidecar passes the response body through verbatim; it does
 * not decompress `Content-Encoding: gzip|deflate|br|zstd`. Since we advertise
 * the full `accept-encoding` set Chrome sends (dropping any one of those would
 * itself be a bot signal), x.com responds with brotli. Decompress here so
 * every caller sees a plain UTF-8 body.
 */
export function decompressBody(buf: Buffer, encoding: string | undefined): Buffer {
  if (!encoding) return buf;
  const enc = encoding.toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') {
      // RFC 7230 says deflate is zlib-wrapped, but many servers send raw
      // deflate; try the wrapped form first and fall back to raw.
      try {
        return zlib.inflateSync(buf);
      } catch {
        return zlib.inflateRawSync(buf);
      }
    }
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
    if (enc === 'zstd') {
      const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer })
        .zstdDecompressSync;
      if (typeof zstd === 'function') return zstd(buf);
    }
  } catch {
    // Fall through: the caller sees invalid JSON and surfaces a clearer error.
  }
  return buf;
}

function bodyToText(data: unknown, contentEncoding: string | undefined): string {
  if (typeof data === 'string') return data;
  if (data == null) return '';
  const buf = toRawBuffer(data);
  if (buf) {
    const decoded = decompressBody(buf, contentEncoding);
    return decoded.toString('utf8');
  }
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

function extractContentEncoding(raw: CycleTLSResponse['headers']): string | undefined {
  if (!raw) return undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (key.toLowerCase() !== 'content-encoding') continue;
    if (Array.isArray(value)) return value[0]?.toString();
    if (value != null) return String(value);
  }
  return undefined;
}

function isCycleTlsSyscallResponse(raw: CycleTLSResponse): boolean {
  if (raw.status !== 495) return false;
  const text = typeof raw.data === 'string' ? raw.data : '';
  return text.includes('Request returned a Syscall Error');
}

async function fetchWithUndiciFallback(
  url: string,
  options: ImpersonatedFetchOptions,
  method: ImpersonatedFetchOptions['method'],
): Promise<ImpersonatedResponse> {
  const response = await undiciFetch(url, {
    method: method ?? 'GET',
    headers: options.headers,
    body: options.body,
    dispatcher: options.proxyUrl ? new ProxyAgent(options.proxyUrl) : undefined,
  });
  const bodyText = await response.text();
  const headers = new Headers(response.headers);
  const effectiveStatus = promoteSoftRateLimit(response.status, headers);
  return {
    status: effectiveStatus,
    ok: effectiveStatus >= 200 && effectiveStatus < 300,
    headers,
    finalUrl: response.url || url,
    text: async () => bodyText,
    json: async <T = unknown>() => {
      try {
        return JSON.parse(bodyText) as T;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Promote a 2xx response to 429 when X signals the account is out of quota via
 * `x-rate-limit-remaining: 0`. Ported from Scweet's
 * `effective_status_with_rate_limit_headers` (cooldown.py).
 *
 * X sometimes returns a successful (often empty) page along with
 * `x-rate-limit-remaining: 0` and an `x-rate-limit-reset` epoch. Treating that
 * as success would spin on the same account until real 429s arrive, by which
 * point the cooldown is longer than if we had backed off immediately.
 */
export function promoteSoftRateLimit(status: number, headers: Headers): number {
  if (status < 200 || status >= 300) return status;
  const remainingHeader = headers.get('x-rate-limit-remaining');
  if (remainingHeader === null) return status;
  const remaining = parseInt(remainingHeader, 10);
  if (Number.isFinite(remaining) && remaining <= 0) {
    return 429;
  }
  return status;
}

/**
 * Performs a single HTTP request with the Chrome TLS + HTTP/2 fingerprint.
 *
 * Throws `Error` for transport-level failures (DNS, connect refused,
 * timeout). Non-2xx responses do NOT throw; the caller inspects `status`.
 */
export async function fetchImpersonated(
  url: string,
  options: ImpersonatedFetchOptions = {},
): Promise<ImpersonatedResponse> {
  const client = await getClient();
  const method = (options.method ?? 'GET').toLowerCase() as
    | 'get'
    | 'post'
    | 'put'
    | 'delete'
    | 'head'
    | 'patch';
  const timeoutSec = Math.max(1, Math.ceil((options.timeoutMs ?? 30_000) / 1000));

  const requestOptions: Parameters<typeof client>[1] = {
    headers: options.headers ?? {},
    timeout: timeoutSec,
    userAgent: options.headers?.['user-agent'] ?? CHROME_120_USER_AGENT,
    headerOrder: CHROME_120_HEADER_ORDER,
    ...(options.disableJa3 ? {} : { ja3: CHROME_120_JA3, http2Fingerprint: CHROME_120_HTTP2 }),
    ...(options.proxyUrl ? { proxy: options.proxyUrl } : {}),
    ...(options.body !== undefined ? { body: options.body } : {}),
  };

  const raw = await client(url, requestOptions, method);
  if (options.proxyUrl && isCycleTlsSyscallResponse(raw)) {
    // The impersonating client failed at the socket/TLS layer, so this request
    // goes out with undici's plain Node fingerprint. That is fine for lax
    // endpoints but Cloudflare blocks it on x.com's protected routes, so make
    // the degradation loud rather than letting it look like a normal response.
    getXClientLogger().warn(
      { url, proxyHost: proxyHostOnly(options.proxyUrl), detail: String(raw.data).slice(0, 160) },
      'impersonated request failed; falling back to undici (non-browser TLS fingerprint)',
    );
    return await fetchWithUndiciFallback(url, options, options.method);
  }
  const contentEncoding = extractContentEncoding(raw.headers);
  const headers = buildHeaders(raw.headers);
  // After decompression the Content-Encoding header is no longer correct.
  if (contentEncoding) headers.delete('content-encoding');
  const bodyText = bodyToText(raw.data, contentEncoding);
  const effectiveStatus = promoteSoftRateLimit(raw.status, headers);

  return {
    status: effectiveStatus,
    ok: effectiveStatus >= 200 && effectiveStatus < 300,
    headers,
    finalUrl: raw.finalUrl,
    text: async () => bodyText,
    json: async <T = unknown>() => {
      try {
        return JSON.parse(bodyText) as T;
      } catch {
        return null;
      }
    },
  };
}

/** Cleanly shuts down the cycletls sidecar. Call on process exit. */
export async function disposeHttpClient(): Promise<void> {
  if (!clientInstance) return;
  try {
    await clientInstance.exit();
  } catch {
    // sidecar may already be gone
  }
  clientInstance = null;
  clientPromise = null;
}
