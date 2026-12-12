import { StoreError, type Store } from '../store/index.js';
import type { OptOutSource } from '../store/types.js';

/**
 * Words that count as an opt-out when they open a message.
 * Deliberately wide: any message opening with "stop" opts out (a missed STOP is a compliance
 * failure, a false positive only costs a lead). The only carve-out is the idiom "stop by".
 */
const OPT_OUT_PATTERN = /^\W*(stop\b(?!\s+by\b)|unsubscribe\b|opt[\s-]?out\b|leave me alone\b)/i;

/** Standard footer appended to official DM replies when no opt-out instruction is present. */
export const OPT_OUT_LINE = 'Reply STOP to opt out.';

/** Returns true when a message opens with a recognized opt-out keyword or phrase. */
export function isOptOut(text: string | null | undefined): boolean {
  return !!text && OPT_OUT_PATTERN.test(text.trim());
}

/** Adds the opt-out line unless the text already tells the reader how to stop. */
export function withOptOut(text: string): string {
  return /\bSTOP\b/.test(text) ? text : `${text.trimEnd()}\n\n${OPT_OUT_LINE}`;
}

/** Event delivered to opt-out hook listeners when a new opt-out is recorded. */
export interface OptOutEvent {
  tenantId: string;
  xUserId: string;
  accountId: string | null;
  source: OptOutSource;
  messageId: string | null;
  at: number;
}

/** Listener invoked after a new opt-out is persisted (e.g., campaign enrollment hooks). */
export type OptOutListener = (event: OptOutEvent) => void | Promise<void>;

/** Minimal logger accepted by opt-out hook dispatch and recording helpers. */
export interface OptOutLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

const listeners = new Set<OptOutListener>();

/** Registry for downstream consumers (such as campaign cancellation) reacting to new opt-outs. */
export const optOutHooks = {
  /** Register an opt-out listener; returns an unsubscribe callback. */
  onOptOut(listener: OptOutListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  /** Notify all registered listeners concurrently; errors are caught and logged so callers never fail. */
  async emit(event: OptOutEvent, log?: OptOutLogger): Promise<void> {
    await Promise.allSettled(
      [...listeners].map(async (listener) => {
        try {
          await listener(event);
        } catch (err) {
          log?.warn(
            {
              tenantId: event.tenantId,
              xUserId: event.xUserId,
              source: event.source,
              err: err instanceof Error ? err.message : String(err),
            },
            'opt-out hook listener failed',
          );
        }
      }),
    );
  },
};

/** Input for recording a tenant-scoped DM opt-out with CRM mirroring and hook dispatch. */
export interface RecordOptOutArgs {
  store: Pick<Store, 'optOuts' | 'crmLeads'> & Partial<Pick<Store, 'conversations'>>;
  tenantId: string;
  xUserId: string;
  source: OptOutSource;
  accountId?: string | null;
  messageId?: string | null;
  log?: OptOutLogger;
}

/**
 * Persist an opt-out idempotently (upgrading a manual row when the person sends STOP),
 * mirror to CRM only if the lead already exists, and fire registered opt-out hooks
 * strictly once when the row is first created.
 */
export async function recordOptOut(args: RecordOptOutArgs): Promise<boolean> {
  const at = Date.now();
  const accountId = args.accountId ?? null;
  const messageId = args.messageId ?? null;

  const { created } = await args.store.optOuts.recordOrUpgrade({
    tenantId: args.tenantId,
    xUserId: args.xUserId,
    source: args.source,
    accountId,
    messageId,
    createdAt: at,
  });

  try {
    await args.store.crmLeads.patchOne(args.tenantId, args.xUserId, {
      optedOut: true,
      actor: args.source === 'manual' ? 'user' : 'system',
    });
  } catch (err) {
    if (!(err instanceof StoreError && err.code === 'NOT_FOUND')) {
      args.log?.warn(
        {
          tenantId: args.tenantId,
          xUserId: args.xUserId,
          err: err instanceof Error ? err.message : String(err),
        },
        'failed to mirror opt-out onto existing CRM lead',
      );
    }
  }

  if (args.store.conversations) {
    await args.store.conversations
      .updateCounterpartyLeadState(args.tenantId, args.xUserId, { optedOut: true })
      .catch((err) => {
        args.log?.warn(
          {
            tenantId: args.tenantId,
            xUserId: args.xUserId,
            err: err instanceof Error ? err.message : String(err),
          },
          'failed to mirror opt-out onto conversations projection',
        );
      });
  }

  // Hooks are the extension point for #11 (cancel campaign enrollments). They fire once per
  // person: a manual row upgraded to stop_reply already fired when it was created.
  if (created) {
    await optOutHooks.emit(
      {
        tenantId: args.tenantId,
        xUserId: args.xUserId,
        accountId,
        source: args.source,
        messageId,
        at,
      },
      args.log,
    );
  }

  return created;
}

/** Input for clearing a manual opt-out and its CRM and inbox mirrors. */
export interface ClearManualOptOutArgs {
  store: Pick<Store, 'optOuts' | 'crmLeads' | 'conversations'>;
  tenantId: string;
  xUserId: string;
  log?: OptOutLogger;
}

/**
 * After mirrors were set to `optedOut: false`, re-read the canonical `optOuts` row. If a STOP
 * was recorded in the meantime (between deleting the row and writing the mirrors), put the
 * CRM lead and the conversations back to `optedOut: true`. Returns the real opt-out state.
 *
 * Why a re-check instead of a transaction: `recordOptOut` writes the row first and the mirrors
 * after it. Our re-read happens after our own mirror write, so whichever order the two requests
 * interleave in, the last mirror write is `true` whenever the row exists.
 */
export async function restoreOptOutMirrorsIfStillOptedOut(args: ClearManualOptOutArgs): Promise<boolean> {
  const stillOptedOut = await args.store.optOuts.isOptedOut(args.tenantId, args.xUserId);
  if (!stillOptedOut) return false;
  try {
    await args.store.crmLeads.patchOne(args.tenantId, args.xUserId, { optedOut: true, actor: 'system' });
  } catch (err) {
    if (!(err instanceof StoreError && err.code === 'NOT_FOUND')) throw err;
  }
  await args.store.conversations.updateCounterpartyLeadState(args.tenantId, args.xUserId, { optedOut: true });
  args.log?.warn(
    { tenantId: args.tenantId, xUserId: args.xUserId },
    'opt-out was recorded while a manual opt-out was being cleared; kept the person opted out',
  );
  return true;
}

/**
 * Clear a manual opt-out in a safe order:
 * 1. delete the canonical `optOuts` row (`removeManual` throws FORBIDDEN for STOP replies,
 *    so nothing else is touched when the clear is not allowed);
 * 2. only then mirror `optedOut: false` onto the CRM lead (if any) and the inbox conversations;
 * 3. re-check the row and restore the mirrors if a STOP landed in between.
 */
export async function clearManualOptOut(
  args: ClearManualOptOutArgs,
): Promise<{ removed: boolean; optedOut: boolean }> {
  const removed = await args.store.optOuts.removeManual(args.tenantId, args.xUserId);
  try {
    await args.store.crmLeads.patchOne(args.tenantId, args.xUserId, { optedOut: false, actor: 'user' });
  } catch (err) {
    if (!(err instanceof StoreError && err.code === 'NOT_FOUND')) throw err;
  }
  await args.store.conversations.updateCounterpartyLeadState(args.tenantId, args.xUserId, { optedOut: false });
  const optedOut = await restoreOptOutMirrorsIfStillOptedOut(args);
  return { removed, optedOut };
}
