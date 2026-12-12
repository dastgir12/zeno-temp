import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decompressBody, promoteSoftRateLimit } from './http-client.js';

describe('promoteSoftRateLimit', () => {
  it('promotes a 2xx with x-rate-limit-remaining: 0 to 429', () => {
    expect(promoteSoftRateLimit(200, new Headers({ 'x-rate-limit-remaining': '0' }))).toBe(429);
  });

  it('leaves other responses alone', () => {
    expect(promoteSoftRateLimit(200, new Headers({ 'x-rate-limit-remaining': '12' }))).toBe(200);
    expect(promoteSoftRateLimit(200, new Headers())).toBe(200);
    expect(promoteSoftRateLimit(503, new Headers({ 'x-rate-limit-remaining': '0' }))).toBe(503);
  });
});

describe('decompressBody', () => {
  const plain = Buffer.from('{"ok":true}');

  it('handles gzip, deflate, raw deflate and brotli', () => {
    expect(decompressBody(zlib.gzipSync(plain), 'gzip').toString()).toBe(plain.toString());
    expect(decompressBody(zlib.deflateSync(plain), 'deflate').toString()).toBe(plain.toString());
    expect(decompressBody(zlib.deflateRawSync(plain), 'deflate').toString()).toBe(plain.toString());
    expect(decompressBody(zlib.brotliCompressSync(plain), 'br').toString()).toBe(plain.toString());
  });

  it('returns the raw bytes when there is no encoding or decompression fails', () => {
    expect(decompressBody(plain, undefined)).toBe(plain);
    expect(decompressBody(plain, 'gzip')).toBe(plain);
  });
});
