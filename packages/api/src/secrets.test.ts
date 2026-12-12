import { describe, expect, it, vi } from 'vitest';
import { hydrateSecrets, parseSecretSpecs, type SecretFetcher } from './secrets.js';

describe('parseSecretSpecs', () => {
  it('parses ENV=secret pairs and rejects malformed entries', () => {
    expect(parseSecretSpecs('A=sa, B=sb ,')).toEqual([
      { envName: 'A', secretName: 'sa' },
      { envName: 'B', secretName: 'sb' },
    ]);
    expect(parseSecretSpecs(undefined)).toEqual([]);
    expect(() => parseSecretSpecs('nope')).toThrow(/ENV=secret/);
  });
});

describe('hydrateSecrets', () => {
  const fetcher: SecretFetcher = {
    accessToken: vi.fn(async () => 'tok'),
    projectId: vi.fn(async () => 'meta-project'),
    access: vi.fn(async (project, name) => (name === 'xeno-webshare-key' ? null : `${project}:${name}:value`)),
  };

  it('fills only unset variables, prefers the configured project id, and reports versionless secrets', async () => {
    const env: NodeJS.ProcessEnv = {
      GSM_SECRETS: 'COOKIE_ENCRYPTION_KEY=xeno-cookie-key,ADMIN_API_KEY=xeno-admin-key,WEBSHARE_API_KEY=xeno-webshare-key',
      ADMIN_API_KEY: 'already-set',
      FIREBASE_PROJECT_ID: 'xeno-api-prod',
    };
    const result = await hydrateSecrets(env, fetcher);
    expect(result).toEqual({ filled: ['COOKIE_ENCRYPTION_KEY'], missing: ['WEBSHARE_API_KEY'] });
    expect(env.COOKIE_ENCRYPTION_KEY).toBe('xeno-api-prod:xeno-cookie-key:value');
    expect(env.ADMIN_API_KEY).toBe('already-set');
    expect(env.WEBSHARE_API_KEY).toBeUndefined();
    expect(fetcher.projectId).not.toHaveBeenCalled();
  });

  it('does nothing without GSM_SECRETS', async () => {
    const env: NodeJS.ProcessEnv = {};
    expect(await hydrateSecrets(env, fetcher)).toEqual({ filled: [], missing: [] });
  });
});
