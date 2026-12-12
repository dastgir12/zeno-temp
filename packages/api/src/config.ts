import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const hhmm = z.string().regex(/^\d{2}:\d{2}$/, 'expected HH:MM');
const durationStr = z.string().regex(/^\d+[smhd]$/, 'expected duration such as 15m, 1h, 900s');
const optionalNonEmpty = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().trim().min(1).optional(),
);
const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .transform((v) => v === 'true' || v === '1')
  .optional();

/**
 * Fixed development-only JWT signing secret shipped in `.env.example` so
 * `tsx watch` restarts keep dev sessions alive; rejected in production.
 */
export const DEV_EXAMPLE_JWT_SECRET = 'dev-only-jwt-secret-replace-before-prod-0123456789abcdef';

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'changeme',
  'secret',
  'jwt_secret',
  'replace-me',
  'your-secret-here',
  DEV_EXAMPLE_JWT_SECRET.toLowerCase(),
]);

const DEFAULT_DEV_CORS_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'];

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3002),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  MACHINE_ID: z.string().min(1).default('local-dev'),
  /** The container image this process runs from; reported by /health so deploys can be verified. */
  XENO_IMAGE: z.string().optional(),

  FIREBASE_PROJECT_ID: optionalNonEmpty,
  GOOGLE_APPLICATION_CREDENTIALS: optionalNonEmpty,
  FIRESTORE_EMULATOR_HOST: optionalNonEmpty,
  /**
   * Firebase web API key. Required for customer email and Google sign-in
   * against Identity Toolkit. Tests inject an in-memory identity instead.
   */
  FIREBASE_WEB_API_KEY: optionalNonEmpty,
  /** `host:port` of the Auth emulator. Unset talks to Google. */
  FIREBASE_AUTH_EMULATOR_HOST: optionalNonEmpty,

  COOKIE_ENCRYPTION_KEY: optionalNonEmpty,

  /**
   * Customer JWT signing secret (HS256), at least 32 decoded bytes (e.g.
   * `openssl rand -base64 32`). Required unless NODE_ENV is explicitly
   * `development` or `test`.
   */
  JWT_SECRET: optionalNonEmpty,
  /** Customer access token lifetime (e.g. `15m`). */
  ACCESS_TOKEN_TTL: durationStr.default('15m'),
  /** Customer refresh token lifetime in days. */
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** Comma-separated allowed browser / Chrome-extension origins for CORS. */
  CORS_ORIGINS: optionalNonEmpty,

  /**
   * `list`: a pool of fixed proxies (Webshare proxy list or PROXY_LIST), one
   * account per IP. `residential`: a rotating residential gateway where every
   * account gets its own sticky session in its own country, encoded in the
   * proxy username; nothing is listed.
   */
  PROXY_MODE: z.enum(['list', 'residential', 'direct']).default('list'),
  WEBSHARE_API_KEY: z.string().optional(),
  PROXY_LIST: z.string().optional(),
  /** Residential gateway. Credentials default to the Webshare account's proxy config. */
  PROXY_GATEWAY_HOST: z.string().default('p.webshare.io'),
  PROXY_GATEWAY_PORT: z.coerce.number().int().positive().default(80),
  PROXY_GATEWAY_USERNAME: z.string().optional(),
  PROXY_GATEWAY_PASSWORD: z.string().optional(),
  PROXY_REFRESH_MINUTES: z.coerce.number().int().positive().default(30),
  /**
   * How many X accounts may share one proxy IP. 1 keeps every account on its
   * own residential IP; X correlates accounts by IP, so raise this only when
   * the pool is smaller than the account count and you accept that risk.
   */
  PROXY_MAX_ACCOUNTS: z.coerce.number().int().positive().default(1),

  X_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(30),
  X_MIN_GAP_MS: z.coerce.number().int().nonnegative().default(2000),

  /**
   * Default daily DM send window, in each account's LOCAL time (its explicit
   * time zone, else its country's, else UTC). Accounts can override it.
   * Equal start and end means always open.
   */
  DM_DEFAULT_WINDOW_START: hhmm.default('08:00'),
  DM_DEFAULT_WINDOW_END: hhmm.default('22:00'),

  /** Set false to run the HTTP API without claiming jobs (a read-only replica). */
  DISPATCHER_ENABLED: bool,
  MAX_CONCURRENT_ACCOUNTS: z.coerce.number().int().positive().default(4),
  JOB_LEASE_SECONDS: z.coerce.number().int().positive().default(120),
  ACCOUNT_LOCK_SECONDS: z.coerce.number().int().positive().default(300),
  MAINTENANCE_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
  /** Minimum interval between automatic per-account inbox syncs (0 disables periodic sync). */
  INBOX_SYNC_INTERVAL_SECONDS: z.coerce.number().int().nonnegative().default(300),

  API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  /** Per-IP and per-email rate limit for public customer auth endpoints. */
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(20),

  /**
   * Official X API OAuth 2.0 app, for tweet posting and the DM reply loop.
   * Register the app in the X developer portal with "Read and write and
   * Direct message" permissions (scopes tweet.write, dm.read, dm.write,
   * offline.access), and set the redirect URI to `${X_OAUTH_REDIRECT_URI}`.
   * Unset disables the official-API routes. A confidential app also sets
   * the secret.
   */
  X_OAUTH_CLIENT_ID: z.string().optional(),
  X_OAUTH_CLIENT_SECRET: z.string().optional(),
  X_OAUTH_REDIRECT_URI: z.string().optional(),
  /** Google OAuth web client id for the operator console's sign-in. Unset shows a not-configured page. */
  GOOGLE_OAUTH_CLIENT_ID: optionalNonEmpty,
  /** Dedicated Google OAuth web client id for customer sign-in; falls back to GOOGLE_OAUTH_CLIENT_ID with a warning. */
  GOOGLE_CUSTOMER_CLIENT_ID: optionalNonEmpty,
  /** Google Workspace domain allowed into the console. */
  CONSOLE_ALLOWED_DOMAIN: z.string().default('outbound-group.com'),
  /** Development only: sign the console in as this address without Google. Ignored in production. */
  CONSOLE_DEV_USER: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().email().optional(),
  ),
  /** Operator key for /v1/admin (tenant and key provisioning). Unset disables those routes. */
  ADMIN_API_KEY: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().min(24).optional(),
  ),

  /** Trust X-Forwarded-For headers when behind Cloud Run / reverse proxy. Defaults to true in production. */
  TRUST_PROXY: bool,
  /** Internal Definite API for cookie-less lead discovery (stubbed until schema confirmed). */
  DEFINITE_API_URL: optionalNonEmpty,
  DEFINITE_API_KEY: optionalNonEmpty,
  /** Apify API token for altimis/scweet cookie-less lead discovery. */
  APIFY_API_TOKEN: optionalNonEmpty,
  APIFY_SCWEET_ACTOR_ID: z.string().trim().min(1).default('altimis/scweet'),
  /** Global monthly Apify spend cap in USD. 0 disables Apify runs. */
  APIFY_MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().default(50),
  /** Estimated USD per 1,000 leads used for pre-run budget reservation. */
  APIFY_ESTIMATED_COST_PER_1K_USD: z.coerce.number().positive().default(1.0),
  /** Timeout per provider attempt in milliseconds. */
  DISCOVER_PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  SENTRY_DSN: optionalNonEmpty,
});

