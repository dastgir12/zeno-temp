import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchImpersonated } = vi.hoisted(() => ({ fetchImpersonated: vi.fn() }));

vi.mock('./http-client.js', () => ({
  CHROME_120_USER_AGENT: 'test-ua',
  fetchImpersonated,
}));
vi.mock('./transaction-id.js', () => ({
  addClientTransactionId: vi.fn(async () => undefined),
}));

import { continueLogin, startLogin, totpCode, XLoginError, type LoginFlowState } from './login.js';

type Call = { url: string; body?: Record<string, unknown>; headers: Record<string, string> };
const calls: Call[] = [];

function respond(status: number, body: unknown, setCookies: string[] = []) {
  const headers = new Headers();
  for (const c of setCookies) headers.append('set-cookie', c);
  return { ok: status >= 200 && status < 300, status, headers, finalUrl: '', text: async () => JSON.stringify(body) };
}

/** Scripted X: each entry answers the next request in order. */
function script(responses: Array<ReturnType<typeof respond>>) {
  calls.length = 0;
  fetchImpersonated.mockReset();
  for (const r of responses) {
    fetchImpersonated.mockImplementationOnce(async (url: string, init: { body?: string; headers: Record<string, string> }) => {
      calls.push({ url, ...(init.body ? { body: JSON.parse(init.body) } : {}), headers: init.headers });
      return r;
    });
  }
}

const guest = () => respond(200, { guest_token: 'GT' }, ['guest_id=g1; Path=/']);
const task = (id: string, extra: Record<string, unknown> = {}, cookies: string[] = []) =>
  respond(200, { flow_token: `ft-${id}`, status: 'success', subtasks: [{ subtask_id: id, ...extra }] }, cookies);
const success = () =>
  respond(200, { flow_token: 'ft-done', status: 'success', subtasks: [{ subtask_id: 'LoginSuccessSubtask' }] }, [
    'auth_token=AUTH; Secure; HttpOnly',
    'ct0=CT0; Secure',
    'twid=u%3D123; Secure',
  ]);
const settings = () => respond(200, { screen_name: 'someone', country_code: 'au' });

