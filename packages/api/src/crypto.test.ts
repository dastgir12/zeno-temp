import { describe, expect, it } from 'vitest';
import { Cipher } from './crypto.js';

describe('Cipher', () => {
  it('round-trips text and JSON with a fresh IV each time', () => {
    const c = new Cipher(Cipher.generateKey());
    const a = c.encrypt('hello');
    const b = c.encrypt('hello');
    expect(a).not.toBe(b);
    expect(c.decrypt(a)).toBe('hello');
    expect(c.decryptJson(c.encryptJson({ ct0: 'x', n: 1 }))).toEqual({ ct0: 'x', n: 1 });
  });

  it('accepts hex, base64 and base64url keys', () => {
    const raw = Buffer.alloc(32, 7);
    for (const k of [raw.toString('hex'), raw.toString('base64'), raw.toString('base64url')]) {
      expect(Cipher.parseKey(k)).toEqual(raw);
    }
    expect(() => Cipher.parseKey('short')).toThrow(/32 bytes/);
  });

  it('rejects tampered ciphertext and foreign keys', () => {
    const c = new Cipher(Cipher.generateKey());
    const payload = c.encrypt('secret');
    const tampered = payload.slice(0, -2) + (payload.endsWith('AA') ? 'BB' : 'AA');
    expect(() => c.decrypt(tampered)).toThrow();
    expect(() => new Cipher(Cipher.generateKey()).decrypt(payload)).toThrow();
    expect(() => c.decrypt('v0.a.b.c')).toThrow(/format/);
  });
});
