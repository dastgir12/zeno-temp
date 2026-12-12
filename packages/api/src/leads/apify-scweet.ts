import type { XLead } from '@xeno/x-client';
import { isNumericXUserId, type UnresolvedLeadInput } from '../store/index.js';
import type { DiscoverMode } from '../store/types.js';
import {
  LeadProviderError,
  type DiscoverRequest,
  type DiscoverResult,
  type ExternalRunStatus,
  type LeadProvider,
  type LeadProviderCapabilities,
} from './provider.js';

export interface ApifyScweetOptions {
  token?: string;
  actorId?: string;
  estimatedCostPer1kUsd?: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
}

interface ApifyRunResponse {
  data?: {
    id?: string;
    status?: string;
    statusMessage?: string;
    defaultDatasetId?: string;
    usageTotalUsd?: number;
  };
}

const APIFY_MIN_CHARGE_USD = 0.05;
/** `altimis/scweet` rejects inputs below 100 with HTTP 400 (`max_items` minimum = 100). */
const APIFY_SCWEET_MIN_ITEMS = 100;

/** Shared worst-case Apify spend estimate and `maxTotalChargeUsd` floor. */
export function apifyWorstCaseUsd(maxLeads: number, costPer1kUsd: number): number {
  return Math.max(APIFY_MIN_CHARGE_USD, Number(((maxLeads / 1000) * costPer1kUsd * 1.5).toFixed(4)));
}

