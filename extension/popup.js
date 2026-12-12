import {
  TARGETS,
  loadSettings,
  saveSettings,
  loadState,
  connectTarget,
  resyncTarget,
} from './common.js';

const tpl = document.getElementById('target-tpl');
const host = document.getElementById('targets');

function setMsg(el, text, kind) {
  el.textContent = text;
  el.className = `msg ${kind ?? ''}`;
}

async function render() {
  const settings = await loadSettings();
  const state = await loadState();
  host.replaceChildren();

  for (const target of Object.values(TARGETS)) {
    const cfg = settings[target.key];
    const node = tpl.content.firstElementChild.cloneNode(true);
    const $ = (sel) => node.querySelector(sel);

    $('[data-label]').textContent = target.label;
    const base = $('[data-base]');
    const key = $('[data-key]');
    const path = $('[data-path]');
    const resync = $('[data-resync]');
    const status = $('[data-status]');
    const connectBtn = $('[data-connect]');
    const refreshBtn = $('[data-refresh]');
    const msg = $('[data-msg]');

    base.value = cfg.baseUrl;
    key.value = cfg.apiKey;
    path.value = cfg.connectPath || target.defaultConnectPath;

    // Auto-resync only exists where the backend supports it (X today).
    const resyncRow = $('[data-resync-row]');
    if (target.resyncPath) {
      resync.checked = cfg.autoResync;
    } else {
      resyncRow.hidden = true;
    }

    const connected = state[target.key]?.accountId;
    if (connected) {
      const name = state[target.key].screenName;
      status.textContent = name ? `Connected: @${name}` : 'Connected';
      status.classList.add('connected');
      connectBtn.textContent = 'Reconnect';
      refreshBtn.hidden = !target.resyncPath;
    }

    // Persist field edits as the user types.
    const persist = async () => {
      const next = await loadSettings();
      next[target.key] = {
        baseUrl: base.value.trim(),
        apiKey: key.value.trim(),
        connectPath: path.value.trim(),
        autoResync: target.resyncPath ? resync.checked : false,
      };
      await saveSettings(next);
    };
    for (const el of [base, key, path, resync]) el.addEventListener('change', persist);

    connectBtn.addEventListener('click', async () => {
      await persist();
      connectBtn.disabled = true;
      setMsg(msg, 'Collecting cookies…');
      try {
        const { screenName } = await connectTarget(target.key);
        setMsg(msg, screenName ? `Connected as @${screenName}.` : 'Connected.', 'ok');
        await render();
      } catch (err) {
        setMsg(msg, err.message ?? String(err), 'err');
        connectBtn.disabled = false;
      }
    });

    refreshBtn.addEventListener('click', async () => {
      refreshBtn.disabled = true;
      setMsg(msg, 'Refreshing session…');
      try {
        const res = await resyncTarget(target.key, { force: true });
        setMsg(msg, res.synced ? 'Session refreshed.' : `Nothing to refresh (${res.skipped}).`, res.synced ? 'ok' : '');
      } catch (err) {
        setMsg(msg, err.message ?? String(err), 'err');
      } finally {
        refreshBtn.disabled = false;
      }
    });

    host.appendChild(node);
  }
}

render();
