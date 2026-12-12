import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientTransactionProxies } from '@xeno/x-client';
import { createTestEnv, EMULATOR_HOST, type TestEnv } from '../test-support.js';
import { ProxyPool } from './pool.js';

const quiet = { info: vi.fn(), warn: vi.fn() };

describe.skipIf(!EMULATOR_HOST)('ProxyPool (emulator)', () => {
  let env: TestEnv;

  beforeAll(() => {
    env = createTestEnv();
  });
  beforeEach(async () => {
    await env.clear();
    quiet.info.mockClear();
    quiet.warn.mockClear();
  });
  afterEach(() => env.store.proxies.setGateway(null));

  it('list mode loads, health-checks and publishes the pool', async () => {
    const config = { ...env.config, PROXY_MODE: 'list' as const };
    const pool = new ProxyPool(env.store, config, quiet, {
      list: async () => [
        { provider: 'static', address: '10.0.0.1', port: 8000 },
        { provider: 'static', address: '10.0.0.2', port: 8000 },
      ],
      check: async (url) => !url.includes('10.0.0.2'),
    });
    await pool.refresh();
    expect(pool.getStats()).toMatchObject({ mode: 'list', gatewayHealthy: null, total: 2, healthy: 1 });
    expect(await env.store.proxies.usableUrls()).toEqual(['http://10.0.0.1:8000']);
    expect(getClientTransactionProxies()).toEqual(['http://10.0.0.1:8000']);
    expect(env.store.proxies.getGateway()).toBeNull();
  });

  it('residential mode installs the gateway and a rotating bootstrap endpoint', async () => {
    const config = { ...env.config, PROXY_MODE: 'residential' as const };
    const checked: string[] = [];
    const pool = new ProxyPool(env.store, config, quiet, {
      gateway: async () => ({ provider: 'webshare', host: 'p.example', port: 80, username: 'gwuser', password: 'gwpass' }),
      check: async (url) => {
        checked.push(url);
        return true;
      },
    });
    await pool.refresh();
    expect(checked).toEqual(['http://gwuser-rotate:gwpass@p.example:80']);
    expect(pool.getStats()).toMatchObject({ mode: 'residential', gatewayHealthy: true, total: 1, healthy: 1 });
    expect(getClientTransactionProxies()).toEqual(['http://gwuser-rotate:gwpass@p.example:80']);
    const assigned = await env.store.proxies.assign('t', 'acct', { country: 'AU' });
    expect(assigned.url).toMatch(/^http:\/\/gwuser-au-\d+:gwpass@p\.example:80$/);
  });

  it('residential mode keeps running when the credentials cannot be fetched', async () => {
    const config = { ...env.config, PROXY_MODE: 'residential' as const };
    const pool = new ProxyPool(env.store, config, quiet, {
      gateway: async () => {
        throw new Error('HTTP 401');
      },
      check: async () => true,
    });
    await pool.refresh();
    expect(quiet.warn).toHaveBeenCalledWith({ err: 'HTTP 401' }, expect.stringContaining('gateway unavailable'));
    expect(pool.getStats()).toMatchObject({ mode: 'residential', gatewayHealthy: false });
    expect(env.store.proxies.getGateway()).toBeNull();
  });
});
