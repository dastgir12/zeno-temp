import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { collections, MAX_TEMPLATES_PER_TENANT } from '../store/index.js';
import { createTestEnv, EMULATOR_HOST, type TestEnv } from '../test-support.js';
import type { XOps } from './deps.js';

describe.skipIf(!EMULATOR_HOST)('Message templates (emulator)', () => {
  let env: TestEnv;
  let app: FastifyInstance;
  let key: string;
  let tenantId: string;
  let otherKey: string;

  const xops: XOps = {
    identifySession: vi.fn(),
    identifyLoginSession: vi.fn(),
    clientFor: vi.fn(),
    login: { start: vi.fn(), continue: vi.fn() },
  };

  beforeAll(async () => {
    env = createTestEnv({ API_RATE_LIMIT_PER_MINUTE: '1000' });
    app = await buildServer({
      config: env.config,
      store: env.store,
      xops,
      dispatcherStats: () => null,
      checkDatastore: async () => null,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await env.close();
  });

  beforeEach(async () => {
    await env.clear();
    const tenant = await env.store.tenants.create({ name: 'Acme', plan: 'pro' });
    tenantId = tenant.id;
    key = (await env.store.apiKeys.create({ tenantId, label: 'all-scopes' })).key;
    const other = await env.store.tenants.create({ name: 'Other', plan: 'starter' });
    otherKey = (await env.store.apiKeys.create({ tenantId: other.id, label: 'other' })).key;
  });

  const auth = (k = key) => ({ authorization: `Bearer ${k}` });

  async function createTemplate(payload: Record<string, unknown>, k = key) {
    return app.inject({ method: 'POST', url: '/v1/templates', headers: auth(k), payload });
  }

  it('creates a template with defaults and derived variables, then reads it back', async () => {
    const res = await createTemplate({
      title: '  Warm intro  ',
      body: 'Hey {{first_name}}, loved {{company|your team}}’s work on {{topic}}.',
    });
    expect(res.statusCode).toBe(201);
    const { template } = res.json();
    expect(template).toMatchObject({
      title: 'Warm intro',
      category: 'General',
      tone: 'Neutral',
      variables: ['first_name', 'company', 'topic'],
      uses: 0,
      lastUsedAt: null,
    });
    expect(template).not.toHaveProperty('tenantId');

    const got = await app.inject({ method: 'GET', url: `/v1/templates/${template.id}`, headers: auth() });
    expect(got.statusCode).toBe(200);
    expect(got.json().template).toEqual(template);
  });

  it('rejects malformed variables, empty bodies, and unknown fields with 400', async () => {
    const badToken = await createTemplate({ title: 'Bad', body: 'Hi {{First Name}}' });
    expect(badToken.statusCode).toBe(400);
    expect(badToken.json().error.message).toContain('{{First Name}}');

    expect((await createTemplate({ title: 'Empty', body: '   ' })).statusCode).toBe(400);

    const nested = await createTemplate({ title: 'Nested', body: 'Hello {{name|{{secret}}}}' });
    expect(nested.statusCode).toBe(400);
    expect(nested.json().error.message).toContain('{{name|{{secret}}}}');
    expect((await app.inject({ method: 'GET', url: '/v1/templates', headers: auth() })).json().items).toEqual([]);
    expect((await createTemplate({ title: 'X', body: 'ok', tenantId: 'evil' })).statusCode).toBe(400);
  });

  it('lists newest-edited first and pages with nextCursor', async () => {
    // Small pauses give each write its own millisecond, so order never depends on a tie.
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const ids: string[] = [];
    for (const title of ['one', 'two', 'three']) {
      ids.push((await createTemplate({ title, body: `Body ${title}` })).json().template.id);
      await tick();
    }
    // Editing "one" moves it to the top.
    await app.inject({ method: 'PATCH', url: `/v1/templates/${ids[0]}`, headers: auth(), payload: { tone: 'Friendly' } });

    const first = await app.inject({ method: 'GET', url: '/v1/templates?limit=2', headers: auth() });
    expect(first.statusCode).toBe(200);
    expect(first.json().items.map((t: { title: string }) => t.title)).toEqual(['one', 'three']);
    expect(first.json().nextCursor).toEqual(expect.any(String));

    const second = await app.inject({
      method: 'GET',
      url: `/v1/templates?limit=2&after=${first.json().nextCursor}`,
      headers: auth(),
    });
    expect(second.json().items.map((t: { title: string }) => t.title)).toEqual(['two']);
    expect(second.json().nextCursor).toBeNull();

    const badCursor = await app.inject({ method: 'GET', url: '/v1/templates?after=not-a-cursor', headers: auth() });
    expect(badCursor.statusCode).toBe(400);
  });

  it('patches fields, re-derives variables when the body changes, and requires one field', async () => {
    const { template } = (await createTemplate({ title: 'T', body: 'Hi {{first_name}}' })).json();
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/templates/${template.id}`,
      headers: auth(),
      payload: { body: 'Hello {{name}} from {{company}}', category: 'Follow-ups' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().template).toMatchObject({
      title: 'T',
      category: 'Follow-ups',
      body: 'Hello {{name}} from {{company}}',
      variables: ['name', 'company'],
    });
    expect(res.json().template.updatedAt).toBeGreaterThanOrEqual(template.updatedAt);

    const empty = await app.inject({ method: 'PATCH', url: `/v1/templates/${template.id}`, headers: auth(), payload: {} });
    expect(empty.statusCode).toBe(400);

    const badBody = await app.inject({
      method: 'PATCH',
      url: `/v1/templates/${template.id}`,
      headers: auth(),
      payload: { body: '{{}}' },
    });
    expect(badBody.statusCode).toBe(400);
  });

  it('deletes a template and then reports it as not found', async () => {
    const { template } = (await createTemplate({ title: 'T', body: 'Hi' })).json();
    const del = await app.inject({ method: 'DELETE', url: `/v1/templates/${template.id}`, headers: auth() });
    expect(del.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/v1/templates/${template.id}`, headers: auth() })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/v1/templates/${template.id}`, headers: auth() })).statusCode).toBe(404);
  });

  it('answers 404 (not 500) for malformed or reserved ids, and 400 for a cursor with a bad id', async () => {
    // `%2F` decodes to `/`, which Firestore would read as a sub-path; `__x__` is a reserved id.
    for (const id of ['a%2Fb', 'a%2Fb%2Fc%2Fd', '__x__']) {
      const url = `/v1/templates/${id}`;
      expect((await app.inject({ method: 'GET', url, headers: auth() })).statusCode).toBe(404);
      expect((await app.inject({ method: 'PATCH', url, headers: auth(), payload: { title: 'x' } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url, headers: auth() })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `${url}/preview`, headers: auth(), payload: {} })).statusCode).toBe(404);
    }
    await expect(env.store.templates.recordUse(tenantId, 'a/b')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const slashCursor = Buffer.from(JSON.stringify({ updatedAt: 1, id: 'a/b' })).toString('base64url');
    const res = await app.inject({ method: 'GET', url: `/v1/templates?after=${slashCursor}`, headers: auth() });
    expect(res.statusCode).toBe(400);
  });

  it('isolates tenants: another tenant cannot list, read, edit, delete, or preview', async () => {
    const { template } = (await createTemplate({ title: 'Mine', body: 'Hi' })).json();
    const url = `/v1/templates/${template.id}`;

    const list = await app.inject({ method: 'GET', url: '/v1/templates', headers: auth(otherKey) });
    expect(list.json().items).toEqual([]);
    expect((await app.inject({ method: 'GET', url, headers: auth(otherKey) })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'PATCH', url, headers: auth(otherKey), payload: { title: 'Stolen' } })).statusCode,
    ).toBe(404);
    expect((await app.inject({ method: 'DELETE', url, headers: auth(otherKey) })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'POST', url: `${url}/preview`, headers: auth(otherKey), payload: {} })).statusCode,
    ).toBe(404);

    const stillMine = await app.inject({ method: 'GET', url, headers: auth() });
    expect(stillMine.json().template.title).toBe('Mine');
  });

  it('requires the templates scope, and the leads scope to preview with a lead', async () => {
    const noTemplates = (await env.store.apiKeys.create({ tenantId, label: 'dm-only', scopes: ['dm'] })).key;
    expect((await app.inject({ method: 'GET', url: '/v1/templates', headers: auth(noTemplates) })).statusCode).toBe(403);

    const templatesOnly = (await env.store.apiKeys.create({ tenantId, label: 'tpl', scopes: ['templates'] })).key;
    const { template } = (await createTemplate({ title: 'T', body: 'Hi {{first_name}}' }, templatesOnly)).json();
    const preview = await app.inject({
      method: 'POST',
      url: `/v1/templates/${template.id}/preview`,
      headers: auth(templatesOnly),
      payload: { leadId: '1001' },
    });
    expect(preview.statusCode).toBe(403);
  });

  it('previews with CRM lead data, explicit values, fallbacks, and reports missing variables', async () => {
    await env.store.crmLeads.upsertMany({
      tenantId,
      source: 'search',
      leads: [
        {
          xUserId: '1001',
          username: 'sarahbuilds',
          displayName: 'Sarah Chen 🚀',
          followerCount: 10,
          followingCount: 5,
          isVerified: false,
        },
      ],
    });
    const { template } = (
      await createTemplate({
        title: 'Intro',
        body: 'Hey {{first_name}} (@{{username}}), how is {{company}}? Re: {{topic|outreach}} {{recent_post}}',
      })
    ).json();
    const url = `/v1/templates/${template.id}/preview`;

    const res = await app.inject({
      method: 'POST',
      url,
      headers: auth(),
      payload: { leadId: '1001', values: { company: 'Layercraft' } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      text: 'Hey Sarah (@sarahbuilds), how is Layercraft? Re: outreach {{recent_post}}',
      missing: ['recent_post'],
      variables: ['first_name', 'username', 'company', 'topic', 'recent_post'],
    });

    // Explicit values override lead fields.
    const override = await app.inject({ method: 'POST', url, headers: auth(), payload: { leadId: '1001', values: { first_name: 'Sam' } } });
    expect(override.json().text).toContain('Hey Sam');

    expect((await app.inject({ method: 'POST', url, headers: auth(), payload: { leadId: '9999' } })).statusCode).toBe(404);
    const nonNumeric = await app.inject({ method: 'POST', url, headers: auth(), payload: { leadId: 'abc' } });
    expect(nonNumeric.statusCode).toBe(400);
    expect(nonNumeric.json().error.code).toBe('VALIDATION');
    const tooLong = await app.inject({ method: 'POST', url, headers: auth(), payload: { leadId: '1'.repeat(21) } });
    expect(tooLong.statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'POST', url, headers: auth(), payload: { values: { 'Bad Key': 'x' } } })).statusCode,
    ).toBe(400);

    // Previews never count as uses.
    const after = await app.inject({ method: 'GET', url: `/v1/templates/${template.id}`, headers: auth() });
    expect(after.json().template.uses).toBe(0);
  });

  it('enforces the per-tenant cap under concurrent creates', async () => {
    // Start two below the cap without writing hundreds of documents.
    await env.db
      .collection(collections.templateCounters)
      .doc(tenantId)
      .set({ tenantId, count: MAX_TEMPLATES_PER_TENANT - 2, updatedAt: Date.now() });

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => createTemplate({ title: `Race ${i}`, body: 'Hi' })),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 201, 429, 429, 429]);

    const counter = await env.db.collection(collections.templateCounters).doc(tenantId).get();
    expect(counter.data()?.count).toBe(MAX_TEMPLATES_PER_TENANT);
  });

  it('keeps the counter in step with deletes and rebuilds it when missing', async () => {
    const counterRef = env.db.collection(collections.templateCounters).doc(tenantId);
    const first = (await createTemplate({ title: 'A', body: 'Hi' })).json().template;
    await createTemplate({ title: 'B', body: 'Hi' });
    expect((await counterRef.get()).data()?.count).toBe(2);

    // Templates written before counters existed: the next create counts them once.
    await counterRef.delete();
    await createTemplate({ title: 'C', body: 'Hi' });
    expect((await counterRef.get()).data()?.count).toBe(3);

    await app.inject({ method: 'DELETE', url: `/v1/templates/${first.id}`, headers: auth() });
    expect((await counterRef.get()).data()?.count).toBe(2);

    // Another tenant's counter is untouched.
    await createTemplate({ title: 'Theirs', body: 'Hi' }, otherKey);
    expect((await counterRef.get()).data()?.count).toBe(2);
  });

  it('recordUse increments uses and lastUsedAt without changing updatedAt, and is tenant-scoped', async () => {
    const { template } = (await createTemplate({ title: 'T', body: 'Hi' })).json();
    await env.store.templates.recordUse(tenantId, template.id);
    await env.store.templates.recordUse(tenantId, template.id);

    const stored = await env.store.templates.get(tenantId, template.id);
    expect(stored?.uses).toBe(2);
    expect(stored?.lastUsedAt).toEqual(expect.any(Number));
    expect(stored?.updatedAt).toBe(template.updatedAt);

    await expect(env.store.templates.recordUse('other-tenant', template.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
