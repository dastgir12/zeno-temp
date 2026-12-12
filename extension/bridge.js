// Bridges the Xeno console page and the extension so an operator connects an
// account with one click, no copy/paste. Injected ONLY on the console origins
// declared in manifest content_scripts.matches, so only our own page can talk
// to it. The page and this script exchange window.postMessages tagged __xeno;
// the actual cookie read and POST happen in the background service worker.

const TAG = 'xeno-console';
const ORIGIN = window.location.origin;

/** Let the page know the extension is here, so it can offer the one-click button. */
function announce() {
  window.postMessage({ __xeno: TAG, type: 'extension-ready' }, ORIGIN);
}

window.addEventListener('message', async (event) => {
  // Same-page, same-origin messages only; ignore anything else.
  if (event.source !== window || event.origin !== ORIGIN) return;
  const data = event.data;
  if (!data || data.__xeno !== TAG) return;

  if (data.type === 'ping') {
    announce();
    return;
  }

  if (data.type === 'status') {
    let response;
    try {
      response = await chrome.runtime.sendMessage({ type: 'console-status', target: data.target || 'x' });
    } catch (err) {
      response = { ok: false, error: err?.message ?? 'The extension is unavailable.' };
    }
    window.postMessage({ __xeno: TAG, type: 'status-result', requestId: data.requestId, ...response }, ORIGIN);
    return;
  }

  if (data.type === 'connect') {
    let response;
    try {
      // The background derives the backend from THIS page's origin (sender.url),
      // not from anything the page passes, so cookies can only reach here.
      response = await chrome.runtime.sendMessage({
        type: 'console-connect',
        target: data.target || 'x',
        apiKey: data.apiKey,
      });
    } catch (err) {
      response = { ok: false, error: err?.message ?? 'The extension is unavailable.' };
    }
    window.postMessage({ __xeno: TAG, type: 'connect-result', requestId: data.requestId, ...response }, ORIGIN);
  }
});

announce();
