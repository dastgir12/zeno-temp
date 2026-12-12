import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireScope } from '../auth.js';
import { ApiError } from '../errors.js';
import { MAX_TEMPLATE_BODY_LENGTH } from '../store/index.js';
import {
  leadTemplateValues,
  MAX_VARIABLE_NAME_LENGTH,
  renderTemplate,
} from '../templates/interpolate.js';
import type { RouteDeps } from './deps.js';
import { compact, errorBody, idParam, templateView, toTemplateView } from './schemas.js';

const MAX_PREVIEW_VALUES = 50;
const MAX_PREVIEW_VALUE_LENGTH = 500;

const titleField = z.string().trim().min(1).max(120);
const labelField = z.string().trim().min(1).max(48);
const bodyField = z.string().trim().min(1).max(MAX_TEMPLATE_BODY_LENGTH);
const variableName = z
  .string()
  .regex(new RegExp(`^[a-z][a-z0-9_]{0,${MAX_VARIABLE_NAME_LENGTH - 1}}$`), 'Use a lowercase snake_case variable name');

const createBody = z
  .object({
    title: titleField,
    body: bodyField.describe('Message text with {{variable}} or {{variable|fallback}} placeholders'),
    category: labelField.optional().describe('Defaults to "General"'),
    tone: labelField.optional().describe('Defaults to "Neutral"'),
  })
  .strict();

const patchBody = z
  .object({
    title: titleField.optional(),
    body: bodyField.optional(),
    category: labelField.optional(),
    tone: labelField.optional(),
  })
  .strict();

const previewBody = z
  .object({
    leadId: z
      .string()
      // X user ids are int64 (at most 19 digits); the cap also keeps Firestore doc ids short.
      .regex(/^\d{1,20}$/, 'leadId must be a numeric X user id of at most 20 digits')
      .optional()
      .describe('Numeric xUserId of a CRM lead; fills first_name, name, username, location'),
    values: z
      .record(variableName, z.string().max(MAX_PREVIEW_VALUE_LENGTH))
      .refine((v) => Object.keys(v).length <= MAX_PREVIEW_VALUES, `At most ${MAX_PREVIEW_VALUES} values`)
      .optional()
      .describe('Extra or overriding variable values, e.g. { "company": "Acme" }'),
  })
  .strict();

const previewResponse = z.object({
  text: z.string(),
  missing: z.array(z.string()).describe('Variables with no value and no fallback; their tokens stay in text'),
  variables: z.array(z.string()),
});

/**
 * Message template routes (`templates` scope): CRUD plus a render preview.
 * Tenant isolation comes from `req.caller.tenantId`; foreign ids read as 404.
 */
export async function registerTemplateRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store } = deps;

  r.get(
    '/v1/templates',
    {
      preHandler: requireScope('templates'),
      schema: {
        tags: ['templates'],
        summary: 'List message templates, most recently edited first',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(200).default(50),
          after: z.string().optional(),
        }),
        response: {
          200: z.object({ items: z.array(templateView), nextCursor: z.string().nullable() }),
          400: errorBody,
        },
      },
    },
    async (req) => {
      const page = await store.templates.list(req.caller.tenantId, {
        limit: req.query.limit,
        ...(req.query.after ? { after: req.query.after } : {}),
      });
      return { items: page.templates.map(toTemplateView), nextCursor: page.nextCursor };
    },
  );

  r.post(
    '/v1/templates',
    {
      preHandler: requireScope('templates'),
      schema: {
        tags: ['templates'],
        summary: 'Create a message template',
        security: [{ bearerAuth: [] }],
        body: createBody,
        response: { 201: z.object({ template: templateView }), 400: errorBody, 429: errorBody },
      },
    },
    async (req, reply) => {
      const template = await store.templates.create(req.caller.tenantId, compact(req.body));
      return reply.code(201).send({ template: toTemplateView(template) });
    },
  );

  r.get(
    '/v1/templates/:id',
    {
      preHandler: requireScope('templates'),
      schema: {
        tags: ['templates'],
        summary: 'Get one message template',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: { 200: z.object({ template: templateView }), 404: errorBody },
      },
    },
    async (req) => {
      const template = await store.templates.get(req.caller.tenantId, req.params.id);
      if (!template) throw new ApiError(404, 'NOT_FOUND', 'Template not found');
      return { template: toTemplateView(template) };
    },
  );

  r.patch(
    '/v1/templates/:id',
    {
      preHandler: requireScope('templates'),
      schema: {
        tags: ['templates'],
        summary: 'Update title, body, category, or tone of a template',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: patchBody,
        response: { 200: z.object({ template: templateView }), 400: errorBody, 404: errorBody },
      },
    },
    async (req) => {
      const patch = compact(req.body);
      if (Object.keys(patch).length === 0) {
        throw new ApiError(400, 'VALIDATION', 'At least one field must be provided');
      }
      const template = await store.templates.update(req.caller.tenantId, req.params.id, patch);
      return { template: toTemplateView(template) };
    },
  );

  r.delete(
    '/v1/templates/:id',
    {
      preHandler: requireScope('templates'),
      schema: {
        tags: ['templates'],
        summary: 'Delete a message template',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: { 204: z.null(), 404: errorBody },
      },
    },
    async (req, reply) => {
      await store.templates.delete(req.caller.tenantId, req.params.id);
      return reply.code(204).send(null);
    },
  );

  r.post(
    '/v1/templates/:id/preview',
    {
      preHandler: requireScope('templates'),
      schema: {
        tags: ['templates'],
        summary: 'Render a template with a CRM lead and/or explicit values (does not count as a use)',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: previewBody,
        response: { 200: previewResponse, 400: errorBody, 403: errorBody, 404: errorBody },
      },
    },
    async (req) => {
      const tenantId = req.caller.tenantId;
      const template = await store.templates.get(tenantId, req.params.id);
      if (!template) throw new ApiError(404, 'NOT_FOUND', 'Template not found');

      let leadValues: Record<string, string> = {};
      if (req.body.leadId) {
        // Reading a lead's profile needs the leads scope too, not just templates.
        // `admin` is already rejected by requireScope; checking it here narrows the type.
        if (req.caller.admin || !req.caller.scopes.includes('leads')) {
          throw new ApiError(403, 'FORBIDDEN', "API key lacks the 'leads' scope needed to preview with a lead");
        }
        const lead = await store.crmLeads.get(tenantId, req.body.leadId);
        if (!lead) throw new ApiError(404, 'NOT_FOUND', 'Lead not found');
        leadValues = leadTemplateValues(lead);
      }

      // Explicit values win over lead fields, so a user can try a sample company name.
      const rendered = renderTemplate(template.body, { ...leadValues, ...(req.body.values ?? {}) });
      return { text: rendered.text, missing: rendered.missing, variables: template.variables };
    },
  );
}
