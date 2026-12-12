/**
 * X account login over the onboarding task API, the same flow the web
 * client and twikit drive: guest token, then a chain of subtasks (JS
 * instrumentation, identifier, optional alternate identifier, password,
 * duplication check, optional two-factor or email code, success).
 *
 * The flow is resumable: when X asks for something only the user can
 * supply (a 2FA code, an emailed code, a second identifier) the caller gets
 * a serialisable state back and continues later with `continueLogin`. The
 * state carries cookies and, until it is consumed, the password; the API
 * layer stores it encrypted with a short expiry.
 *
 * Every request goes through the Chrome-impersonating client and the proxy
 * the account will keep using, so the session is born on the IP that will
 * use it.
 */
import { TOTP } from 'otpauth';
import { XClientError, type XApiError } from './errors.js';
import { getSecChUa, getSecChUaMobile, getSecChUaPlatform, pickUserAgent } from './headers.js';
import { fetchImpersonated, type ImpersonatedResponse } from './http-client.js';
import { getXClientLogger } from './logger.js';
import { DEFAULT_X_BEARER_TOKEN } from './query-ids.js';
import { addClientTransactionId } from './transaction-id.js';
import type { XAuthCookies } from './types.js';

const GUEST_ACTIVATE_URL = 'https://api.x.com/1.1/guest/activate.json';
const ONBOARDING_TASK_URL = 'https://api.x.com/1.1/onboarding/task.json';
const SETTINGS_URL = 'https://x.com/i/api/1.1/account/settings.json';
const MAX_STEPS = 20;

export type LoginChallengeKind = 'two_factor' | 'email_code' | 'alternate_identifier';

export type LoginFailureReason =
  | 'bad_credentials'
  | 'bad_code'
  | 'denied'
  | 'captcha'
  | 'password_not_set'
  | 'unsupported_subtask'
  | 'expired';

export class XLoginError extends XClientError {
  constructor(
    message: string,
    public readonly reason: LoginFailureReason,
    httpStatus?: number,
    apiErrors?: XApiError[],
  ) {
    super(message, reason === 'captcha' || reason === 'password_not_set' || reason === 'unsupported_subtask' ? 'LOGIN_CHALLENGE' : 'LOGIN_FAILED', httpStatus, apiErrors);
    this.name = 'XLoginError';
  }
}

export interface LoginFlowState {
  version: 1;
  flowToken: string;
  guestToken: string;
  /** Cookie jar accumulated so far, name to value. */
  jar: Record<string, string>;
  username: string;
  /** Kept only until the password subtask has been answered. */
  password: string | null;
  email: string | null;
  proxyUrl: string | null;
  userAgent: string;
  bearerToken: string;
  /** What X is waiting for. */
  pending: LoginChallengeKind;
  startedAt: number;
}

export type LoginOutcome =
  | {
      kind: 'success';
      cookies: XAuthCookies;
      screenName: string | null;
      /** Upper-case ISO 3166 country from the account's settings, when X reports one. */
      countryCode: string | null;
    }
  | { kind: 'challenge'; challenge: LoginChallengeKind; prompt: string; state: LoginFlowState };

export interface StartLoginArgs {
  /** Username, email or phone as X accepts it on the first screen. */
  username: string;
  password: string;
  /** Answers X's "enter your email/phone/username" confirmation automatically. */
  email?: string;
  /** Base32 TOTP secret; when given, the 2FA step is answered without a round trip. */
  totpSecret?: string;
  proxyUrl?: string;
  userAgent?: string;
  bearerToken?: string;
}

export interface ContinueLoginInput {
  /** 2FA or emailed code. */
  code?: string;
  /** Answer to the alternate-identifier prompt. */
  identifier?: string;
  totpSecret?: string;
}

/** Current TOTP code for a base32 secret, as an authenticator app would show it. */
export function totpCode(secret: string, at: number = Date.now()): string {
  const totp = new TOTP({ secret: secret.replace(/\s+/g, '').toUpperCase(), digits: 6, period: 30 });
  return totp.generate({ timestamp: at });
}

// ---------------------------------------------------------------------------
// Onboarding payloads (mirrors the web client; see twikit and twitter-scraper)
// ---------------------------------------------------------------------------

