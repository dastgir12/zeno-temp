/* Xeno operator console. No build step; plain browser JavaScript. */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const state = {
    config: null,
    idToken: sessionStorage.getItem('xeno.idToken'),
    user: null,
    tenants: [],
    tenantId: sessionStorage.getItem('xeno.tenantId'),
    demoKey: sessionStorage.getItem('xeno.demoKey') || '',
    pendingLogin: null,
    pollers: {},
    followers: {}, // accountId -> scraped follower leads (eligible DM recipients)
    premium: {}, // accountId -> true | false | 'pending' | 'unknown'
    dmManual: false,
    hasAccounts: false,
    xSignedIn: false,
  };
  // Keep in step with ALL_SCOPES in packages/api/src/store/types.ts.
  const SCOPES = ['accounts', 'dm', 'inbox', 'follow', 'scrape', 'leads', 'post', 'keys', 'templates'];

  // ---------- helpers ----------

  function toast(message, isError = false) {
    const el = $('#toast');
    el.textContent = message;
    el.className = 'toast' + (isError ? ' error' : '');
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (el.hidden = true), isError ? 6000 : 3000);
  }

  function when(ms) {
    return ms ? new Date(ms).toLocaleString() : '';
  }

  async function consoleApi(path, options = {}) {
    const res = await fetch('/console/api' + path, {
      ...options,
      headers: {
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(state.idToken ? { authorization: 'Bearer ' + state.idToken } : {}),
        ...(options.headers || {}),
      },
    });
    if (res.status === 204) return null;
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error?.message || res.statusText);
      err.code = body.error?.code;
      err.status = res.status;
      throw err;
    }
    return body;
  }

  async function publicApi(path, options = {}) {
    if (!state.demoKey) throw new Error('Set a demo key first');
    const res = await fetch('/v1' + path, {
      ...options,
      headers: {
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        authorization: 'Bearer ' + state.demoKey,
        ...(options.headers || {}),
      },
    });
    if (res.status === 204) return { status: 204, body: null };
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error?.message || res.statusText);
      err.code = body.error?.code;
      err.status = res.status;
      throw err;
    }
    return { status: res.status, body };
  }

  function showView(name) {
    for (const v of ['signin', 'keys', 'demo']) $('#view-' + v).hidden = v !== name;
    $$('.navbtn').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    if (name === 'demo') {
      (async () => {
        if (state.demoKey && !(await validateDemoKey())) return; // invalid key was cleared
        refreshAccounts().catch(() => undefined);
        refreshJobs().catch(() => undefined);
        if ($('.tab.active')?.dataset.tab === 'extension') runExtensionSetup();
      })();
    }
  }

  function formData(form) {
    const out = {};
    for (const [k, v] of new FormData(form)) if (v !== '') out[k] = v;
    return out;
  }

  function showSecret(title, text, key) {
    $('#modal-title').textContent = title;
    $('#modal-text').textContent = text;
    $('#modal-secret').textContent = key;
    $('#modal').hidden = false;
    $('#modal-copy').onclick = () => navigator.clipboard.writeText(key).then(() => toast('Copied'));
    $('#modal-demo').onclick = () => {
      setDemoKey(key);
      $('#modal').hidden = true;
      showView('demo');
      checkDemoKey();
    };
  }
  $('#modal-close').onclick = () => ($('#modal').hidden = true);

  // ---------- sign in ----------

  // Bind an event handler only if the element exists, so a stale or partial
  // page (missing an element this script expects) can never abort the whole
  // script and take sign-in down with it.
  function on(sel, event, handler) {
    const el = $(sel);
    if (el) el[event] = handler;
    return el;
  }

  // Never leave a silent blank card: show what went wrong and offer a retry.
  function showSigninError(message) {
    const err = $('#signin-error');
    if (err) {
      err.textContent = message;
      err.hidden = false;
    }
    const retry = $('#signin-retry');
    if (retry) retry.hidden = false;
  }
  on('#signin-retry', 'onclick', () => location.reload());

  // Render Google's button once its script is present; bound the wait so a
  // blocked or slow accounts.google.com surfaces a message instead of spinning
  // forever on an empty box.
  function initGoogleButton() {
    const deadline = Date.now() + 8000;
    const tryInit = () => {
      if (window.google?.accounts?.id) {
        try {
          window.google.accounts.id.initialize({
            client_id: state.config.clientId,
            hd: state.config.allowedDomain,
            callback: (resp) => signedIn(resp.credential),
            auto_select: true,
          });
          window.google.accounts.id.renderButton($('#gsi-button'), { theme: 'outline', size: 'large', width: 280 });
        } catch (err) {
          showSigninError('Google Sign-In failed to start: ' + (err?.message || err) + '. Retry, or check that accounts.google.com is not blocked.');
        }
        return;
      }
      if (Date.now() > deadline) {
        showSigninError('Google Sign-In did not load. An ad blocker, privacy extension, or the network may be blocking accounts.google.com. Retry, or try a different browser profile or Incognito.');
        return;
      }
      setTimeout(tryInit, 150);
    };
    tryInit();
  }

  async function boot() {
    try {
      const res = await fetch('/console/api/config');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.config = await res.json();
    } catch (err) {
      showSigninError('Could not load sign-in configuration from the server (' + (err?.message || err) + '). Check your connection, then Retry.');
      return;
    }
    $('#signin-domain').textContent = 'Use your ' + state.config.allowedDomain + ' Google account.';
    if (state.config.devUser) {
      const b = $('#dev-signin');
      b.hidden = false;
      b.textContent = 'Sign in as ' + state.config.devUser + ' (dev)';
      b.onclick = () => signedIn('dev');
    }
    if (!state.config.configured && !state.config.devUser) {
      $('#signin-unconfigured').hidden = false;
    }
    if (state.config.configured) {
      initGoogleButton();
    }
    if (state.idToken) {
      try {
        await signedIn(state.idToken, true);
      } catch {
        signOut(false);
      }
    }
  }

  async function signedIn(token, silent = false) {
    state.idToken = token;
    sessionStorage.setItem('xeno.idToken', token);
    try {
      state.user = await consoleApi('/me');
    } catch (err) {
      state.idToken = null;
      sessionStorage.removeItem('xeno.idToken');
      if (!silent) {
        $('#signin-error').textContent = err.message;
        $('#signin-error').hidden = false;
      }
      throw err;
    }
    $('#who-email').textContent = state.user.email;
    $('#who').hidden = false;
    $('#nav').hidden = false;
    showView('keys');
    await loadTenants();
    // If we reloaded from the extension setup's "reload and check", return there.
    let resume = false;
    try {
      resume = sessionStorage.getItem('xeno.resumeExt') === '1';
      if (resume) sessionStorage.removeItem('xeno.resumeExt');
    } catch {
      /* ignore */
    }
    if (resume) showView('demo');
  }

  function signOut(reload = true) {
    sessionStorage.removeItem('xeno.idToken');
    state.idToken = null;
    state.user = null;
    if (reload) location.reload();
  }
  $('#signout').onclick = () => signOut();
  $$('.navbtn').forEach((b) => (b.onclick = () => showView(b.dataset.view)));

  // ---------- tenants and keys ----------

  async function loadTenants() {
    const { tenants } = await consoleApi('/tenants');
    state.tenants = tenants;
    const sel = $('#tenant-select');
    sel.innerHTML = tenants.map((t) => `<option value="${t.id}">${escape(t.name)} (${t.plan})</option>`).join('');
    if (!tenants.some((t) => t.id === state.tenantId)) state.tenantId = tenants[0]?.id || null;
    if (state.tenantId) sel.value = state.tenantId;
    await selectTenant(state.tenantId);
  }

  async function selectTenant(id) {
    state.tenantId = id;
    if (id) sessionStorage.setItem('xeno.tenantId', id);
    const t = state.tenants.find((x) => x.id === id);
    $('#keys-tenant-name').textContent = t ? t.name : '…';
    $('#tenant-meta').innerHTML = t
      ? `Status <span class="pill ${t.status === 'active' ? 'ok' : 'bad'}">${t.status}</span>
         · ${t.limits.accounts} accounts · ${t.limits.dmPerAccountPerDay} DMs/account/day · ${t.limits.followPerAccountPerDay} follows/account/day · ${t.limits.scrapePerAccountPerDay} leads/account/day
         · id <code>${t.id}</code>
         <button class="link" id="tenant-toggle">${t.status === 'active' ? 'Suspend' : 'Reactivate'}</button>`
      : '';
    const toggle = $('#tenant-toggle');
    if (toggle) {
      toggle.onclick = async () => {
        await consoleApi('/tenants/' + id, { method: 'PATCH', body: JSON.stringify({ status: t.status === 'active' ? 'suspended' : 'active' }) });
        await loadTenants();
      };
    }
    await loadKeys();
  }
  $('#tenant-select').onchange = (e) => selectTenant(e.target.value);
  $('#tenant-refresh').onclick = () => loadTenants().catch((e) => toast(e.message, true));

  $('#tenant-create').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const t = await consoleApi('/tenants', { method: 'POST', body: JSON.stringify(formData(e.target)) });
      e.target.reset();
      state.tenantId = t.id;
      await loadTenants();
      toast('Tenant created');
    } catch (err) {
      toast(err.message, true);
    }
  };

  $('#scope-boxes').innerHTML = SCOPES.map(
    (s) => `<label><input type="checkbox" name="scopes" value="${s}" checked> ${s}</label>`,
  ).join('');

  async function loadKeys() {
    const tbody = $('#keys-table tbody');
    if (!state.tenantId) return (tbody.innerHTML = '');
    const { keys } = await consoleApi('/tenants/' + state.tenantId + '/keys');
    // Revoked keys are dead; they only add noise, so they are never shown.
    const live = keys.filter((k) => !k.revokedAt);
    tbody.innerHTML = live.length
      ? live
          .map(
            (k) => `<tr>
          <td><code>${k.prefix}…</code></td>
          <td>${escape(k.label)}</td>
          <td>${k.scopes.join(', ')}</td>
          <td>${when(k.createdAt)}</td>
          <td>${k.lastUsedAt ? when(k.lastUsedAt) : '<span class="muted">never</span>'}</td>
          <td class="actions">
            <button class="btn small ghost" data-rotate="${k.id}">Rotate</button>
            <button class="btn small danger" data-revoke="${k.id}">Revoke</button>
          </td>
        </tr>`,
          )
          .join('')
      : '<tr><td colspan="6" class="muted">No active keys. Create one above.</td></tr>';
    $$('[data-rotate]', tbody).forEach((b) => (b.onclick = () => rotateKey(b.dataset.rotate)));
    $$('[data-revoke]', tbody).forEach((b) => (b.onclick = () => revokeKey(b.dataset.revoke)));
  }

  $('#key-create').onsubmit = async (e) => {
    e.preventDefault();
    const scopes = $$('input[name=scopes]:checked', e.target).map((i) => i.value);
    if (scopes.length === 0) return toast('Pick at least one scope', true);
    const label = e.target.label.value.trim();
    try {
      const created = await consoleApi('/tenants/' + state.tenantId + '/keys', {
        method: 'POST',
        body: JSON.stringify({ label, scopes }),
      });
      e.target.label.value = '';
      await loadKeys();
      showSecret('New API key', `Key "${label || created.record.prefix}" for this tenant.`, created.key);
    } catch (err) {
      toast(err.message, true);
    }
  };

  async function rotateKey(keyId) {
    if (!confirm('Rotate this key? A new key is issued now and the old one stops working immediately.')) return;
    try {
      const rotated = await consoleApi(`/tenants/${state.tenantId}/keys/${keyId}/rotate`, { method: 'POST' });
      await loadKeys();
      showSecret('Rotated API key', 'Replace the old key with this one wherever it is used.', rotated.key);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function revokeKey(keyId) {
    if (!confirm('Revoke this key? Anything using it will get 401 from now on.')) return;
    try {
      await consoleApi(`/tenants/${state.tenantId}/keys/${keyId}`, { method: 'DELETE' });
      await loadKeys();
      toast('Key revoked');
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ---------- demo ----------

  // Progressive disclosure: nothing below the demo key shows until a key is set,
  // and the account-dependent panels stay hidden until an account is connected.
  function updateGating() {
    const hasKey = !!state.demoKey;
    const hasAccounts = hasKey && !!state.hasAccounts;
    $$('.gate-key').forEach((el) => (el.hidden = !hasKey));
    $$('.gate-account').forEach((el) => (el.hidden = !hasAccounts));
    const hint = $('#demo-hint');
    if (hint) {
      if (!hasKey) {
        hint.textContent = 'Enter your API key above and click Check to begin.';
        hint.hidden = false;
      } else if (!hasAccounts) {
        hint.textContent = 'Connect an X account below to unlock sending DMs, reading the inbox, scraping leads, posting and jobs.';
        hint.hidden = false;
      } else {
        hint.hidden = true;
      }
    }
  }

  function setDemoKey(key) {
    state.demoKey = key.trim();
    sessionStorage.setItem('xeno.demoKey', state.demoKey);
    $('#demo-key').value = state.demoKey;
    state.hasAccounts = false; // unknown until re-checked against the new key
    fillExtensionPanel();
    updateGating();
  }
  $('#demo-key').value = state.demoKey;
  fillExtensionPanel();
  updateGating();
  $('#demo-key').onchange = (e) => setDemoKey(e.target.value);

  function clearDemoKey() {
    state.demoKey = '';
    state.accounts = [];
    state.hasAccounts = false;
    try {
      sessionStorage.removeItem('xeno.demoKey');
    } catch {
      /* ignore */
    }
    $('#demo-key').value = '';
    updateGating();
  }

  // Confirm the key still works. A revoked or wrong key is cleared along with
  // every panel that depended on it.
  async function validateDemoKey() {
    if (!state.demoKey) {
      $('#demo-me').textContent = '';
      return false;
    }
    try {
      const { body } = await publicApi('/me');
      $('#demo-me').innerHTML = `<span class="ok">Valid</span> · ${escape(body.tenant.name)} (${body.tenant.plan}) · ${body.accounts} account(s)`;
      return true;
    } catch (err) {
      if (err.status === 401) {
        clearDemoKey();
        $('#demo-me').innerHTML = '<span class="error">That API key is no longer valid (revoked or wrong). It has been cleared.</span>';
      } else {
        $('#demo-me').innerHTML = `<span class="error">${escape(err.message)}</span>`;
      }
      return false;
    }
  }

  async function checkDemoKey() {
    setDemoKey($('#demo-key').value);
    if (await validateDemoKey()) {
      await refreshAccounts();
      await refreshJobs();
    }
  }
  $('#demo-key-check').onclick = checkDemoKey;

  $$('.tab').forEach((t) => {
    t.onclick = () => {
      $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
      $('#extension-panel').hidden = t.dataset.tab !== 'extension';
      $('#login-form').hidden = t.dataset.tab !== 'login';
      $('#cookies-form').hidden = t.dataset.tab !== 'cookies';
      $('#challenge-form').hidden = true;
      if (t.dataset.tab === 'extension') runExtensionSetup();
    };
  });

  // ---------- connect via the extension ----------
  // The extension does the same POST /v1/accounts the paste tab does; the
  // console just hands it the backend URL and API key, then watches for the
  // account to appear. (extWatch is declared at the top; see the note there.)

  // The connector extension injects a content-script bridge on this origin.
  // Guided setup detects it, confirms the X sign-in, then connects, each step
  // self-checking with a status badge.
  const XBRIDGE = 'xeno-console';
  let extReqId = 0;
  const extPending = new Map();
  let extReadyWaiters = [];

  // Fill the manual-fallback fields inside the Advanced disclosure.
  function fillExtensionPanel() {
    const url = $('#ext-url');
    const key = $('#ext-key');
    if (url) url.value = window.location.origin;
    if (key) key.value = state.demoKey || '';
  }

  function setBadge(step, kind) {
    // kind: pending | checking | done | action
    const badge = $('#badge-' + step);
    const detail = $('#detail-' + step);
    const li = $('#step-' + step);
    if (badge) {
      badge.textContent = kind === 'done' ? '✓' : kind === 'action' ? '!' : kind === 'checking' ? '…' : '';
      badge.className = 'cl-badge ' + kind;
    }
    if (li) li.classList.toggle('active', kind === 'action');
    if (detail) detail.hidden = kind !== 'action';
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const d = event.data;
    if (!d || d.__xeno !== XBRIDGE) return;
    if (d.type === 'extension-ready') {
      state.extensionPresent = true;
      const waiters = extReadyWaiters;
      extReadyWaiters = [];
      waiters.forEach((fn) => fn(true));
    } else if (d.type === 'status-result' || d.type === 'connect-result') {
      const cb = extPending.get(d.requestId);
      if (cb) {
        extPending.delete(d.requestId);
        cb(d);
      }
    }
  });

  function pingExtension(timeoutMs = 1500) {
    if (state.extensionPresent) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (!done) {
          done = true;
          resolve(v);
        }
      };
      extReadyWaiters.push(finish);
      window.postMessage({ __xeno: XBRIDGE, type: 'ping' }, window.location.origin);
      setTimeout(() => finish(false), timeoutMs);
    });
  }

  function extRequest(type, payload, timeoutMs) {
    return new Promise((resolve) => {
      const requestId = ++extReqId;
      extPending.set(requestId, resolve);
      window.postMessage({ __xeno: XBRIDGE, type, requestId, ...payload }, window.location.origin);
      setTimeout(() => {
        if (extPending.has(requestId)) {
          extPending.delete(requestId);
          resolve({ ok: false, error: 'The extension did not respond.' });
        }
      }, timeoutMs);
    });
  }

  const extConnect = (apiKey) => extRequest('connect', { target: 'x', apiKey }, 60000);
  const extStatus = () => extRequest('status', { target: 'x' }, 8000);

  function applyExtensionInstallConfig() {
    const store = $('#ext-store');
    const dev = $('#ext-devsteps');
    if (!store || !dev) return;
    const url = state.config && state.config.extensionInstallUrl;
    if (url) {
      store.href = url;
      store.hidden = false;
      dev.hidden = true;
    } else {
      store.hidden = true;
      dev.hidden = false;
    }
  }

  // Detect the extension, then the X sign-in, then enable Connect.
  async function runExtensionSetup() {
    if (!$('#step-install')) return; // panel absent (stale page)
    fillExtensionPanel();
    applyExtensionInstallConfig();
    setBadge('install', 'checking');
    setBadge('signin', 'pending');
    setBadge('connect', 'pending');

    if (!(await pingExtension())) {
      setBadge('install', 'action');
      return;
    }
    setBadge('install', 'done');
    await checkXSignin();
  }

  // The connect step reflects reality, not a past click: done only when an
  // account actually exists, ready to connect when signed in, else pending.
  function renderConnectStep() {
    if (!$('#step-connect')) return;
    if (state.hasAccounts) setBadge('connect', 'done');
    else if (state.extensionPresent && state.xSignedIn) setBadge('connect', 'action');
    else setBadge('connect', 'pending');
  }

  async function checkXSignin() {
    setBadge('signin', 'checking');
    const r = await extStatus();
    state.xSignedIn = !!(r.ok && r.signedIn);
    if (state.xSignedIn) {
      setBadge('signin', 'done');
      const cs = $('#ext-connect-status');
      if (cs) cs.textContent = '';
    } else {
      setBadge('signin', 'action');
    }
    renderConnectStep();
  }

  on('#ext-recheck-install', 'onclick', () => {
    // A content script injects only on a fresh load, so reload to detect it.
    try {
      sessionStorage.setItem('xeno.resumeExt', '1');
    } catch {
      /* private mode; the reload still re-detects */
    }
    location.reload();
  });
  on('#ext-recheck-signin', 'onclick', () => checkXSignin());

  on('#ext-connect', 'onclick', async () => {
    const status = $('#ext-connect-status');
    if (!state.demoKey) {
      if (status) status.innerHTML = '<span class="error">Enter your API key in the Demo key box above first.</span>';
      return;
    }
    const btn = $('#ext-connect');
    if (btn) btn.disabled = true;
    if (status) status.textContent = 'Collecting your X session and connecting…';
    const r = await extConnect(state.demoKey);
    if (btn) btn.disabled = false;
    if (r.ok) {
      setBadge('connect', 'done');
      if (status) status.innerHTML = `<span class="ok">Connected @${escape(r.screenName)}</span>`;
      refreshAccounts().catch(() => undefined);
    } else if (status) {
      status.innerHTML = `<span class="error">${escape(r.error || 'Connect failed')}</span>`;
    }
  });

  $$('[data-copy]').forEach((b) => {
    b.onclick = () => {
      const el = $('#' + b.dataset.copy);
      if (el && el.value) navigator.clipboard.writeText(el.value).then(() => toast('Copied'));
    };
  });
  // Copy a literal string (e.g. chrome://extensions, which a page cannot open).
  $$('[data-copy-text]').forEach((b) => {
    b.onclick = () => navigator.clipboard.writeText(b.dataset.copyText).then(() => toast('Copied'));
  });

  function connectOutcome(res) {
    if (res.status === 202) {
      state.pendingLogin = res.body;
      $('#login-form').hidden = true;
      $('#challenge-form').hidden = false;
      $('#challenge-prompt').textContent = `X asks: ${res.body.prompt} (${res.body.state.replace('_', ' ')})`;
      $('#connect-result').textContent = `Pending login ${res.body.loginId}, expires ${when(res.body.expiresAt)}`;
      return;
    }
    state.pendingLogin = null;
    $('#challenge-form').hidden = true;
    $('#login-form').hidden = false;
    $('#connect-result').innerHTML = `<span class="ok">Connected @${escape(res.body.screenName)}</span> (account ${res.body.id})`;
    refreshAccounts().catch(() => undefined);
  }

  $('#login-form').onsubmit = async (e) => {
    e.preventDefault();
    $('#connect-result').textContent = 'Logging in through X…';
    try {
      connectOutcome(await publicApi('/accounts/login', { method: 'POST', body: JSON.stringify(formData(e.target)) }));
    } catch (err) {
      $('#connect-result').innerHTML = `<span class="error">${escape(err.code || '')} ${escape(err.message)}</span>`;
    }
  };

  $('#challenge-form').onsubmit = async (e) => {
    e.preventDefault();
    const answer = e.target.answer.value.trim();
    const payload = state.pendingLogin.expects === 'identifier' ? { identifier: answer } : { code: answer };
    $('#connect-result').textContent = 'Answering…';
    try {
      connectOutcome(await publicApi('/accounts/login/' + state.pendingLogin.loginId, { method: 'POST', body: JSON.stringify(payload) }));
      e.target.reset();
    } catch (err) {
      $('#connect-result').innerHTML = `<span class="error">${escape(err.code || '')} ${escape(err.message)}</span>`;
      if (err.code !== 'LOGIN_BAD_CODE') {
        $('#challenge-form').hidden = true;
        $('#login-form').hidden = false;
      }
    }
  };

  // The server accepts the raw Cookie header or the Cookie-Editor export as
  // pasted and picks out what it needs; nothing is parsed here.
  $('#cookies-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = formData(e.target);
    if (!fd.cookies) {
      $('#connect-result').innerHTML = '<span class="error">Paste your x.com cookies first.</span>';
      return;
    }
    $('#connect-result').textContent = 'Importing cookies and checking the session with X…';
    try {
      connectOutcome(await publicApi('/accounts', { method: 'POST', body: JSON.stringify({ cookies: fd.cookies, ...(fd.country ? { country: fd.country } : {}), ...(fd.timezone ? { timezone: fd.timezone } : {}) }) }));
      e.target.reset();
    } catch (err) {
      $('#connect-result').innerHTML = `<span class="error">${escape(err.code || '')} ${escape(err.message)}</span>`;
    }
  };

  async function refreshAccounts() {
    if (!state.demoKey) {
      state.hasAccounts = false;
      state.accounts = [];
      updateGating();
      renderConnectStep();
      return;
    }
    const { body } = await publicApi('/accounts');
    const hadAccounts = state.hasAccounts;
    state.accounts = body.accounts;
    state.hasAccounts = body.accounts.length > 0;
    updateGating();
    const tbody = $('#accounts-table tbody');
    tbody.innerHTML = body.accounts
      .map(
        (a) => `<tr>
          <td>@${escape(a.screenName)}</td>
          <td><span class="pill ${a.status === 'active' ? 'ok' : 'bad'}">${a.status}</span>${a.lastError ? ` <span class="muted">${escape(a.lastError)}</span>` : ''}</td>
          <td>${a.country ? escape(a.country) : '<span class="muted">any</span>'}</td>
          <td title="${escape(a.timezone)} (${a.timezoneSource})">${a.sendWindow.start === a.sendWindow.end ? 'any time' : escape(a.sendWindow.start + '–' + a.sendWindow.end)} <span class="muted">${escape(a.timezone.replace(/_/g, ' '))}</span></td>
          <td>${a.usageToday.dm} / ${a.limits.dmPerDay}</td>
          <td class="actions"><button class="btn small ghost" data-verify="${a.id}">Verify</button> <button class="btn small danger" data-disconnect="${a.id}">Disconnect</button></td>
        </tr>`,
      )
      .join('');
    $$('[data-verify]', tbody).forEach((b) => (b.onclick = () => publicApi(`/accounts/${b.dataset.verify}/verify`, { method: 'POST' }).then(refreshAccounts).catch((e) => toast(e.message, true))));
    $$('[data-disconnect]', tbody).forEach((b) => (b.onclick = () => confirm('Disconnect this account?') && publicApi(`/accounts/${b.dataset.disconnect}`, { method: 'DELETE' }).then(refreshAccounts).catch((e) => toast(e.message, true))));
    const options = body.accounts.map((a) => `<option value="${a.id}">@${escape(a.screenName)} (${a.status})</option>`).join('');
    $$('.account-select').forEach((s) => (s.innerHTML = options || '<option value="">no accounts</option>'));
    updatePostGating();
    renderDmRecipients();
    detectPremium(dmAccountId());
    // Keep the extension checklist honest. Reflect whether an account exists,
    // and when the account set changes (e.g. all disconnected) re-run the whole
    // setup so it re-verifies rather than assuming a stale "connected/signed in"
    // state.
    renderConnectStep();
    if (state.hasAccounts !== hadAccounts && $('#step-install')) runExtensionSetup();
  }
  $('#accounts-refresh').onclick = () => refreshAccounts().catch((e) => toast(e.message, true));

  function pollJob(id, target, onDone) {
    clearInterval(state.pollers[target]);
    const render = (job) => {
      $(target).textContent = JSON.stringify(job, null, 2);
      if (job.status === 'succeeded' || job.status === 'failed') {
        clearInterval(state.pollers[target]);
        onDone?.(job);
      }
    };
    const tick = () => publicApi('/jobs/' + id).then(({ body }) => render(body)).catch((e) => toast(e.message, true));
    tick();
    state.pollers[target] = setInterval(tick, 4000);
  }

  // A non-Premium account can only DM people who follow it, so the recipient is
  // a dropdown built from that account's own followers (scraped once, cached).
  // This stops the operator DMing someone who cannot receive it. A manual entry
  // stays available for Premium senders or followers beyond the scraped page.
  function dmAccountId() {
    return $('#dm-form [name=accountId]')?.value || '';
  }

  // A Premium (verified) account can DM anyone who accepts message requests, not
  // just its own followers, so we detect it and, when Premium, let the operator
  // build the recipient list from any account's followers.
  function updateDmPremiumUi() {
    const note = $('#dm-premium-note');
    const sourceRow = $('#dm-source-row');
    if (!note || !sourceRow) return;
    const p = state.premium[dmAccountId()];
    if (p === true) {
      note.innerHTML = '<span class="ok">Premium account</span> — it can DM anyone who accepts message requests, not only its followers.';
      note.hidden = false;
      sourceRow.hidden = false;
    } else if (p === false) {
      note.textContent = 'Free account — it can only DM people who follow it.';
      note.hidden = false;
      sourceRow.hidden = true;
    } else if (p === 'pending') {
      note.textContent = 'Checking whether this account is Premium…';
      note.hidden = false;
      sourceRow.hidden = true;
    } else {
      note.hidden = true;
      sourceRow.hidden = true;
    }
  }

  async function detectPremium(accountId) {
    if (!accountId) return;
    const cur = state.premium[accountId];
    if (cur === true || cur === false || cur === 'pending') return updateDmPremiumUi();
    const acc = (state.accounts || []).find((a) => a.id === accountId);
    if (!acc) return;
    state.premium[accountId] = 'pending';
    if (dmAccountId() === accountId) updateDmPremiumUi();
    try {
      const { body } = await publicApi(`/accounts/${accountId}/users/${encodeURIComponent(acc.screenName)}`);
      state.premium[accountId] = !!body.isVerified;
    } catch {
      state.premium[accountId] = 'unknown';
    }
    if (dmAccountId() === accountId) updateDmPremiumUi();
  }

  function renderDmRecipients() {
    const sel = $('#dm-recipient');
    if (!sel) return;
    const leads = state.followers[dmAccountId()];
    if (!leads) {
      sel.innerHTML = '<option value="">Load followers, then choose a recipient…</option>';
    } else if (!leads.length) {
      sel.innerHTML = '<option value="">No one follows this account yet</option>';
    } else {
      sel.innerHTML = leads
        .map((l) => {
          const closed = l.canDm === false;
          const name = l.displayName ? ' · ' + escape(l.displayName) : '';
          return `<option value="${escape(l.username)}"${closed ? ' disabled' : ''}>@${escape(l.username)}${name}${closed ? ' — DMs closed' : ''}</option>`;
        })
        .join('');
    }
  }

  async function loadDmFollowers() {
    const accountId = dmAccountId();
    const status = $('#dm-rcpt-status');
    const acc = (state.accounts || []).find((a) => a.id === accountId);
    if (!acc || !status) return;
    const btn = $('#dm-load-followers');
    if (btn) btn.disabled = true;
    // Premium accounts may list any account's followers; free ones only their own.
    const premium = state.premium[accountId] === true;
    const src = premium ? ($('#dm-source')?.value || '').trim().replace(/^@/, '') : '';
    const target = src || acc.screenName;
    status.textContent = `Finding people who follow @${target}…`;
    try {
      const { body } = await publicApi(`/accounts/${accountId}/scrapes`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'followers', target, maxLeads: 200 }),
      });
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const { body: job } = await publicApi('/jobs/' + body.id);
        if (job.status === 'failed') {
          status.innerHTML = `<span class="error">Could not load followers: ${escape(job.error?.message || 'failed')}</span>`;
          return;
        }
        if (job.status === 'succeeded') {
          const { body: page } = await publicApi(`/scrapes/${body.id}/leads?limit=200`);
          state.followers[accountId] = page.leads;
          renderDmRecipients();
          const usable = page.leads.filter((l) => l.canDm !== false).length;
          status.textContent = page.leads.length
            ? `${usable} of ${page.leads.length} follower(s) can receive a DM. Pick one above.`
            : 'No one follows this account yet, so it has no one it can message. They must follow it first, or use "type a handle manually".';
          return;
        }
      }
      status.textContent = 'Still scraping — check the Jobs panel, then Load again.';
    } catch (err) {
      status.innerHTML = `<span class="error">${escape(err.code || '')} ${escape(err.message)}</span>`;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function setDmMode(manual) {
    state.dmManual = manual;
    $('#dm-followers-row').hidden = manual;
    $('#dm-recipient').hidden = manual;
    $('#dm-recipient-manual').hidden = !manual;
    $('#dm-manual-toggle').textContent = manual ? 'Choose from followers instead' : 'Type a handle manually instead';
    if (manual) $('#dm-source-row').hidden = true;
    else updateDmPremiumUi(); // may re-show the source row for a Premium account
  }

  on('#dm-load-followers', 'onclick', loadDmFollowers);
  on('#dm-manual-toggle', 'onclick', () => setDmMode(!state.dmManual));
  on('#dm-form [name=accountId]', 'onchange', () => {
    renderDmRecipients();
    detectPremium(dmAccountId());
    const s = $('#dm-rcpt-status');
    if (s) s.textContent = '';
  });

  $('#dm-form').onsubmit = async (e) => {
    e.preventDefault();
    const d = formData(e.target);
    const recipient = state.dmManual ? $('#dm-recipient-manual').value.trim() : $('#dm-recipient').value;
    if (!recipient) {
      $('#dm-job').textContent = 'Choose a recipient (Load who can receive a DM), or type a handle manually.';
      return;
    }
    if (!d.text || !d.text.trim()) {
      $('#dm-job').textContent = 'Enter a message.';
      return;
    }
    try {
      const { body } = await publicApi(`/accounts/${d.accountId}/dms`, { method: 'POST', body: JSON.stringify({ recipient, text: d.text }) });
      pollJob(body.id, '#dm-job', refreshJobs);
    } catch (err) {
      $('#dm-job').textContent = `${err.code || ''} ${err.message}`;
    }
  };

  // Posting uses the official API, so the compose box only opens once the
  // selected account has an OAuth grant on file (canPost); until then we show
  // the authorize prompt.
  function updatePostGating() {
    const sel = $('#tweet-form [name=accountId]');
    const compose = $('#tweet-compose');
    const note = $('#tweet-authnote');
    if (!sel || !compose) return;
    const acc = (state.accounts || []).find((a) => a.id === sel.value);
    const authorized = !!(acc && acc.canPost);
    compose.hidden = !authorized;
    if (note) {
      note.hidden = authorized;
      if (!authorized) {
        note.innerHTML = 'This account has not authorized posting yet. Click <b>Connect for posting</b>, approve on X, then Refresh accounts.';
      }
    }
  }
  on('#tweet-form [name=accountId]', 'onchange', updatePostGating);

  $('#tweet-authorize').onclick = async () => {
    const accountId = $('#tweet-form [name=accountId]').value;
    try {
      const { body } = await publicApi('/oauth/x/authorize-url', { method: 'POST', body: JSON.stringify(accountId ? { accountId } : {}) });
      window.open(body.url, '_blank', 'noopener');
      toast('Approve access in the new tab, then click Refresh on Accounts.');
    } catch (err) {
      $('#tweet-job').textContent = `${err.code || ''} ${err.message}`;
    }
  };

  $('#tweet-form').onsubmit = async (e) => {
    e.preventDefault();
    const d = formData(e.target);
    if (!d.text || !d.text.trim()) {
      $('#tweet-job').textContent = 'Enter some text to post.';
      return;
    }
    const payload = { text: d.text };
    if (d.scheduledAt) {
      const ms = Date.parse(d.scheduledAt);
      if (Number.isFinite(ms)) payload.scheduledAt = ms;
    }
    try {
      const { body } = await publicApi(`/accounts/${d.accountId}/tweets`, { method: 'POST', body: JSON.stringify(payload) });
      pollJob(body.id, '#tweet-job', refreshJobs);
    } catch (err) {
      $('#tweet-job').textContent = `${err.code || ''} ${err.message}`;
    }
  };

  $('#inbox-form').onsubmit = async (e) => {
    e.preventDefault();
    const d = formData(e.target);
    $('#inbox-list').textContent = 'Loading…';
    try {
      const { body } = await publicApi(`/accounts/${d.accountId}/inbox?kind=${d.kind}&count=50`);
      $('#inbox-list').innerHTML = body.conversations.length
        ? body.conversations
            .map(
              (c) => `<div class="conv">
                <div class="from">${c.participants.map((p) => '@' + escape(p.screenName || p.userId)).join(', ')}
                  ${c.isUnread ? `<span class="pill bad">${c.unreadCount} unread</span>` : ''}</div>
                <div class="msg">${c.lastMessage ? escape(c.lastMessage.text) + ' · ' + when(c.lastMessage.createdAt) : '<i>no messages in window</i>'}</div>
              </div>`,
            )
            .join('')
        : '<span class="muted">No conversations.</span>';
    } catch (err) {
      $('#inbox-list').innerHTML = `<span class="error">${escape(err.code || '')} ${escape(err.message)}</span>`;
    }
  };

  $('#scrape-form').onsubmit = async (e) => {
    e.preventDefault();
    const d = formData(e.target);
    $('#leads-wrap').hidden = true;
    try {
      const { body } = await publicApi(`/accounts/${d.accountId}/scrapes`, {
        method: 'POST',
        body: JSON.stringify({ kind: d.kind, target: d.target, maxLeads: Number(d.maxLeads || 50) }),
      });
      pollJob(body.id, '#scrape-job', async (job) => {
        refreshJobs();
        const { body: page } = await publicApi(`/scrapes/${job.id}/leads?limit=200`);
        $('#leads-table tbody').innerHTML = page.leads
          .map((l) => `<tr><td>@${escape(l.username)}</td><td>${escape(l.displayName)}</td><td>${l.followerCount}</td><td>${l.canDm === null ? '?' : l.canDm ? 'yes' : 'no'}</td></tr>`)
          .join('');
        $('#leads-wrap').hidden = page.leads.length === 0;
      });
    } catch (err) {
      $('#scrape-job').textContent = `${err.code || ''} ${err.message}`;
    }
  };

  async function refreshJobs() {
    if (!state.demoKey) return;
    try {
      const { body } = await publicApi('/jobs?limit=30');
      $('#jobs-table tbody').innerHTML = body.jobs
        .map(
          (j) => `<tr>
            <td>${j.type}</td><td><code>${j.accountId.slice(0, 8)}</code></td>
            <td><span class="pill ${j.status === 'succeeded' ? 'ok' : j.status === 'failed' ? 'bad' : ''}">${j.status}</span></td>
            <td>${j.attempts}</td><td>${when(j.createdAt)}</td>
            <td class="meta">${j.error ? escape(j.error.code + ': ' + j.error.message) : j.result ? escape(JSON.stringify(j.result)) : ''}</td>
            <td class="actions">${j.status === 'pending' ? `<button class="btn small danger" data-cancel="${j.id}">Cancel</button>` : ''}</td>
          </tr>`,
        )
        .join('');
      $$('[data-cancel]').forEach((b) => (b.onclick = () => publicApi('/jobs/' + b.dataset.cancel, { method: 'DELETE' }).then(refreshJobs).catch((e) => toast(e.message, true))));
    } catch (err) {
      toast(err.message, true);
    }
  }
  $('#jobs-refresh').onclick = refreshJobs;
  on('#jobs-panel', 'ontoggle', () => {
    if ($('#jobs-panel')?.open) refreshJobs().catch(() => undefined);
  });

  function escape(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  boot().catch((err) => {
    showSigninError((err && err.message) ? err.message : 'Something went wrong loading the console. Retry.');
  });
})();
