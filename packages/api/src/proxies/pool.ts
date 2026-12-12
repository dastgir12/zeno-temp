import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { setClientTransactionProxy } from '@xeno/x-client';
import type { Config } from '../config.js';
import type { Store } from '../store/index.js';
import { gatewaySessionUrl, type ProxyGateway, type ProxySpec } from '../store/proxies.js';
import { fetchWebshareGateway, listWebshareProxies, parseStaticProxyList } from './webshare.js';

export interface PoolLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface ProxyStats {
  mode: 'list' | 'residential' | 'direct';
  /** Residential: whether the gateway answered the last check. List: null. */
  gatewayHealthy: boolean | null;
  total: number;
  healthy: number;
  lastRefreshAt: number | null;
}

const HEALTH_TIMEOUT_MS = 10_000;
const HEALTH_CONCURRENCY = 8;

/** Generic egress check through the proxy. X reachability is proven by real jobs. */
export async function checkProxy(url: string, timeoutMs = HEALTH_TIMEOUT_MS): Promise<boolean> {
  const dispatcher = new ProxyAgent({ uri: url, connectTimeout: timeoutMs });
  try {
    const res = await undiciFetch('https://api.ipify.org?format=json', {
      dispatcher,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'xeno-proxy-check/1.0' },
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    await dispatcher.close().catch(() => undefined);
  }
}

/**
 * Keeps the store's proxy layer in step with the configured provider.
 *
 * List mode loads the provider's proxy list, health-checks every entry and
 * hands the usable URLs to the x-client's transaction-id bootstrap.
 * Residential mode resolves the gateway credentials, proves one rotating
 * request through the gateway, and installs it on the store so accounts get
 * sticky per-country sessions. Runs at boot and on an interval.
 */
export class ProxyPool {
  private timer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;
  private stats: ProxyStats;

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly log: PoolLogger,
    private readonly deps: {
      list?: () => Promise<ProxySpec[]>;
      gateway?: () => Promise<ProxyGateway>;
      check?: (url: string) => Promise<boolean>;
    } = {},
  ) {
    this.stats = { mode: config.PROXY_MODE, gatewayHealthy: null, total: 0, healthy: 0, lastRefreshAt: null };
  }

  getStats(): ProxyStats {
    return { ...this.stats };
  }

  private async listSpecs(): Promise<ProxySpec[]> {
    if (this.deps.list) return this.deps.list();
    const specs: ProxySpec[] = [];
    if (this.config.WEBSHARE_API_KEY) {
      specs.push(...(await listWebshareProxies(this.config.WEBSHARE_API_KEY)));
    }
    if (this.config.PROXY_LIST) {
      specs.push(...parseStaticProxyList(this.config.PROXY_LIST));
    }
    return specs;
  }

  private async resolveGateway(): Promise<ProxyGateway> {
    if (this.deps.gateway) return this.deps.gateway();
    const endpoint = { host: this.config.PROXY_GATEWAY_HOST, port: this.config.PROXY_GATEWAY_PORT };
    if (this.config.PROXY_GATEWAY_USERNAME && this.config.PROXY_GATEWAY_PASSWORD) {
      return {
        provider: 'webshare',
        ...endpoint,
        username: this.config.PROXY_GATEWAY_USERNAME,
        password: this.config.PROXY_GATEWAY_PASSWORD,
      };
    }
    if (!this.config.WEBSHARE_API_KEY) {
      throw new Error('PROXY_MODE=residential needs WEBSHARE_API_KEY or PROXY_GATEWAY_USERNAME/PASSWORD');
    }
    return fetchWebshareGateway(this.config.WEBSHARE_API_KEY, endpoint);
  }

  async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (this.config.PROXY_MODE === 'direct') {
      setClientTransactionProxy([]);
      this.stats = { mode: 'direct', gatewayHealthy: null, total: 0, healthy: 0, lastRefreshAt: Date.now() };
      this.log.info({ mode: 'direct' }, 'direct proxy mode enabled (no proxy)');
      return;
    }
    this.refreshing = (this.config.PROXY_MODE === 'residential' ? this.refreshGateway() : this.refreshList()).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshGateway(): Promise<void> {
    const check = this.deps.check ?? checkProxy;
    let gateway: ProxyGateway;
    try {
      gateway = await this.resolveGateway();
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, 'residential gateway unavailable; keeping the previous one');
      this.stats = { ...this.stats, gatewayHealthy: this.store.proxies.getGateway() ? this.stats.gatewayHealthy : false };
      return;
    }
    const healthy = await check(gatewaySessionUrl(gateway, null, 'rotate'));
    // Install the gateway even when the probe failed: a transient probe
    // failure must not strand every account, and real jobs report
    // X_PROXY_ERROR on their own.
    this.store.proxies.setGateway(gateway);
    setClientTransactionProxy(await this.store.proxies.usableUrls());
    this.stats = { mode: 'residential', gatewayHealthy: healthy, total: 1, healthy: healthy ? 1 : 0, lastRefreshAt: Date.now() };
    this.log.info({ host: gateway.host, port: gateway.port, healthy }, 'residential gateway ready');
  }

  private async refreshList(): Promise<void> {
    let specs: ProxySpec[];
    try {
      specs = await this.listSpecs();
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, 'proxy list failed; keeping stored pool');
      specs = [];
    }
    if (specs.length > 0) {
      await this.store.proxies.upsertPool(specs);
    }

    const all = await this.store.proxies.list();
    const check = this.deps.check ?? checkProxy;
    let healthy = 0;
    for (let i = 0; i < all.length; i += HEALTH_CONCURRENCY) {
      const batch = all.slice(i, i + HEALTH_CONCURRENCY);
      const results = await Promise.all(batch.map((p) => check(this.store.proxies.proxyUrl(p))));
      for (let j = 0; j < batch.length; j++) {
        const p = batch[j];
        const ok = results[j] ?? false;
        if (!p) continue;
        if (ok) healthy += 1;
        if (ok !== p.healthy) {
          await this.store.proxies.markHealth(p.id, ok);
        }
      }
    }

    const urls = await this.store.proxies.usableUrls();
    setClientTransactionProxy(urls);
    this.stats = { mode: 'list', gatewayHealthy: null, total: all.length, healthy, lastRefreshAt: Date.now() };
    this.log.info({ total: all.length, healthy, listed: specs.length }, 'proxy pool refreshed');
  }

  start(): void {
    void this.refresh().catch((err) => this.log.warn({ err: (err as Error).message }, 'proxy refresh failed'));
    this.timer = setInterval(
      () => void this.refresh().catch((err) => this.log.warn({ err: (err as Error).message }, 'proxy refresh failed')),
      this.config.PROXY_REFRESH_MINUTES * 60_000,
    );
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
