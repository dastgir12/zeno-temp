import { describe, expect, it, vi } from 'vitest';
import { fetchWebshareGateway, listWebshareProxies, parseStaticProxyList } from './webshare.js';

describe('fetchWebshareGateway', () => {
  it('reads the residential credentials from the proxy config', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://proxy.webshare.io/api/v2/proxy/config/');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Token KEY');
      return new Response(JSON.stringify({ id: 1, state: 'completed', username: 'gwuser', password: 'gwpass', countries: {} }), { status: 200 });
    });
    const gw = await fetchWebshareGateway('KEY', { host: 'p.webshare.io', port: 80 }, fetchImpl as unknown as typeof fetch);
    expect(gw).toEqual({ provider: 'webshare', host: 'p.webshare.io', port: 80, username: 'gwuser', password: 'gwpass' });
  });

  it('fails loudly on a bad key or an incomplete config', async () => {
    const denied = vi.fn(async () => new Response('{}', { status: 401 }));
    await expect(fetchWebshareGateway('BAD', { host: 'h', port: 1 }, denied as unknown as typeof fetch)).rejects.toThrow(/HTTP 401/);
    const empty = vi.fn(async () => new Response(JSON.stringify({ username: '' }), { status: 200 }));
    await expect(fetchWebshareGateway('KEY', { host: 'h', port: 1 }, empty as unknown as typeof fetch)).rejects.toThrow(/username\/password/);
  });
});

describe('parseStaticProxyList', () => {
  it('parses comma-separated proxy urls with and without credentials', () => {
    expect(parseStaticProxyList('http://u%40x:p%3A1@10.0.0.1:8000, http://10.0.0.2:9000')).toEqual([
      { provider: 'static', address: '10.0.0.1', port: 8000, username: 'u@x', password: 'p:1' },
      { provider: 'static', address: '10.0.0.2', port: 9000 },
    ]);
  });

  it('rejects an unparseable entry', () => {
    expect(() => parseStaticProxyList('http://nohost')).toThrow(/invalid proxy url/);
  });
});

describe('listWebshareProxies', () => {
  it('follows pagination and skips invalid proxies', async () => {
    const pages: Record<string, unknown> = {
      'https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=1&page_size=100': {
        results: [
          { proxy_address: '1.1.1.1', port: 80, username: 'a', password: 'b', country_code: 'US', valid: true },
          { proxy_address: '2.2.2.2', port: 80, username: 'a', password: 'b', valid: false },
        ],
        next: 'https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=2&page_size=100',
      },
      'https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=2&page_size=100': {
        results: [{ proxy_address: '3.3.3.3', port: 81, username: 'c', password: 'd' }],
        next: null,
      },
    };
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).Authorization).toBe('Token KEY');
      const body = pages[String(url)];
      return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
    });

    const specs = await listWebshareProxies('KEY', fetchImpl as unknown as typeof fetch);
    expect(specs).toEqual([
      { provider: 'webshare', address: '1.1.1.1', port: 80, username: 'a', password: 'b', country: 'US' },
      { provider: 'webshare', address: '3.3.3.3', port: 81, username: 'c', password: 'd' },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