const SUBTASK_VERSIONS = {
  action_list: 2,
  alert_dialog: 1,
  app_download_cta: 1,
  check_logged_in_account: 1,
  choice_selection: 3,
  contacts_live_sync_permission_prompt: 0,
  cta: 7,
  email_verification: 2,
  end_flow: 1,
  enter_date: 1,
  enter_email: 2,
  enter_password: 5,
  enter_phone: 2,
  enter_recaptcha: 1,
  enter_text: 5,
  enter_username: 2,
  generic_urt: 3,
  in_app_notification: 1,
  interest_picker: 3,
  js_instrumentation: 1,
  menu_dialog: 1,
  notifications_permission_prompt: 2,
  open_account: 2,
  open_home_timeline: 1,
  open_link: 1,
  phone_verification: 4,
  privacy_options: 1,
  security_key: 3,
  select_avatar: 4,
  select_banner: 2,
  settings_list: 7,
  show_code: 1,
  sign_up: 2,
  sign_up_review: 4,
  tweet_selection_urt: 1,
  update_users: 1,
  upload_media: 1,
  user_recommendations_list: 4,
  user_recommendations_urt: 1,
  wait_spinner: 3,
  web_modal: 1,
};

interface Subtask {
  subtask_id?: string;
  enter_text?: { header?: { primary_text?: { text?: string } }; hint_text?: string };
  [key: string]: unknown;
}

interface TaskResponse {
  flow_token?: string;
  status?: string;
  subtasks?: Subtask[];
  errors?: Array<{ code?: number; message?: string }>;
}

