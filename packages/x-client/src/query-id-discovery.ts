/**
 * Manifest discovery for x.com GraphQL operations.
 *
 * Pulls query IDs and feature-switch flags from x.com's `main.<hash>.js`
 * bundle. The bundle is the same source of truth the real web app reads at
 * boot, so any flag X flips lands here immediately; that is the point of
 * doing this dynamically instead of shipping constants that rot.
 *
 * Port of Scweet's `manifest.py`. Plain HTTP through the impersonating
 * client clears Cloudflare reliably because we look like a real Chrome
 * client at the TLS layer.
 */
import { fetchImpersonated } from './http-client.js';
import { getXClientLogger } from './logger.js';

const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_BUNDLE_BYTES = 600 * 1024;
const BATCH_SIZE = 5;
const FETCH_TIMEOUT_MS = 20_000;

/** Operation names exactly as they appear in the x.com bundle. */
const OPERATION_NAMES = [
  'SearchTimeline',
  'Followers',
  'BlueVerifiedFollowers',
  'Following',
  'UserByScreenName',
  'UserByRestId',
  'membersSliceTimeline_Query',
  'TweetDetail',
] as const;
export type OperationName = (typeof OPERATION_NAMES)[number];

export interface ManifestEntry {
  queryId: string;
  /** Feature-switch flag names found near this operation. Unknown switches default false. */
  features: string[];
}

export type Manifest = Partial<Record<OperationName, ManifestEntry>>;

interface CacheState {
  manifest: Manifest;
  discoveredAt: number;
  authenticated: boolean;
}

let cache: CacheState | null = null;
let inflight: Promise<Manifest> | null = null;
let discoveryCookie: string | undefined;

export function setQueryIdDiscoveryCookie(cookie?: string): void {
  if (cookie) discoveryCookie = cookie;
}

function isFresh(): boolean {
  return cache !== null && Date.now() - cache.discoveredAt < CACHE_TTL_MS;
}

// ---------------------------------------------------------------------------
// Bundle extraction
// ---------------------------------------------------------------------------

export function extractQueryId(bundle: string, op: OperationName): string | null {
  // Pattern: {queryId:"abc123",operationName:"Followers"
  const re = new RegExp(`queryId:"([A-Za-z0-9_-]{8,40})",operationName:"${op}"`);
  const m = bundle.match(re);
  return m?.[1] ?? null;
}

/**
 * Extracts the feature-switch flag names attached to a given operation. X
 * emits these inline as a `featureSwitches:["a","b",...]` array near the
 * operation's metadata block. We grep for the first one within 3000 chars on
 * either side of the operation reference (Scweet's heuristic).
 */
export function extractOperationFeatures(bundle: string, op: OperationName): string[] {
  const idx = bundle.indexOf(`operationName:"${op}"`);
  if (idx === -1) return [];

  const start = Math.max(0, idx - 3000);
  const end = Math.min(bundle.length, idx + 3000);
  const window = bundle.slice(start, end);

  const m = window.match(/featureSwitches:\[([^\]]+)\]/);
  const list = m?.[1];
  if (!list) return [];

  const out: string[] = [];
  const nameRe = /"([A-Za-z0-9_]+)"/g;
  let nm: RegExpExecArray | null;
  while ((nm = nameRe.exec(list)) !== null) {
    if (nm[1]) out.push(nm[1]);
  }
  return out;
}

function mergeIntoManifest(bundle: string, into: Manifest): void {
  for (const op of OPERATION_NAMES) {
    if (into[op]) continue;
    const queryId = extractQueryId(bundle, op);
    if (!queryId) continue;
    into[op] = {
      queryId,
      features: extractOperationFeatures(bundle, op),
    };
  }
}

function isComplete(m: Manifest): boolean {
  return OPERATION_NAMES.every((op) => m[op] !== undefined);
}

// ---------------------------------------------------------------------------
// HTTP fetch
// ---------------------------------------------------------------------------

async function fetchText(url: string, extraHeaders: Record<string, string> = {}): Promise<string> {
  const res = await fetchImpersonated(url, {
    method: 'GET',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/javascript,*/*',
      'accept-language': 'en-US,en;q=0.9',
      ...extraHeaders,
    },
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.text();
}

export function extractBundleUrls(html: string): string[] {
  const re =
    /(?:src|href)="(https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/[^"]+\.js(?:\?[^"]*)?)"/g;
  const urls: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1]) urls.push(m[1]);
  }
  return [...new Set(urls)];
}

async function fetchBundle(url: string): Promise<string | null> {
  try {
    return await fetchText(url, { Range: `bytes=0-${MAX_BUNDLE_BYTES - 1}` });
  } catch {
    return null;
  }
}

async function runDiscovery(): Promise<Manifest> {
  const log = getXClientLogger();
  const manifest: Manifest = {};
  let html: string;
  const targetUrl = discoveryCookie ? 'https://x.com/home' : 'https://x.com/';
  try {
    html = await fetchText(targetUrl, discoveryCookie ? { cookie: discoveryCookie } : {});
  } catch (err) {
    log.warn({ err: (err as Error)?.message }, 'manifest discovery: failed to fetch x.com homepage');
    return manifest;
  }

  const bundleUrls = extractBundleUrls(html);
  log.info({ bundles: bundleUrls.length }, 'manifest discovery: found bundles on x.com homepage');

  for (let i = 0; i < bundleUrls.length; i += BATCH_SIZE) {
    if (isComplete(manifest)) break;
    const batch = bundleUrls.slice(i, i + BATCH_SIZE);
    const bodies = await Promise.all(batch.map((u) => fetchBundle(u)));
    for (const body of bodies) {
      if (body) mergeIntoManifest(body, manifest);
      if (isComplete(manifest)) break;
    }
  }

  for (const op of OPERATION_NAMES) {
    const entry = manifest[op];
    if (entry) {
      log.debug({ op, queryId: entry.queryId, features: entry.features.length }, 'manifest discovery: operation');
    } else {
      log.warn({ op }, 'manifest discovery: did not find queryId');
    }
  }

  return manifest;
}

async function getManifest(): Promise<Manifest> {
  if (cache && isFresh() && (cache.authenticated || !discoveryCookie)) return cache.manifest;
  if (inflight) return inflight;
  const authenticated = Boolean(discoveryCookie);
  inflight = runDiscovery()
    .then((manifest) => {
      cache = { manifest, discoveredAt: Date.now(), authenticated };
      return manifest;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function discoverManifest(): Promise<Manifest> {
  return getManifest();
}

export async function getQueryId(op: OperationName): Promise<string | null> {
  const manifest = await getManifest();
  return manifest[op]?.queryId ?? null;
}

/**
 * Returns discovered feature switches as `Record<flag, false>`. Callers merge
 * this with bundled operation defaults instead of replacing known-good
 * manifests with an all-true payload.
 */
export async function getFeatureFlags(op: OperationName): Promise<Record<string, false>> {
  const manifest = await getManifest();
  const features = manifest[op]?.features ?? [];
  const out: Record<string, false> = {};
  for (const name of features) {
    out[name] = false;
  }
  return out;
}

export function invalidateManifestCache(): void {
  cache = null;
}

export async function discoverFollowerQueryIds(): Promise<{
  followers: string | null;
  following: string | null;
  blueVerifiedFollowers: string | null;
}> {
  const manifest = await getManifest();
  return {
    followers: manifest.Followers?.queryId ?? null,
    following: manifest.Following?.queryId ?? null,
    blueVerifiedFollowers: manifest.BlueVerifiedFollowers?.queryId ?? null,
  };
}
