/**
 * Fills process.env from Google Secret Manager before configuration is
 * parsed, using the VM's metadata-server identity. No SDK: two HTTPS calls.
 *
 * `GSM_SECRETS` lists `ENV_NAME=secret-name` pairs, comma separated, for
 * example `COOKIE_ENCRYPTION_KEY=xeno-cookie-key,ADMIN_API_KEY=xeno-admin-key`.
 * An env var that is already set is left alone, so local overrides win.
 */
const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const METADATA_PROJECT_URL = 'http://metadata.google.internal/computeMetadata/v1/project/project-id';

export interface SecretSpec {
  envName: string;
  secretName: string;
}

export function parseSecretSpecs(value: string | undefined): SecretSpec[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1) throw new Error(`GSM_SECRETS entry must be ENV=secret: ${pair}`);
      return { envName: pair.slice(0, eq).trim(), secretName: pair.slice(eq + 1).trim() };
    });
}

export interface SecretFetcher {
  accessToken(): Promise<string>;
  projectId(): Promise<string>;
  /** The secret's latest value, or null when it has no usable version. */
  access(projectId: string, secretName: string, token: string): Promise<string | null>;
}

async function metadata(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`metadata server ${url}: HTTP ${res.status}`);
  return res.text();
}

export const gcpSecretFetcher: SecretFetcher = {
  async accessToken() {
    const body = JSON.parse(await metadata(METADATA_TOKEN_URL)) as { access_token: string };
    return body.access_token;
  },
  projectId: () => metadata(METADATA_PROJECT_URL),
  async access(projectId, secretName, token) {
    const url = `https://secretmanager.googleapis.com/v1/projects/${projectId}/secrets/${secretName}/versions/latest:access`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    // 404: the secret exists but has no version yet (or does not exist).
    // 400: latest version is disabled or destroyed. Both mean "not set".
    if (res.status === 404 || res.status === 400) return null;
    if (!res.ok) throw new Error(`secret ${secretName}: HTTP ${res.status}`);
    const body = (await res.json()) as { payload: { data: string } };
    return Buffer.from(body.payload.data, 'base64').toString('utf8').trim();
  },
};

export interface HydrateResult {
  filled: string[];
  /** Secrets that exist without a usable version; left unset so config decides. */
  missing: string[];
}

/**
 * Fills unset env vars from Secret Manager. A secret with no version is
 * reported, not fatal: an optional integration (a proxy provider key) must
 * not stop the service from booting. Required values are enforced by
 * loadConfig afterwards.
 */
export async function hydrateSecrets(
  env: NodeJS.ProcessEnv = process.env,
  fetcher: SecretFetcher = gcpSecretFetcher,
): Promise<HydrateResult> {
  const specs = parseSecretSpecs(env.GSM_SECRETS).filter((s) => !env[s.envName]);
  if (specs.length === 0) return { filled: [], missing: [] };
  const [token, projectId] = await Promise.all([fetcher.accessToken(), env.FIREBASE_PROJECT_ID ?? fetcher.projectId()]);
  const filled: string[] = [];
  const missing: string[] = [];
  for (const spec of specs) {
    const value = await fetcher.access(projectId, spec.secretName, token);
    if (value === null || value === '') {
      missing.push(spec.envName);
      continue;
    }
    env[spec.envName] = value;
    filled.push(spec.envName);
  }
  return { filled, missing };
}
