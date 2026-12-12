import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createTransaction, fetchImpersonated } = vi.hoisted(() => ({
  createTransaction: vi.fn(),
  fetchImpersonated: vi.fn(),
}));

vi.mock('x-client-transaction-id', () => ({
  ClientTransaction: { create: createTransaction },
  handleXMigration: vi.fn().mockResolvedValue({}),
}));

vi.mock('./http-client.js', () => ({
  CHROME_120_USER_AGENT: 'test-user-agent',
  fetchImpersonated,
}));

import { XClient } from './client.js';
import { XClientError } from './errors.js';

function okResponse(body: unknown, headers = new Headers()) {
  return {
    ok: true,
    status: 200,
    headers,
    finalUrl: 'https://x.com/i/api/1.1/dm/new2.json',
    text: async () => JSON.stringify(body),
  };
}

describe('XClient.sendDM', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    createTransaction.mockReset();
    fetchImpersonated.mockReset();
  });

  it('sends without x-client-transaction-id when the homepage bootstrap is unavailable', async () => {
    createTransaction.mockRejectedValue(
      new Error('Unable to resolve the X ondemand chunk URL from the homepage runtime.'),
    );
    fetchImpersonated.mockResolvedValue(
      okResponse({ entries: [{ message: { message_data: { id: 'message-1', conversation_id: '456-123' } } }] }),
    );

    const client = new XClient({ auth: { authToken: 'auth', ct0: 'ct0', twid: 'u%3D123' } });
    const resultPromise = client.sendDM({ recipientId: '456', text: 'hello' });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result).toEqual({ conversationId: '456-123', messageId: 'message-1' });
    expect(fetchImpersonated).toHaveBeenCalledTimes(1);
    expect(createTransaction).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpersonated.mock.calls[0] ?? [];
    expect(url).toBe('https://x.com/i/api/1.1/dm/new2.json');
    expect(init?.headers).not.toHaveProperty('x-client-transaction-id');
    expect(JSON.parse(init?.body as string)).toMatchObject({
      conversation_id: '456-123',
      text: 'hello',
      recipient_ids: false,
    });
  });

  it('persists rotated cookies from Set-Cookie before returning', async () => {
    createTransaction.mockRejectedValue(
      new Error('Unable to resolve the X ondemand chunk URL from the homepage runtime.'),
    );
    const headers = new Headers();
    headers.append('set-cookie', 'ct0=rotated; Path=/; Secure');
    fetchImpersonated.mockResolvedValue(
      okResponse({ entries: [{ message: { message_data: { id: 'm', conversation_id: '456-123' } } }] }, headers),
    );
    const onAuthCookiesChanged = vi.fn();
    const client = new XClient({
      auth: { authToken: 'auth', ct0: 'ct0', twid: 'u%3D123' },
      onAuthCookiesChanged,
    });

    const resultPromise = client.sendDM({ recipientId: '456', text: 'hi' });
    await vi.runAllTimersAsync();
    await resultPromise;

    expect(onAuthCookiesChanged).toHaveBeenCalledWith({ authToken: 'auth', ct0: 'rotated', twid: 'u%3D123' });
  });

  it('maps a closed-DM body error on a 200 response to DMS_CLOSED', async () => {
    createTransaction.mockRejectedValue(
      new Error('Unable to resolve the X ondemand chunk URL from the homepage runtime.'),
    );
    fetchImpersonated.mockResolvedValue(okResponse({ errors: [{ code: 349, message: 'cannot send' }] }));
    const client = new XClient({ auth: { authToken: 'auth', ct0: 'ct0', twid: 'u%3D123' } });

    const resultPromise = client.sendDM({ recipientId: '456', text: 'hi' });
    // Attach the rejection handler before flushing timers so the rejection
    // is observed rather than reported as unhandled.
    const assertion = expect(resultPromise).rejects.toMatchObject({ code: 'DMS_CLOSED' } satisfies Partial<XClientError>);
    await vi.runAllTimersAsync();
    await assertion;
  });
});
