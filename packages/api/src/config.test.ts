import { describe, expect, it } from 'vitest';
import { DEV_EXAMPLE_JWT_SECRET, loadConfig } from './config.js';

const PROD_VALID_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  FIREBASE_PROJECT_ID: 'xeno-test',
  COOKIE_ENCRYPTION_KEY: 'a'.repeat(64),
  JWT_SECRET: 'b'.repeat(64),
};

describe('loadConfig', () => {
  it('applies defaults when NODE_ENV is explicitly development', () => {
    const config = loadConfig({ NODE_ENV: 'development' });
    expect(config.PORT).toBe(3002);
    expect(config.NODE_ENV).toBe('development');
    expect(config.X_REQUESTS_PER_MINUTE).toBe(30);
    expect(config.DM_DEFAULT_WINDOW_START).toBe('08:00');
    expect(config.jwtSecretIsEphemeral).toBe(true);
    expect(config.accessTokenTtlSeconds).toBe(900);
    expect(config.REFRESH_TOKEN_TTL_DAYS).toBe(30);
    expect(config.corsOrigins).toEqual(['http://localhost:3000', 'http://127.0.0.1:3000']);
  });

  it('requires JWT_SECRET when NODE_ENV is unset to avoid accidental production dev-fallback', () => {
    expect(() => loadConfig({})).toThrow(/JWT_SECRET/);
  });

  it('rejects malformed values with the offending key named', () => {
    expect(() => loadConfig({ NODE_ENV: 'development', PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ NODE_ENV: 'development', DM_DEFAULT_WINDOW_END: '9pm' })).toThrow(
      /DM_DEFAULT_WINDOW_END/,
    );
  });

  it('requires Firebase project, cookie key, and JWT secret in production and collects all issues', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(
      /FIREBASE_PROJECT_ID.*COOKIE_ENCRYPTION_KEY.*JWT_SECRET/,
    );
    const prod = loadConfig(PROD_VALID_ENV);
    expect(prod.corsOrigins).toEqual([]);
    expect(prod.corsUnsetInProd).toBe(true);
  });

  it('rejects short, placeholder, or reused JWT_SECRET values', () => {
    expect(() => loadConfig({ ...PROD_VALID_ENV, JWT_SECRET: 'short' })).toThrow(/32 bytes/);
    expect(() =>
      loadConfig({ ...PROD_VALID_ENV, JWT_SECRET: DEV_EXAMPLE_JWT_SECRET }),
    ).toThrow(/placeholder/);
    expect(() =>
      loadConfig({ ...PROD_VALID_ENV, JWT_SECRET: PROD_VALID_ENV.COOKIE_ENCRYPTION_KEY }),
    ).toThrow(/must not match COOKIE_ENCRYPTION_KEY/);
  });

  it('normalizes CORS_ORIGINS including chrome-extension and rejects wildcards', () => {
    const config = loadConfig({
      ...PROD_VALID_ENV,
      CORS_ORIGINS: ' https://app.xeno.io/ , chrome-extension://abcdefghijklmnopabcdefghijklmnop/ ',
    });
    expect(config.corsOrigins).toEqual([
      'https://app.xeno.io',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    ]);
    expect(config.corsUnsetInProd).toBe(false);

    expect(() => loadConfig({ ...PROD_VALID_ENV, CORS_ORIGINS: '*' })).toThrow(/wildcards/);
    expect(() => loadConfig({ ...PROD_VALID_ENV, CORS_ORIGINS: 'https://app.xeno.io/path' })).toThrow(
      /without path/,
    );
  });

  it('tracks GOOGLE_CUSTOMER_CLIENT_ID fallback', () => {
    const fallback = loadConfig({ ...PROD_VALID_ENV, GOOGLE_OAUTH_CLIENT_ID: 'console-client' });
    expect(fallback.customerGoogleClientId).toBe('console-client');
    expect(fallback.googleClientIdIsFallback).toBe(true);

    const dedicated = loadConfig({
      ...PROD_VALID_ENV,
      GOOGLE_OAUTH_CLIENT_ID: 'console-client',
      GOOGLE_CUSTOMER_CLIENT_ID: 'customer-client',
    });
    expect(dedicated.customerGoogleClientId).toBe('customer-client');
    expect(dedicated.googleClientIdIsFallback).toBe(false);
  });
});
