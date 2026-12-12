# Xeno Account Connector (browser extension)

A Manifest V3 extension that lets a customer connect their **own** signed-in
account to a Xeno backend by collecting the session cookies the backend already
accepts, instead of hand-copying them out of Cookie-Editor / DevTools.

It is a convenience wrapper over the existing connect flow. The server contract
is unchanged: it still receives a `{ cookies: [...] }` array on
`POST /v1/accounts` and picks out `auth_token` / `ct0` / `twid` itself.

## What it does / does not do

- Reads cookies **only** for the sites listed in the manifest, and **only** when
  the user clicks *Connect* / *Refresh now* or when the login cookie rotates.
- Sends them **only** to the backend URL the user enters (granted per-origin at
  runtime via `optional_host_permissions`).
- Does **not** collect device/browser fingerprints, canvas/WebGL, fonts, or any
  anti-detection signal. It only moves the same three cookies you already paste.

## Files

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest: `cookies` + `storage`, host perms for X/LinkedIn, optional host perms for the configured backend |
| `common.js` | Target definitions, cookie collection, connect + resync calls |
| `background.js` | Service worker: auto-resync on login-cookie change, and the console one-click connect handler |
| `bridge.js` | Content script on the console origins: lets the console page trigger a connect with no copy/paste |
| `popup.*` | Per-target settings (backend URL, API key) and Connect / Refresh buttons |

## One-click from the operator console (no copy/paste)

When the extension is installed, the Xeno console connects an account with a
single button instead of asking the operator to copy a URL and key into the
popup. `bridge.js` is a content script injected **only** on the console origins
(`content_scripts.matches` in the manifest). It and the page exchange
`window.postMessage`s tagged `__xeno`; on a connect it relays to the background,
which reads the cookies and POSTs them.

Security: the background uses the **sender page's own origin** as the backend
(`new URL(sender.url).origin`), never a value the page supplies, so a page can
only ever make the extension send cookies back to its own origin, and only the
console origins can host the bridge. The page supplies just the API key.

Adding a console domain (a white-label or custom host) means adding it to both
`content_scripts.matches` and `host_permissions` in `manifest.json`. Today they
cover the production VM origin and `http://localhost:3002` for development.

## Load it (unpacked)

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → pick
   this `extension/` folder. (Edge: `edge://extensions`.)
2. Click the extension → under **X / Twitter** enter your Xeno backend URL
   (e.g. `https://api.xeno.example`) and an API key (`xeno_live_…`, scope
   `accounts`).
3. Sign in to x.com in the same browser, then press **Connect this account**.
   Approve the one-time permission prompt for your backend origin.

## Targets

- **X / Twitter** — fully wired to Xeno: connect → `POST /v1/accounts`, auto-
  resync → `PUT /v1/accounts/:id/session` (added alongside this extension so a
  rotated `auth_token` refreshes in place instead of creating a duplicate
  account). The resync guards that the fresh cookies belong to the same X user.
- **LinkedIn** — collects `li_at` / `JSESSIONID` and POSTs `{ cookies }` to
  whatever **backend URL + connect path** you set for the other product. Auto-
  resync stays off until that backend exposes an endpoint equivalent to X's
  `PUT /v1/accounts/:id/session`; wire it by giving the `linkedin` target a
  `resyncPath` in `common.js`.

## Firefox

Same code runs under Firefox with a manifest tweak (`browser_specific_settings`
and `background.scripts` instead of a module service worker). Left out here to
keep the Chrome/Edge build clean.
