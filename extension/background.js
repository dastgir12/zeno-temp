// Keeps connected sessions fresh. When a target's login cookie (auth_token for
// X) changes because the user re-logged-in, push the new session to the backend
// so the account keeps working without a manual reconnect.
//
// We deliberately ignore ct0 / CSRF churn: it rotates on nearly every request
// and the server already persists its own rotations. Reacting to it would be a
// resync storm for no benefit.

import {
  TARGETS,
  resyncTarget,
  connectWithConfig,
  collectCookies,
  missingRequired,
  loadState,
  loadSettings,
} from './common.js';

// Messages from the console page via the content-script bridge. The sender is
// our own content script on a console origin (manifest matches), so we trust
// it, but the connect backend is derived from the SENDER's own origin, never
// anything the page passed, so a page can never make the extension ship cookies
// elsewhere. The page supplies only the API key.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || sender.id !== chrome.runtime.id || !sender.url) return undefined;
  const target = msg.target && TARGETS[msg.target] ? msg.target : 'x';

  // Is the user signed in to the target site in this browser? Lets the console
  // validate the X sign-in before offering Connect.
  if (msg.type === 'console-status') {
    (async () => {
      try {
        const cookies = await collectCookies(TARGETS[target]);
        const missing = missingRequired(cookies, TARGETS[target]);
        sendResponse({ ok: true, signedIn: missing.length === 0, missing });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message ?? String(err) });
      }
    })();
    return true;
  }

  if (msg.type === 'console-connect') {
    let baseUrl;
    try {
      baseUrl = new URL(sender.url).origin;
    } catch {
      sendResponse({ ok: false, error: 'Bad sender origin.' });
      return true;
    }
    (async () => {
      try {
        const { accountId, screenName } = await connectWithConfig(target, { baseUrl, apiKey: msg.apiKey });
        sendResponse({ ok: true, accountId, screenName });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message ?? String(err) });
      }
    })();
    return true; // response is sent asynchronously
  }

  return undefined;
});

function targetForCookie(change) {
  const domain = (change.cookie.domain || '').replace(/^\./, '').toLowerCase();
  for (const target of Object.values(TARGETS)) {
    if (!target.resyncPath) continue; // connect-only targets don't auto-resync
    if (change.cookie.name !== target.sessionCookie) continue;
    if (target.cookieDomains.some((d) => domain === d || domain.endsWith('.' + d))) return target;
  }
  return null;
}

chrome.cookies.onChanged.addListener(async (change) => {
  // A rotation is a set (removed with cause "overwrite", then re-added). Act on
  // the add so we read the value that's actually current.
  if (change.removed) return;
  const target = targetForCookie(change);
  if (!target) return;

  const state = await loadState();
  if (!state[target.key]?.accountId) return;
  const cfg = (await loadSettings())[target.key];
  if (!cfg.autoResync) return;

  try {
    await resyncTarget(target.key);
  } catch (err) {
    // Non-fatal: the popup's "Refresh now" and the server's own /verify remain
    // as fallbacks. Log for debugging via chrome://extensions service worker.
    console.warn(`[xeno] auto-resync of ${target.key} failed:`, err?.message ?? err);
  }
});
