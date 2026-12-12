import type { FastifyInstance } from 'fastify';
import { registerAccountRoutes } from './accounts.js';
import { registerAdminRoutes } from './admin.js';
import { registerAuthRoutes } from './auth.js';
import type { RouteDeps } from './deps.js';
import { registerInboxAndMediaRoutes } from './inbox-and-media.js';
import { registerJobRoutes } from './jobs.js';
import { registerLeadRoutes } from './leads.js';
import { registerLoginRoutes } from './login.js';
import { registerMeAndKeyRoutes } from './me-and-keys.js';
import { registerOfficialDmRoutes } from './official-dms.js';
import { registerTemplateRoutes } from './templates.js';
import { registerTweetRoutes } from './tweets.js';

export async function registerRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  await registerAuthRoutes(app, deps);
  await registerMeAndKeyRoutes(app, deps);
  await registerAccountRoutes(app, deps);
  await registerLoginRoutes(app, deps);
  await registerJobRoutes(app, deps);
  await registerLeadRoutes(app, deps);
  await registerTemplateRoutes(app, deps);
  await registerInboxAndMediaRoutes(app, deps);
  await registerTweetRoutes(app, deps);
  await registerOfficialDmRoutes(app, deps);
  await registerAdminRoutes(app, deps);
}

export type { RouteDeps, XOps } from './deps.js';
