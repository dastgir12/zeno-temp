import { XClientError } from '@xeno/x-client';
import { now } from '../store/base.js';
import type { Store } from '../store/index.js';

/** X allows 15 official DM read requests per 15-minute window per OAuth account. */
export const OFFICIAL_DM_READ_LIMIT = 15;
export const OFFICIAL_DM_READ_WINDOW_MS = 15 * 60 * 1000;

const RATE_LIMITS_COLLECTION = 'rateLimits';

interface OfficialReadBucket {
  accountId: string;
  timestamps: number[];
  updatedAt: number;
}

/**
 * Shared per-account sliding-window limiter for official `GET /2/dm_events` reads.
 * Coordinates across `GET /v1/accounts/:id/official-dms`, background `inbox.sync` jobs,
 * and concurrent workers so X's 15 reads / 15 min quota is respected.
 * Throws `XClientError(..., 'X_RATE_LIMITED', 429)` when exhausted.
 */
export async function consumeOfficialDmReadBudget(
  store: Pick<Store, 'db'>,
  accountId: string,
  options: { limit?: number; windowMs?: number } = {},
): Promise<void> {
  const limit = options.limit ?? OFFICIAL_DM_READ_LIMIT;
  const windowMs = options.windowMs ?? OFFICIAL_DM_READ_WINDOW_MS;
  const ref = store.db.collection(RATE_LIMITS_COLLECTION).doc(`official-dm-read_${accountId}`);

  await store.db.runTransaction(async (tx) => {
    const ts = now();
    const cutoff = ts - windowMs;
    const snap = await tx.get(ref);
    const existing = snap.data() as OfficialReadBucket | undefined;
    const recent = (existing?.timestamps ?? []).filter((t) => typeof t === 'number' && t > cutoff);

    if (recent.length >= limit) {
      const retryAfterSecs = Math.max(1, Math.ceil((recent[0]! + windowMs - ts) / 1000));
      throw new XClientError(
        `Official DM read budget (${limit} per 15 minutes) exhausted for this account; retry in ${retryAfterSecs}s`,
        'X_RATE_LIMITED',
        429,
      );
    }

    recent.push(ts);
    const next: OfficialReadBucket = { accountId, timestamps: recent, updatedAt: ts };
    tx.set(ref, next);
  });
}