function parseSetCookies(headers: Headers): Array<[string, string]> {
  const getter = (headers as { getSetCookie?: () => string[] }).getSetCookie;
  const raw: string[] = typeof getter === 'function' ? getter.call(headers) : [];
  const out: Array<[string, string]> = [];
  for (const line of raw) {
    const first = line.split(';', 1)[0] ?? '';
    const eq = first.indexOf('=');
    if (eq === -1) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (name) out.push([name, value]);
  }
  return out;
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

class LoginSession {
  constructor(public state: LoginFlowState) {}

  private absorbCookies(headers: Headers): void {
    for (const [name, value] of parseSetCookies(headers)) {
      if (value === '' || value === '""') {
        delete this.state.jar[name];
      } else {
        this.state.jar[name] = value;
      }
    }
  }

  private cookieHeader(): string {
    return Object.entries(this.state.jar)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  private baseHeaders(): Record<string, string> {
    const ua = this.state.userAgent;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.state.bearerToken}`,
      'content-type': 'application/json',
      'user-agent': ua,
      'x-twitter-client-language': 'en',
      'x-twitter-active-user': 'yes',
      accept: '*/*',
      'accept-encoding': 'gzip, deflate, br, zstd',
      'accept-language': 'en-US,en;q=0.9',
      origin: 'https://x.com',
      referer: 'https://x.com/',
      'sec-ch-ua': getSecChUa(ua),
      'sec-ch-ua-mobile': getSecChUaMobile(ua),
      'sec-ch-ua-platform': getSecChUaPlatform(ua),
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-site',
      priority: 'u=1, i',
    };
    if (this.state.guestToken) headers['x-guest-token'] = this.state.guestToken;
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    const ct0 = this.state.jar.ct0;
    if (ct0) headers['x-csrf-token'] = ct0;
    return headers;
  }

  private async send(method: 'GET' | 'POST', url: string, body?: unknown): Promise<ImpersonatedResponse> {
    const headers = this.baseHeaders();
    try {
      await addClientTransactionId(headers, method, url, this.state.proxyUrl ?? undefined);
    } catch (err) {
      getXClientLogger().warn({ err: (err as Error).message }, 'login: continuing without x-client-transaction-id');
    }
    let response: ImpersonatedResponse;
    try {
      response = await fetchImpersonated(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(this.state.proxyUrl ? { proxyUrl: this.state.proxyUrl } : {}),
      });
    } catch (err) {
      throw new XClientError(`Network error during login: ${(err as Error).message}`, 'PROXY_ERROR');
    }
    this.absorbCookies(response.headers);
    return response;
  }

  async activateGuest(): Promise<void> {
    const response = await this.send('POST', GUEST_ACTIVATE_URL);
    const parsed = tryJson(await response.text()) as { guest_token?: string } | null;
    if (!response.ok || !parsed?.guest_token) {
      throw new XClientError(`Could not obtain a guest token (HTTP ${response.status})`, 'API_ERROR', response.status);
    }
    this.state.guestToken = parsed.guest_token;
  }

  async task(body: Record<string, unknown>, flowName?: string): Promise<TaskResponse> {
    const url = flowName ? `${ONBOARDING_TASK_URL}?flow_name=${encodeURIComponent(flowName)}` : ONBOARDING_TASK_URL;
    const response = await this.send('POST', url, body);
    const text = await response.text();
    const parsed = (tryJson(text) as TaskResponse | null) ?? {};
    const apiErrors: XApiError[] = (parsed.errors ?? [])
      .filter((e) => typeof e.code === 'number')
      .map((e) => ({ code: e.code as number, message: e.message ?? '' }));

    if (response.status === 429) {
      throw new XClientError('X rate limited the login flow', 'X_RATE_LIMITED', 429, apiErrors);
    }
    if (apiErrors.length > 0 || !response.ok) {
      throw classifyLoginErrors(apiErrors, response.status, text);
    }
    if (typeof parsed.flow_token === 'string') this.state.flowToken = parsed.flow_token;
    return parsed;
  }

  /** Fills ct0 and twid when LoginSuccess did not set them, and returns the screen name. */
  async finish(): Promise<{ cookies: XAuthCookies; screenName: string | null; countryCode: string | null }> {
    const authToken = this.state.jar.auth_token;
    if (!authToken) {
      throw new XLoginError('Login reported success but no auth_token cookie was set', 'denied');
    }
    let screenName: string | null = null;
    let countryCode: string | null = null;
    let settings: { screen_name?: string; country_code?: string } | null = null;
    try {
      const response = await this.send('GET', SETTINGS_URL);
      settings = tryJson(await response.text()) as { screen_name?: string; country_code?: string } | null;
      screenName = settings?.screen_name ?? null;
      const cc = settings?.country_code;
      countryCode = typeof cc === 'string' && /^[A-Za-z]{2}$/.test(cc) ? cc.toUpperCase() : null;
    } catch (err) {
      getXClientLogger().warn({ err: (err as Error).message }, 'login: settings fetch after success failed');
    }
    const ct0 = this.state.jar.ct0;
    if (!ct0) {
      throw new XLoginError('Login succeeded but X did not issue a ct0 cookie', 'denied');
    }
    const twid = this.state.jar.twid;
    return {
      cookies: { authToken, ct0, ...(twid ? { twid } : {}) },
      screenName,
      countryCode,
    };
  }
}

function classifyLoginErrors(apiErrors: XApiError[], status: number, rawBody: string): XClientError {
  const first = apiErrors[0];
  const message = (first?.message ?? rawBody.slice(0, 200)).trim();
  const lower = message.toLowerCase();
  if (first?.code === 88 || first?.code === 130) {
    return new XClientError('X rate limited the login flow', 'X_RATE_LIMITED', status, apiErrors);
  }
  if (/google|apple|sign in with|no password|set a password|social/.test(lower)) {
    return new XLoginError(
      'This account has no password: it signs in with Google or Apple. Set a password on x.com via "Forgot password", or connect it by cookie import.',
      'password_not_set',
      status,
      apiErrors,
    );
  }
  if (first?.code === 399 || /incorrect|wrong password|could not find|does not exist/.test(lower)) {
    return new XLoginError(`X rejected the credentials: ${message}`, 'bad_credentials', status, apiErrors);
  }
  if (first?.code === 366 || /invalid code|code is invalid|incorrect code/.test(lower)) {
    return new XLoginError(`X rejected the code: ${message}`, 'bad_code', status, apiErrors);
  }
  if (/expired|flow token/.test(lower)) {
    return new XLoginError('The login attempt expired; start again', 'expired', status, apiErrors);
  }
  return new XLoginError(`X login failed: ${message || `HTTP ${status}`}`, 'denied', status, apiErrors);
}

function promptFor(subtask: Subtask, fallback: string): string {
  return subtask.enter_text?.header?.primary_text?.text ?? subtask.enter_text?.hint_text ?? fallback;
}

/**
 * Drives subtasks until success, a challenge for the caller, or a failure.
 * `answers` holds what we can answer without asking anyone.
 */
async function advance(
  session: LoginSession,
  first: TaskResponse,
  answers: { password?: string | null; email?: string | null; totpSecret?: string | null; code?: string | null; identifier?: string | null },
): Promise<LoginOutcome> {
  let current = first;
  let codeUsed = false;
  let identifierUsed = false;

  for (let step = 0; step < MAX_STEPS; step++) {
    const subtasks = current.subtasks ?? [];
    const ids = subtasks.map((s) => s.subtask_id ?? '');
    const subtask = subtasks[0];
    const id = subtask?.subtask_id ?? '';
    const s = session.state;

    if (ids.includes('LoginSuccessSubtask') || (subtasks.length === 0 && s.jar.auth_token)) {
      const done = await session.finish();
      return { kind: 'success', cookies: done.cookies, screenName: done.screenName, countryCode: done.countryCode };
    }

    let input: Record<string, unknown>;
    switch (id) {
      case 'LoginJsInstrumentationSubtask':
        input = { subtask_id: id, js_instrumentation: { response: '{}', link: 'next_link' } };
        break;
      case 'LoginEnterUserIdentifierSSO':
        input = {
          subtask_id: id,
          settings_list: {
            setting_responses: [{ key: 'user_identifier', response_data: { text_data: { result: s.username } } }],
            link: 'next_link',
          },
        };
        break;
      case 'LoginEnterAlternateIdentifierSubtask': {
        const identifier = !identifierUsed ? (answers.identifier ?? answers.email ?? null) : null;
        if (!identifier) {
          s.pending = 'alternate_identifier';
          return {
            kind: 'challenge',
            challenge: 'alternate_identifier',
            prompt: promptFor(subtask ?? {}, 'X asks you to confirm the email, phone number or username on this account'),
            state: s,
          };
        }
        identifierUsed = true;
        input = { subtask_id: id, enter_text: { text: identifier, link: 'next_link' } };
        break;
      }
      case 'LoginEnterPassword': {
        const password = answers.password ?? s.password;
        if (!password) {
          throw new XLoginError('The login state no longer holds the password; start again', 'expired');
        }
        input = { subtask_id: id, enter_password: { password, link: 'next_link' } };
        s.password = null;
        break;
      }
      case 'AccountDuplicationCheck':
        input = { subtask_id: id, check_logged_in_account: { link: 'AccountDuplicationCheck_false' } };
        break;
      case 'LoginTwoFactorAuthChallenge': {
        const code = !codeUsed ? (answers.code ?? (answers.totpSecret ? totpCode(answers.totpSecret) : null)) : null;
        if (!code) {
          s.pending = 'two_factor';
          return {
            kind: 'challenge',
            challenge: 'two_factor',
            prompt: promptFor(subtask ?? {}, 'Enter the code from your authenticator app'),
            state: s,
          };
        }
        codeUsed = true;
        input = { subtask_id: id, enter_text: { text: code, link: 'next_link' } };
        break;
      }
      case 'LoginAcid': {
        const code = !codeUsed ? (answers.code ?? null) : null;
        if (!code) {
          s.pending = 'email_code';
          return {
            kind: 'challenge',
            challenge: 'email_code',
            prompt: promptFor(subtask ?? {}, 'Enter the confirmation code X emailed to this account'),
            state: s,
          };
        }
        codeUsed = true;
        input = { subtask_id: id, enter_text: { text: code, link: 'next_link' } };
        break;
      }
      case 'DenyLoginSubtask':
        throw new XLoginError('X denied this login attempt (suspicious activity or wrong credentials)', 'denied');
      case 'ArkoseLogin':
      case 'LoginEnterCaptcha':
      case 'LoginEnterRecaptcha':
        throw new XLoginError('X requires a captcha for this login, which cannot be completed over the API. Connect the account by cookie import instead.', 'captcha');
      default:
        throw new XLoginError(
          `X asked for an unsupported login step (${id || 'unknown'}). Connect the account by cookie import instead.`,
          'unsupported_subtask',
        );
    }

    current = await session.task({ flow_token: s.flowToken, subtask_inputs: [input] });
  }
  throw new XLoginError('Login did not complete within the expected number of steps', 'denied');
}

export async function startLogin(args: StartLoginArgs): Promise<LoginOutcome> {
  const state: LoginFlowState = {
    version: 1,
    flowToken: '',
    guestToken: '',
    jar: {},
    username: args.username.trim(),
    password: args.password,
    email: args.email ?? null,
    proxyUrl: args.proxyUrl ?? null,
    userAgent: pickUserAgent(args.username, args.userAgent),
    bearerToken: args.bearerToken ?? DEFAULT_X_BEARER_TOKEN,
    pending: 'two_factor',
    startedAt: Date.now(),
  };
  const session = new LoginSession(state);
  await session.activateGuest();
  const first = await session.task(
    {
      input_flow_data: { flow_context: { debug_overrides: {}, start_location: { location: 'splash_screen' } } },
      subtask_versions: SUBTASK_VERSIONS,
    },
    'login',
  );
  return advance(session, first, {
    password: args.password,
    email: args.email ?? null,
    totpSecret: args.totpSecret ?? null,
  });
}

/**
 * Resumes a login that stopped at a challenge. The caller supplies what X
 * asked for; the pending subtask is re-fetched from the last response by
 * replaying it through the same flow token.
 */
export async function continueLogin(state: LoginFlowState, input: ContinueLoginInput): Promise<LoginOutcome> {
  if (state.version !== 1) {
    throw new XLoginError('Unrecognised login state', 'expired');
  }
  const session = new LoginSession({ ...state, jar: { ...state.jar } });
  const s = session.state;

  // Re-present the pending subtask so `advance` answers it with the input.
  const pendingId =
    s.pending === 'two_factor'
      ? 'LoginTwoFactorAuthChallenge'
      : s.pending === 'email_code'
        ? 'LoginAcid'
        : 'LoginEnterAlternateIdentifierSubtask';
  const replay: TaskResponse = { flow_token: s.flowToken, subtasks: [{ subtask_id: pendingId }] };
  return advance(session, replay, {
    password: s.password,
    email: s.email,
    totpSecret: input.totpSecret ?? null,
    code: input.code ?? null,
    identifier: input.identifier ?? null,
  });
}