export type Config = z.infer<typeof envSchema> & {
  dispatcherEnabled: boolean;
  /** Whether Fastify should trust X-Forwarded-For headers for `req.ip`. */
  trustProxy: boolean;
  /** Resolved HS256 signing secret for customer access JWTs. */
  jwtSecret: string;
  /** True when dev/test generated an ephemeral secret because JWT_SECRET was unset. */
  jwtSecretIsEphemeral: boolean;
  /** Parsed ACCESS_TOKEN_TTL in seconds. */
  accessTokenTtlSeconds: number;
  /** Normalized allowed CORS origins. */
  corsOrigins: string[];
  /** True when NODE_ENV is production and CORS_ORIGINS was unset. */
  corsUnsetInProd: boolean;
  /** Effective Google client id for customer auth, or null when unconfigured. */
  customerGoogleClientId: string | null;
  /** True when customer auth fell back to GOOGLE_OAUTH_CLIENT_ID. */
  googleClientIdIsFallback: boolean;
};

/** Parse duration strings like `15m`, `1h`, `900s`, `1d` into positive seconds. */
export function parseDurationSeconds(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid duration: ${value}`);
  }
  const amount = Number.parseInt(match[1] ?? '0', 10);
  const unit = match[2];
  const multiplier = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  const seconds = amount * multiplier;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`Duration must be greater than zero: ${value}`);
  }
  return seconds;
}

/** Decode secret material provided as hex, base64, base64url, or UTF-8 into raw bytes. */
export function decodeSecretBytes(material: string): Buffer {
  const trimmed = material.trim();
  if (/^[0-9a-fA-F]{64,}$/.test(trimmed) && trimmed.length % 2 === 0) {
    return Buffer.from(trimmed, 'hex');
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 === 0) {
    return Buffer.from(trimmed, 'base64');
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed) && trimmed.length >= 43) {
    return Buffer.from(trimmed, 'base64url');
  }
  return Buffer.from(trimmed, 'utf8');
}

function buffersEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Normalize and validate comma-separated CORS origins. Rejects wildcards and
 * non-origin URLs (paths, queries, unsupported schemes).
 */
export function parseCorsOrigins(
  raw: string | undefined,
  nodeEnv: 'development' | 'test' | 'production',
): { origins: string[]; errors: string[]; unsetInProd: boolean } {
  if (!raw || raw.trim() === '') {
    if (nodeEnv === 'production') {
      return { origins: [], errors: [], unsetInProd: true };
    }
    return { origins: [...DEFAULT_DEV_CORS_ORIGINS], errors: [], unsetInProd: false };
  }

  const origins = new Set<string>();
  const errors: string[] = [];
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    if (entry.includes('*')) {
      errors.push('CORS_ORIGINS: wildcards (*) are not allowed');
      continue;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(entry);
    } catch {
      errors.push(`CORS_ORIGINS: invalid origin URL (${entry})`);
      continue;
    }
    if (
      (parsedUrl.pathname !== '/' && parsedUrl.pathname !== '') ||
      parsedUrl.search !== '' ||
      parsedUrl.hash !== '' ||
      parsedUrl.username !== '' ||
      parsedUrl.password !== ''
    ) {
      errors.push(`CORS_ORIGINS: entry must be an origin without path, query, or credentials (${entry})`);
      continue;
    }
    if (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') {
      origins.add(parsedUrl.origin);
    } else if (parsedUrl.protocol === 'chrome-extension:' && parsedUrl.host.length > 0) {
      origins.add(`${parsedUrl.protocol}//${parsedUrl.host}`);
    } else {
      errors.push(`CORS_ORIGINS: unsupported origin scheme (${parsedUrl.protocol})`);
    }
  }
  return { origins: [...origins], errors, unsetInProd: false };
}

