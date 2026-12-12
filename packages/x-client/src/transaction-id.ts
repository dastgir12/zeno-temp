/**
 * `x-client-transaction-id` header generation.
 *
 * The header is `sha256(method!path!time!keyword!animation_key)`, derived from
 * x.com's homepage and its ondemand bundle. Bootstrapping fetches both, which
 * MUST go through the same residential proxy that will issue the API request:
 * X correlates "homepage fetched from IP A, GraphQL hit from IP B with a TX
 * derived from A's bundle". The cache is therefore keyed by proxy URL.
 */
import { ClientTransaction, handleXMigration } from 'x-client-transaction-id';
import { XClientError } from './errors.js';
import { fetchImpersonated } from './http-client.js';
import { getXClientLogger } from './logger.js';

type TxCacheEntry = {
  promise: Promise<ClientTransaction>;
  createdAt: number;
};

const NO_PROXY_KEY = '__no_proxy__';
const clientTransactionCache = new Map<string, TxCacheEntry>();
let clientTransactionProxyUrls: string[] = [];
const CLIENT_TRANSACTION_MAX_AGE_MS = 30 * 60 * 1000;

function txCacheKey(proxyUrl?: string): string {
  return proxyUrl ?? NO_PROXY_KEY;
}

export function maskProxyUrl(proxyUrl: string): string {
  if (proxyUrl === NO_PROXY_KEY) return '<direct>';
  try {
    return new URL(proxyUrl).hostname;
  } catch {
    return '<unparseable>';
  }
}

/**
 * Set the fallback proxy URL(s) used when a caller has no per-account proxy.
 * Per-account callers pass their proxy directly to the client; this pool is
 * only consulted when no proxy is associated with the request. Multiple URLs
 * are tried in order until one succeeds.
 */
export function setClientTransactionProxy(proxyUrl: string | string[] | undefined): void {
  if (!proxyUrl) {
    clientTransactionProxyUrls = [];
  } else if (Array.isArray(proxyUrl)) {
    clientTransactionProxyUrls = proxyUrl.filter(Boolean);
  } else {
    clientTransactionProxyUrls = [proxyUrl];
  }
}

/** The current fallback pool, for diagnostics and tests. */
export function getClientTransactionProxies(): string[] {
  return [...clientTransactionProxyUrls];
}

/**
 * Invalidate the cached TX for a specific proxy. Pass undefined to clear
 * every entry (tests and shutdown).
 */
export function invalidateClientTransaction(proxyUrl?: string): void {
  const log = getXClientLogger();
  if (proxyUrl === undefined) {
    if (clientTransactionCache.size === 0) return;
    clientTransactionCache.clear();
    log.info({}, 'x-client-transaction-id cache invalidated (all entries)');
    return;
  }
  const key = txCacheKey(proxyUrl);
  if (clientTransactionCache.delete(key)) {
    log.info({ proxyHost: maskProxyUrl(key) }, 'x-client-transaction-id cache invalidated for proxy');
  }
}

