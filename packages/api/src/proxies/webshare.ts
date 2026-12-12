import type { ProxyGateway, ProxySpec } from '../store/proxies.js';

interface WebshareProxy {
  proxy_address: string;
  port: number;
  username: string;
  password: string;
  country_code?: string;
  valid?: boolean;
}

interface WebsharePage {
  results: WebshareProxy[];
  next: string | null;
}

/**
 * Lists the account's proxies from Webshare's v2 API, following pagination.
 * `mode=direct` returns the per-proxy host and port rather than the rotating
 * backbone endpoint, which is what sticky per-account assignment needs.
 */
export async function listWebshareProxies(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProxySpec[]> {
  const specs: ProxySpec[] = [];
  let url: string | null = 'https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=1&page_size=100';
  while (url) {
    const res = await fetchImpl(url, { headers: { Authorization: `Token ${apiKey}` } });
    if (!res.ok) {
      throw new Error(`Webshare list failed: HTTP ${res.status}`);
    }
    const page = (await res.json()) as WebsharePage;
    for (const p of page.results) {
      if (p.valid === false) continue;
      specs.push({
        provider: 'webshare',
        address: p.proxy_address,
        port: p.port,
        username: p.username,
        password: p.password,
        ...(p.country_code ? { country: p.country_code } : {}),
      });
    }
    url = page.next;
  }
  return specs;
}

/**
 * The account's gateway credentials for the residential plan. Webshare's
 * proxy config carries the username and password every residential request
 * authenticates with; country and session are appended to the username by
 * the caller (see `gatewaySessionUrl`).
 */
export async function fetchWebshareGateway(
  apiKey: string,
  endpoint: { host: string; port: number },
  fetchImpl: typeof fetch = fetch,
): Promise<ProxyGateway> {
  const res = await fetchImpl('https://proxy.webshare.io/api/v2/proxy/config/', {
    headers: { Authorization: `Token ${apiKey}` },
  });
  if (!res.ok) {
    throw new Error(`Webshare proxy config failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { username?: unknown; password?: unknown };
  if (typeof body.username !== 'string' || typeof body.password !== 'string' || !body.username || !body.password) {
    throw new Error('Webshare proxy config has no username/password');
  }
  return { provider: 'webshare', host: endpoint.host, port: endpoint.port, username: body.username, password: body.password };
}

/** Parses `PROXY_LIST`: comma-separated `http://user:pass@host:port` URLs. */
export function parseStaticProxyList(value: string): ProxySpec[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((raw) => {
      const u = new URL(raw);
      const port = Number.parseInt(u.port, 10);
      if (!u.hostname || !Number.isFinite(port)) throw new Error(`invalid proxy url: ${raw}`);
      return {
        provider: 'static' as const,
        address: u.hostname,
        port,
        ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
        ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
      };
    });
}