/**
 * Parse process.env into a typed config. Collects every validation failure and
 * throws once so misconfigured deploys fail fast at boot.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const issues: string[] = [];
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push(`${issue.path.join('.')}: ${issue.message}`);
    }
  }

  const data = parsed.success
    ? parsed.data
    : {
        NODE_ENV: (env.NODE_ENV === 'production' || env.NODE_ENV === 'test' || env.NODE_ENV === 'development'
          ? env.NODE_ENV
          : 'development') as 'development' | 'test' | 'production',
        PORT: 3002,
        HOST: '0.0.0.0',
        LOG_LEVEL: 'info' as const,
        MACHINE_ID: 'local-dev',
        CONSOLE_ALLOWED_DOMAIN: 'outbound-group.com',
        PROXY_MODE: 'list' as const,
        PROXY_GATEWAY_HOST: 'p.webshare.io',
        PROXY_GATEWAY_PORT: 80,
        PROXY_REFRESH_MINUTES: 30,
        PROXY_MAX_ACCOUNTS: 1,
        X_REQUESTS_PER_MINUTE: 30,
        X_MIN_GAP_MS: 2000,
        DM_DEFAULT_WINDOW_START: '08:00',
        DM_DEFAULT_WINDOW_END: '22:00',
        MAX_CONCURRENT_ACCOUNTS: 4,
        JOB_LEASE_SECONDS: 120,
        ACCOUNT_LOCK_SECONDS: 300,
        MAINTENANCE_INTERVAL_SECONDS: 60,
        API_RATE_LIMIT_PER_MINUTE: 120,
        AUTH_RATE_LIMIT_PER_MINUTE: 20,
        ACCESS_TOKEN_TTL: typeof env.ACCESS_TOKEN_TTL === 'string' ? env.ACCESS_TOKEN_TTL : '15m',
        REFRESH_TOKEN_TTL_DAYS: 30,
        FIREBASE_PROJECT_ID: typeof env.FIREBASE_PROJECT_ID === 'string' ? env.FIREBASE_PROJECT_ID.trim() || undefined : undefined,
        COOKIE_ENCRYPTION_KEY: typeof env.COOKIE_ENCRYPTION_KEY === 'string' ? env.COOKIE_ENCRYPTION_KEY.trim() || undefined : undefined,
        JWT_SECRET: typeof env.JWT_SECRET === 'string' ? env.JWT_SECRET.trim() || undefined : undefined,
        CORS_ORIGINS: typeof env.CORS_ORIGINS === 'string' ? env.CORS_ORIGINS.trim() || undefined : undefined,
        GOOGLE_OAUTH_CLIENT_ID: typeof env.GOOGLE_OAUTH_CLIENT_ID === 'string' ? env.GOOGLE_OAUTH_CLIENT_ID.trim() || undefined : undefined,
        GOOGLE_CUSTOMER_CLIENT_ID: typeof env.GOOGLE_CUSTOMER_CLIENT_ID === 'string' ? env.GOOGLE_CUSTOMER_CLIENT_ID.trim() || undefined : undefined,
      };

  const explicitDevOrTest = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  const strictProdCheck = data.NODE_ENV === 'production';

  if (strictProdCheck) {
    if (!data.FIREBASE_PROJECT_ID) issues.push('FIREBASE_PROJECT_ID: required in production');
    if (!data.COOKIE_ENCRYPTION_KEY) issues.push('COOKIE_ENCRYPTION_KEY: required in production');
  }

  let jwtSecret = data.JWT_SECRET;
  let jwtSecretIsEphemeral = false;
  if (!jwtSecret) {
    if (explicitDevOrTest) {
      jwtSecret = randomBytes(32).toString('base64');
      jwtSecretIsEphemeral = true;
    } else {
      issues.push('JWT_SECRET: required unless NODE_ENV is explicitly development or test');
    }
  } else {
    const decoded = decodeSecretBytes(jwtSecret);
    if (decoded.length < 32) {
      issues.push('JWT_SECRET: must decode to at least 32 bytes (e.g. openssl rand -base64 32)');
    }
    if (!explicitDevOrTest && KNOWN_PLACEHOLDER_SECRETS.has(jwtSecret.toLowerCase())) {
      issues.push('JWT_SECRET: placeholder or example secrets are rejected outside development/test');
    }
    if (data.COOKIE_ENCRYPTION_KEY) {
      const cookieBytes = decodeSecretBytes(data.COOKIE_ENCRYPTION_KEY);
      if (buffersEqual(decoded, cookieBytes) || jwtSecret === data.COOKIE_ENCRYPTION_KEY) {
        issues.push('JWT_SECRET: must not match COOKIE_ENCRYPTION_KEY');
      }
    }
  }

  let accessTokenTtlSeconds = 900;
  try {
    accessTokenTtlSeconds = parseDurationSeconds(data.ACCESS_TOKEN_TTL);
  } catch (err) {
    if (parsed.success) {
      issues.push(`ACCESS_TOKEN_TTL: ${err instanceof Error ? err.message : 'invalid duration'}`);
    }
  }

  const cors = parseCorsOrigins(data.CORS_ORIGINS, data.NODE_ENV);
  issues.push(...cors.errors);

  if (issues.length > 0) {
    throw new Error(`Invalid configuration: ${issues.join('; ')}`);
  }

  const fullConfig = parsed.data!;
  const customerGoogleClientId = fullConfig.GOOGLE_CUSTOMER_CLIENT_ID ?? fullConfig.GOOGLE_OAUTH_CLIENT_ID ?? null;
  const googleClientIdIsFallback = !fullConfig.GOOGLE_CUSTOMER_CLIENT_ID && Boolean(fullConfig.GOOGLE_OAUTH_CLIENT_ID);

  return {
    ...fullConfig,
    dispatcherEnabled: fullConfig.DISPATCHER_ENABLED ?? true,
    trustProxy: fullConfig.TRUST_PROXY ?? fullConfig.NODE_ENV === 'production',
    jwtSecret: jwtSecret!,
    jwtSecretIsEphemeral,
    accessTokenTtlSeconds,
    corsOrigins: cors.origins,
    corsUnsetInProd: cors.unsetInProd,
    customerGoogleClientId,
    googleClientIdIsFallback,
  };
}

export { parseHHMM } from './dispatcher/window.js';