function asString(v: unknown, maxLen?: number): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  return maxLen && trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function asHttpsUrl(v: unknown): string | null {
  const s = asString(v, 512);
  if (!s) return null;
  try {
    const parsed = new URL(s);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function asNumber(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.floor(v));
  if (typeof v === 'string') {
    const parsed = Number.parseInt(v, 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  }
  return 0;
}

function asBool(v: unknown): boolean {
  return v === true || v === 'true';
}

function asNullableBool(v: unknown): boolean | null {
  if (v === true) return true;
  if (v === false) return false;
  return null;
}

function resolveModeUserId(
  raw: Record<string, unknown>,
  authorObj: Record<string, unknown> | null,
  userObj: Record<string, unknown> | null,
  mode: DiscoverMode,
): string | null {
  // Never fall back to bare `raw.id`: in tweet-search mode `raw.id` is a tweet ID,
  // and even in follower/following feeds we require explicit user-scoped ID fields.
  const authorScoped =
    asString(authorObj?.id) ??
    asString(authorObj?.rest_id) ??
    asString(authorObj?.id_str) ??
    asString(userObj?.rest_id) ??
    asString(userObj?.id_str) ??
    asString(userObj?.id);

  if (mode === 'search') {
    return (
      asString(raw.xUserId) ??
      asString(raw.user_id) ??
      asString(raw.author_id) ??
      asString(raw.userId) ??
      authorScoped
    );
  }

  return (
    asString(raw.xUserId) ??
    asString(raw.user_id) ??
    asString(raw.rest_id) ??
    asString(raw.id_str) ??
    asString(raw.userId) ??
    authorScoped
  );
}

/**
 * Normalize an arbitrary Scweet / Apify actor item into a resolved `XLead`
 * (when a numeric `xUserId` is present) or an `UnresolvedLeadInput`.
 * Mode-aware so tweet IDs (`raw.id`) from search feeds never masquerade as user IDs.
 */
export function normalizeApifyLeadItem(
  raw: Record<string, unknown>,
  mode: DiscoverMode = 'followers',
):
  | { resolved: true; lead: XLead }
  | { resolved: false; lead: UnresolvedLeadInput }
  | null {
  const authorObj = (raw.author && typeof raw.author === 'object' ? raw.author : null) as
    | Record<string, unknown>
    | null;
  const userObj = (raw.user && typeof raw.user === 'object' ? raw.user : null) as
    | Record<string, unknown>
    | null;
  const legacyObj = (raw.legacy && typeof raw.legacy === 'object' ? raw.legacy : null) as
    | Record<string, unknown>
    | null;

  const rawId = resolveModeUserId(raw, authorObj, userObj, mode);

  const username = (
    asString(raw.username, 64) ??
    asString(raw.screen_name, 64) ??
    asString(raw.handle, 64) ??
    asString(authorObj?.userName, 64) ??
    asString(authorObj?.username, 64) ??
    asString(authorObj?.screen_name, 64) ??
    asString(userObj?.screen_name, 64) ??
    asString(userObj?.username, 64) ??
    asString(legacyObj?.screen_name, 64) ??
    ''
  ).replace(/^@/, '');

  if (!username && (!rawId || !isNumericXUserId(rawId))) {
    return null;
  }

  const displayName =
    asString(raw.displayName, 120) ??
    asString(raw.name, 120) ??
    asString(authorObj?.name, 120) ??
    asString(userObj?.name, 120) ??
    asString(legacyObj?.name, 120) ??
    username;

  const bio =
    asString(raw.bio, 500) ??
    asString(raw.description, 500) ??
    asString(authorObj?.description, 500) ??
    asString(userObj?.description, 500) ??
    asString(legacyObj?.description, 500);

  const location =
    asString(raw.location, 120) ??
    asString(authorObj?.location, 120) ??
    asString(userObj?.location, 120) ??
    asString(legacyObj?.location, 120);

  const followerCount = asNumber(
    raw.followerCount ??
      raw.followers_count ??
      raw.followers ??
      authorObj?.followers ??
      userObj?.followers_count ??
      legacyObj?.followers_count,
  );
  const followingCount = asNumber(
    raw.followingCount ??
      raw.friends_count ??
      raw.following_count ??
      raw.following ??
      authorObj?.following ??
      userObj?.friends_count ??
      legacyObj?.friends_count,
  );
  const isVerified = asBool(
    raw.isVerified ??
      raw.is_blue_verified ??
      raw.verified ??
      authorObj?.isBlueVerified ??
      userObj?.verified ??
      legacyObj?.verified,
  );
  const canDm = asNullableBool(raw.canDm ?? raw.can_dm ?? userObj?.can_dm ?? legacyObj?.can_dm);
  const profileImageUrl =
    asHttpsUrl(raw.profileImageUrl) ??
    asHttpsUrl(raw.profile_image_url_https) ??
    asHttpsUrl(raw.avatar) ??
    asHttpsUrl(authorObj?.profilePicture) ??
    asHttpsUrl(userObj?.profile_image_url_https) ??
    asHttpsUrl(legacyObj?.profile_image_url_https);

  if (rawId && isNumericXUserId(rawId)) {
    return {
      resolved: true,
      lead: {
        xUserId: rawId,
        username,
        displayName,
        ...(bio ? { bio } : {}),
        ...(location ? { location } : {}),
        followerCount,
        followingCount,
        isVerified,
        ...(canDm !== null ? { canDm } : {}),
        ...(profileImageUrl ? { profileImageUrl } : {}),
      },
    };
  }

  return {
    resolved: false,
    lead: {
      username,
      displayName,
      bio,
      location,
      followerCount,
      followingCount,
      isVerified,
      canDm,
      profileImageUrl,
    },
  };
}

/**
 * Build input matching Apify `altimis/scweet` actor schema (`scrape`, `search_terms`,
 * `urls`, `relationships`, `max_items`). Needs a live $1 verification run before enabling in prod.
 */
function buildActorInput(req: DiscoverRequest): Record<string, unknown> {
  const cleanTarget = req.target.replace(/^@/, '').trim();
  const profileUrl = cleanTarget.startsWith('https://') ? cleanTarget : `https://x.com/${cleanTarget}`;
  const maxItems = Math.max(APIFY_SCWEET_MIN_ITEMS, req.maxLeads);
  switch (req.mode) {
    case 'search':
      return { scrape: 'tweets', search_terms: [req.target], max_items: maxItems };
    case 'followers':
      return { scrape: 'followers', urls: [profileUrl], relationships: ['followers'], max_items: maxItems };
    case 'following':
      return { scrape: 'followers', urls: [profileUrl], relationships: ['following'], max_items: maxItems };
    default:
      throw new LeadProviderError('UNSUPPORTED_MODE', `Apify Scweet does not support mode '${req.mode}'`, false);
  }
}

const SUPPORTED_MODES: readonly DiscoverMode[] = ['search', 'followers', 'following'];

/**
 * Cookie-less lead discovery via Apify (`altimis/scweet`).
 * Supports run caps (`maxTotalChargeUsd` + `maxItems`), immediate run ID
 * persistence via `onRunStarted`, and retry resume via `resumeRunId`.
 */
export class ApifyScweetLeadProvider implements LeadProvider {
  readonly name = 'apify' as const;
  private readonly baseUrl: string;
  private readonly actorSlug: string;
  private readonly costPer1kUsd: number;
  private readonly pollIntervalMs: number;

  constructor(private readonly opts: ApifyScweetOptions) {
    this.baseUrl = (opts.baseUrl ?? 'https://api.apify.com/v2').replace(/\/$/, '');
    this.actorSlug = (opts.actorId ?? 'altimis/scweet').replace('/', '~');
    this.costPer1kUsd = opts.estimatedCostPer1kUsd ?? 1.0;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2_000;
  }

  isConfigured(): boolean {
    return Boolean(this.opts.token);
  }

  capabilities(): LeadProviderCapabilities {
    return {
      modes: SUPPORTED_MODES,
      verifiedOnly: false,
      maxPerRun: 5000,
      requiresCookies: false,
    };
  }

  async discover(req: DiscoverRequest): Promise<DiscoverResult> {
    if (!this.opts.token) {
      throw new LeadProviderError('NOT_CONFIGURED', 'APIFY_API_TOKEN is not configured', false);
    }
    if (!SUPPORTED_MODES.includes(req.mode)) {
      throw new LeadProviderError('UNSUPPORTED_MODE', `Apify Scweet does not support mode '${req.mode}'`, false);
    }

    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const timeoutMs = req.timeoutMs ?? 120_000;
    const deadline = Date.now() + timeoutMs;
    const maxChargeUsd = apifyWorstCaseUsd(req.maxLeads, this.costPer1kUsd);

    let runId = req.resumeRunId;
    let runData: ApifyRunResponse['data'];

    if (!runId) {
      const startUrl = `${this.baseUrl}/acts/${this.actorSlug}/runs?maxTotalChargeUsd=${maxChargeUsd}`;
      const startRes = await this.apifyFetch(fetchImpl, startUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.opts.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(buildActorInput(req)),
        signal: AbortSignal.timeout(Math.min(30_000, timeoutMs)),
      });
      const started = (await startRes.json().catch(() => ({}))) as ApifyRunResponse;
      runId = started.data?.id;
      runData = started.data;
      if (!runId) {
        throw new LeadProviderError('UPSTREAM_ERROR', 'Apify did not return a run id', true);
      }
      await req.onRunStarted?.(this.name, runId);
    }

    while (!runData || !['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(runData.status ?? '')) {
      if (Date.now() >= deadline) {
        throw new LeadProviderError('TIMEOUT', `Apify run ${String(runId)} timed out`, true);
      }
      if (runData) {
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }
      const statusRes = await this.apifyFetch(fetchImpl, `${this.baseUrl}/actor-runs/${encodeURIComponent(runId)}`, {
        headers: { authorization: `Bearer ${this.opts.token}` },
        signal: AbortSignal.timeout(Math.max(1_000, deadline - Date.now())),
      });
      const body = (await statusRes.json().catch(() => ({}))) as ApifyRunResponse;
      runData = body.data;
    }

    if (runData.status !== 'SUCCEEDED') {
      const detail = runData.statusMessage?.trim();
      const base = 'Apify run ' + String(runId) + ' ended with status ' + String(runData.status);
      throw new LeadProviderError(
        'UPSTREAM_ERROR',
        detail ? `${base}: ${detail}` : base,
        runData.status === 'TIMED-OUT',
      );
    }

    const datasetId = runData.defaultDatasetId;
    if (!datasetId) {
      return {
        provider: this.name,
        leads: [],
        unresolved: [],
        nextCursor: null,
        estimatedCostUsd: runData.usageTotalUsd ?? 0,
        externalRunId: runId,
      };
    }

    const itemsRes = await this.apifyFetch(
      fetchImpl,
      `${this.baseUrl}/datasets/${encodeURIComponent(datasetId)}/items?clean=true&limit=${req.maxLeads}`,
      {
        headers: { authorization: `Bearer ${this.opts.token}` },
        signal: AbortSignal.timeout(Math.max(1_000, deadline - Date.now())),
      },
    );
    const items = (await itemsRes.json().catch(() => [])) as unknown;
    const rows = Array.isArray(items) ? items : [];

    const leads: XLead[] = [];
    const unresolved: UnresolvedLeadInput[] = [];
    const seenIds = new Set<string>();

    for (const item of rows) {
      if (!item || typeof item !== 'object') continue;
      const normalized = normalizeApifyLeadItem(item as Record<string, unknown>, req.mode);
      if (!normalized) continue;
      if (req.verifiedOnly && !normalized.lead.isVerified) continue;

      if (normalized.resolved) {
        if (seenIds.has(normalized.lead.xUserId)) continue;
        seenIds.add(normalized.lead.xUserId);
        leads.push(normalized.lead);
      } else {
        unresolved.push(normalized.lead);
      }
      if (leads.length + unresolved.length >= req.maxLeads) break;
    }

    const totalCount = leads.length + unresolved.length;
    const estimatedCostUsd =
      typeof runData.usageTotalUsd === 'number' && Number.isFinite(runData.usageTotalUsd)
        ? Number(runData.usageTotalUsd.toFixed(4))
        : Number(((totalCount / 1000) * this.costPer1kUsd).toFixed(4));

    return {
      provider: this.name,
      leads,
      unresolved,
      nextCursor: null,
      estimatedCostUsd,
      externalRunId: runId,
    };
  }

  async getRunStatus(runId: string): Promise<ExternalRunStatus | null> {
    if (!this.opts.token) return null;
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const res = await this.apifyFetch(fetchImpl, `${this.baseUrl}/actor-runs/${encodeURIComponent(runId)}`, {
      headers: { authorization: `Bearer ${this.opts.token}` },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as ApifyRunResponse;
    const status = body.data?.status ?? 'UNKNOWN';
    const terminal = ['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(status);
    const costUsd =
      typeof body.data?.usageTotalUsd === 'number' && Number.isFinite(body.data.usageTotalUsd)
        ? Number(body.data.usageTotalUsd.toFixed(4))
        : 0;
    return { terminal, status, costUsd };
  }

  async abortRun(runId: string): Promise<void> {
    if (!this.opts.token) return;
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    await fetchImpl(`${this.baseUrl}/actor-runs/${encodeURIComponent(runId)}/abort`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.opts.token}` },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }

  private async apifyFetch(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetchImpl(url, init);
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new LeadProviderError('TIMEOUT', 'Apify request timed out', true);
      }
      throw new LeadProviderError(
        'UPSTREAM_ERROR',
        `Apify network failure: ${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new LeadProviderError('AUTH_ERROR', 'Apify rejected the API token', false);
    }
    if (res.status === 402 || res.status === 429) {
      throw new LeadProviderError('UPSTREAM_ERROR', `Apify rate/quota status ${res.status}`, res.status === 429);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const text = (await res.text()).trim();
        if (text) {
          const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown };
          const msg =
            (typeof parsed.error?.message === 'string' && parsed.error.message.trim()) ||
            (typeof parsed.message === 'string' && parsed.message.trim()) ||
            text;
          detail = `: ${msg.slice(0, 240)}`;
        }
      } catch {
        // Ignore unparseable body when reporting status
      }
      throw new LeadProviderError('UPSTREAM_ERROR', `Apify responded with status ${res.status}${detail}`, res.status >= 500);
    }
    return res;
  }
}