async function initTransactionViaProxy(proxyUrl: string | undefined, cookie?: string): Promise<ClientTransaction> {
  // x-client-transaction-id internally calls fetch() to pull x.com's homepage
  // and the ondemand.js bundle. Route it through the impersonating client:
  // Cloudflare blocks the undici/Node fingerprint, which would silently fail
  // every bootstrap and cascade into the endpoints that require the header.
  type FetchInput = Parameters<typeof globalThis.fetch>[0];
  type FetchInit = Parameters<typeof globalThis.fetch>[1];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: FetchInput, init?: FetchInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD' | 'PATCH';
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => (headers[k] = v));
    }
    if (cookie && url.startsWith('https://x.com/')) {
      headers.cookie = cookie;
    }
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const res = await fetchImpersonated(url, { method, headers, body, proxyUrl });
    const text = await res.text();
    // Minimal Response-compatible object: only .text(), .ok, .status,
    // .headers.get() and .url are read by x-client-transaction-id.
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      json: async () => {
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      },
      url: res.finalUrl,
    } as unknown as Response;
  };
  try {
    const document = await handleXMigration();
    return await ClientTransaction.create(document);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function getClientTransaction(proxyUrl?: string, cookie?: string): Promise<ClientTransaction> {
  const log = getXClientLogger();
  const key = txCacheKey(proxyUrl);
  const existing = clientTransactionCache.get(key);
  if (existing && Date.now() - existing.createdAt > CLIENT_TRANSACTION_MAX_AGE_MS) {
    log.info({ proxyHost: maskProxyUrl(key) }, 'x-client-transaction-id cache expired; re-initializing');
    clientTransactionCache.delete(key);
  } else if (existing) {
    return existing.promise;
  }

  const entry: TxCacheEntry = {
    createdAt: Date.now(),
    promise: (async () => {
      // Per-account proxy: MUST use the same IP that will issue the API
      // request. No fallback to other proxies.
      if (proxyUrl) {
        const tx = await initTransactionViaProxy(proxyUrl, cookie);
        log.info({ proxyHost: maskProxyUrl(proxyUrl) }, 'x-client-transaction-id initialized via per-account proxy');
        return tx;
      }

      // No per-account proxy: walk the fallback pool.
      if (clientTransactionProxyUrls.length > 0) {
        let lastErr: Error | null = null;
        for (let i = 0; i < clientTransactionProxyUrls.length; i++) {
          const candidate = clientTransactionProxyUrls[i];
          if (!candidate) continue;
          try {
            const tx = await initTransactionViaProxy(candidate, cookie);
            log.info(
              { proxyIndex: i, proxyHost: maskProxyUrl(candidate), totalProxies: clientTransactionProxyUrls.length },
              'x-client-transaction-id initialized via fallback pool',
            );
            if (i > 0) {
              clientTransactionProxyUrls = [
                candidate,
                ...clientTransactionProxyUrls.slice(0, i),
                ...clientTransactionProxyUrls.slice(i + 1),
              ];
            }
            return tx;
          } catch (err) {
            lastErr = err as Error;
            log.warn(
              {
                proxyIndex: i,
                proxyHost: maskProxyUrl(candidate),
                err: (err as Error)?.message,
                totalProxies: clientTransactionProxyUrls.length,
              },
              'x-client-transaction-id pool proxy failed, trying next',
            );
          }
        }
        throw lastErr ?? new Error('All proxies failed for x-client-transaction-id');
      }

      // Direct (local dev only); still uses the impersonating client.
      return await initTransactionViaProxy(undefined, cookie);
    })(),
  };

  clientTransactionCache.set(key, entry);
  // On init failure drop this entry so the next caller retries instead of
  // reusing a rejected promise.
  entry.promise.catch(() => {
    if (clientTransactionCache.get(key) === entry) {
      clientTransactionCache.delete(key);
    }
  });

  return entry.promise;
}

const OBSOLETE_RUNTIME_MESSAGE = 'Unable to resolve the X ondemand chunk URL from the homepage runtime.';

/**
 * Adds `x-client-transaction-id` to a header bag, mirroring twikit's
 * per-request TID generation. Both method and path are part of the hash, so
 * a TID computed for GET is not valid for POST.
 *
 * When x.com's logged-out homepage no longer exposes the ondemand runtime
 * metadata the library needs, the request continues without the header
 * rather than failing; X currently accepts that for the endpoints we use.
 */
export async function addClientTransactionId(
  headers: Record<string, string>,
  method: string,
  requestUrl: string,
  proxyUrl?: string,
): Promise<void> {
  const log = getXClientLogger();
  const MAX_TX_RETRIES = 2;
  let lastTxErr: unknown = null;
  let attempts = 0;

  for (let attempt = 0; attempt <= MAX_TX_RETRIES; attempt++) {
    attempts = attempt + 1;
    try {
      const transaction = await getClientTransaction(proxyUrl, headers.cookie);
      const path = new URL(requestUrl).pathname;
      headers['x-client-transaction-id'] = await transaction.generateTransactionId(method, path);
      lastTxErr = null;
      break;
    } catch (txErr) {
      lastTxErr = txErr;
      log.warn(
        { err: (txErr as Error)?.message ?? txErr, attempt, proxyHost: maskProxyUrl(txCacheKey(proxyUrl)) },
        `x-client-transaction-id generation failed (attempt ${attempt + 1}/${MAX_TX_RETRIES + 1})`,
      );
      invalidateClientTransaction(proxyUrl);
      if ((txErr as Error)?.message?.includes(OBSOLETE_RUNTIME_MESSAGE)) {
        log.warn(
          {},
          'Continuing X request without x-client-transaction-id because the homepage runtime no longer exposes ondemand metadata',
        );
        return;
      }
      if (attempt < MAX_TX_RETRIES) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }

  if (lastTxErr && !headers['x-client-transaction-id']) {
    throw new XClientError(
      `x-client-transaction-id generation failed after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}. ` +
        'The x.com homepage could not be fetched (proxy may be down or IP blocked). ' +
        `Error: ${(lastTxErr as Error)?.message ?? lastTxErr}`,
      'PROXY_ERROR',
    );
  }
}