describe('startLogin', () => {
  beforeEach(() => calls.length === 0);

  it('walks the happy path and returns the session cookies', async () => {
    script([
      guest(),
      task('LoginJsInstrumentationSubtask'),
      task('LoginEnterUserIdentifierSSO'),
      task('LoginEnterPassword'),
      task('AccountDuplicationCheck'),
      success(),
      settings(),
    ]);
    const out = await startLogin({ username: 'someone', password: 'pw', proxyUrl: 'http://p:1' });

    expect(out).toEqual({
      kind: 'success',
      cookies: { authToken: 'AUTH', ct0: 'CT0', twid: 'u%3D123' },
      screenName: 'someone',
      countryCode: 'AU',
    });
    expect(calls[0]?.url).toBe('https://api.x.com/1.1/guest/activate.json');
    expect(calls[1]?.url).toContain('flow_name=login');
    expect(calls[1]?.headers['x-guest-token']).toBe('GT');
    expect(calls[1]?.headers.cookie).toContain('guest_id=g1');
    expect(calls[2]?.body?.flow_token).toBe('ft-LoginJsInstrumentationSubtask');
    expect(calls[3]?.body).toMatchObject({
      subtask_inputs: [{ subtask_id: 'LoginEnterUserIdentifierSSO', settings_list: { setting_responses: [{ response_data: { text_data: { result: 'someone' } } }] } }],
    });
    expect(calls[4]?.body).toMatchObject({ subtask_inputs: [{ subtask_id: 'LoginEnterPassword', enter_password: { password: 'pw' } }] });
    expect(calls[5]?.body).toMatchObject({ subtask_inputs: [{ check_logged_in_account: { link: 'AccountDuplicationCheck_false' } }] });
    // The settings call after success carries the fresh session and CSRF echo.
    expect(calls[6]?.headers.cookie).toContain('auth_token=AUTH');
    expect(calls[6]?.headers['x-csrf-token']).toBe('CT0');
    expect(fetchImpersonated).toHaveBeenCalledTimes(7);
    expect(fetchImpersonated.mock.calls[0]?.[1]?.proxyUrl).toBe('http://p:1');
  });

  it('answers 2FA itself when a TOTP secret is supplied', async () => {
    script([
      guest(),
      task('LoginJsInstrumentationSubtask'),
      task('LoginEnterUserIdentifierSSO'),
      task('LoginEnterPassword'),
      task('LoginTwoFactorAuthChallenge'),
      success(),
      settings(),
    ]);
    const secret = 'JBSWY3DPEHPK3PXP';
    const out = await startLogin({ username: 'u', password: 'pw', totpSecret: secret });
    expect(out.kind).toBe('success');
    const sent = (calls[5]?.body?.subtask_inputs as Array<{ enter_text: { text: string } }>)[0]?.enter_text.text;
    expect(sent).toMatch(/^\d{6}$/);
    expect(sent).toBe(totpCode(secret));
  });

  it('hands back a resumable challenge for 2FA and finishes on continueLogin', async () => {
    script([guest(), task('LoginJsInstrumentationSubtask'), task('LoginEnterUserIdentifierSSO'), task('LoginEnterPassword'), task('LoginTwoFactorAuthChallenge', { enter_text: { hint_text: 'Code' } }, ['att=A1; Path=/'])]);
    const out = await startLogin({ username: 'u', password: 'pw' });
    expect(out.kind).toBe('challenge');
    if (out.kind !== 'challenge') return;
    expect(out.challenge).toBe('two_factor');
    expect(out.prompt).toBe('Code');
    expect(out.state.password).toBeNull();
    expect(out.state.jar).toMatchObject({ guest_id: 'g1', att: 'A1' });
    expect(out.state.flowToken).toBe('ft-LoginTwoFactorAuthChallenge');
    const frozen: LoginFlowState = JSON.parse(JSON.stringify(out.state));

    script([success(), settings()]);
    const done = await continueLogin(frozen, { code: '246810' });
    expect(done).toMatchObject({ kind: 'success', cookies: { authToken: 'AUTH', ct0: 'CT0' } });
    expect(calls[0]?.body).toMatchObject({
      flow_token: 'ft-LoginTwoFactorAuthChallenge',
      subtask_inputs: [{ subtask_id: 'LoginTwoFactorAuthChallenge', enter_text: { text: '246810', link: 'next_link' } }],
    });
    expect(calls[0]?.headers.cookie).toContain('att=A1');
  });

  it('answers the alternate-identifier prompt from the email when given, else challenges', async () => {
    script([guest(), task('LoginJsInstrumentationSubtask'), task('LoginEnterUserIdentifierSSO'), task('LoginEnterAlternateIdentifierSubtask'), task('LoginEnterPassword'), success(), settings()]);
    const auto = await startLogin({ username: 'me@example.com', password: 'pw', email: 'me@example.com' });
    expect(auto.kind).toBe('success');
    expect(calls[4]?.body).toMatchObject({ subtask_inputs: [{ enter_text: { text: 'me@example.com' } }] });

    script([guest(), task('LoginJsInstrumentationSubtask'), task('LoginEnterUserIdentifierSSO'), task('LoginEnterAlternateIdentifierSubtask')]);
    const asked = await startLogin({ username: 'me@example.com', password: 'pw' });
    expect(asked.kind).toBe('challenge');
    if (asked.kind !== 'challenge') return;
    expect(asked.challenge).toBe('alternate_identifier');
    // The password has not been consumed yet, so the state still carries it for the resume.
    expect(asked.state.password).toBe('pw');

    script([task('LoginEnterPassword'), success(), settings()]);
    const done = await continueLogin(asked.state, { identifier: 'myhandle' });
    expect(done.kind).toBe('success');
    expect(calls[1]?.body).toMatchObject({ subtask_inputs: [{ enter_password: { password: 'pw' } }] });
  });

  it('maps X errors to login failures with reasons', async () => {
    script([guest(), task('LoginJsInstrumentationSubtask'), task('LoginEnterUserIdentifierSSO'), respond(400, { errors: [{ code: 399, message: 'Wrong password!' }] })]);
    await expect(startLogin({ username: 'u', password: 'bad' })).rejects.toMatchObject({
      code: 'LOGIN_FAILED',
      reason: 'bad_credentials',
    } satisfies Partial<XLoginError>);

    script([guest(), task('LoginJsInstrumentationSubtask'), task('DenyLoginSubtask')]);
    await expect(startLogin({ username: 'u', password: 'pw' })).rejects.toMatchObject({ reason: 'denied' });

    script([guest(), task('LoginJsInstrumentationSubtask'), task('ArkoseLogin')]);
    await expect(startLogin({ username: 'u', password: 'pw' })).rejects.toMatchObject({ code: 'LOGIN_CHALLENGE', reason: 'captcha' });

    script([guest(), task('LoginJsInstrumentationSubtask'), respond(400, { errors: [{ code: 400, message: 'Please sign in with Google to continue.' }] })]);
    await expect(startLogin({ username: 'u', password: 'pw' })).rejects.toMatchObject({ reason: 'password_not_set' });

    script([guest(), respond(429, { errors: [{ code: 88, message: 'Rate limit' }] })]);
    await expect(startLogin({ username: 'u', password: 'pw' })).rejects.toMatchObject({ code: 'X_RATE_LIMITED' });
  });

  it('rejects a bad code on resume with bad_code', async () => {
    const state: LoginFlowState = {
      version: 1,
      flowToken: 'ft',
      guestToken: 'GT',
      jar: { guest_id: 'g' },
      username: 'u',
      password: null,
      email: null,
      proxyUrl: null,
      userAgent: 'test-ua',
      bearerToken: 'B',
      pending: 'email_code',
      startedAt: 0,
    };
    script([respond(400, { errors: [{ code: 366, message: 'The code is invalid.' }] })]);
    await expect(continueLogin(state, { code: '000000' })).rejects.toMatchObject({ reason: 'bad_code' });
    expect(calls[0]?.body).toMatchObject({ subtask_inputs: [{ subtask_id: 'LoginAcid', enter_text: { text: '000000' } }] });
  });
});

describe('totpCode', () => {
  it('produces the RFC 6238 reference value for the test secret', () => {
    // RFC 6238 SHA-1 test vector: secret "12345678901234567890" (base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ) at t=59 -> 287082 (last 6 of 94287082).
    expect(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082');
    expect(totpCode('jbswy3dp ehpk3pxp')).toMatch(/^\d{6}$/);
  });
});
