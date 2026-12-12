import 'dotenv/config';
import pino from 'pino';
import { disposeHttpClient, setXClientLogger } from '@xeno/x-client';
import { loadConfig } from './config.js';
import { hydrateSecrets } from './secrets.js';
import { Cipher } from './crypto.js';
import { defaultHandlers } from './dispatcher/handlers.js';
import { Dispatcher } from './dispatcher/dispatcher.js';
import { getAuth } from 'firebase-admin/auth';
import { createFirestore, ensureAdminApp } from './firestore.js';
import { FirebaseCustomerIdentity } from './security/customer-identity.js';
import { createDefaultLeadProviderChain } from './leads/index.js';
import { ProxyPool } from './proxies/pool.js';
import { buildServer } from './server.js';
import { createStore } from './store/index.js';
import { createClientForAccount, identifyLoginSession, identifySession, realLoginOps } from './x/client-factory.js';

async function main(): Promise<void> {
  const secrets = await hydrateSecrets();
  const config = loadConfig();
  const log = pino({ level: config.LOG_LEVEL });
  if (secrets.filled.length > 0) log.info({ vars: secrets.filled }, 'secrets loaded from Secret Manager');
  if (secrets.missing.length > 0) log.warn({ vars: secrets.missing }, 'secrets listed in GSM_SECRETS have no version yet');
  if (config.jwtSecretIsEphemeral) {
    log.warn('JWT_SECRET not set; using an ephemeral dev secret');
  }
  if (config.corsUnsetInProd) {
    log.warn('CORS_ORIGINS is unset in production; browser cross-origin requests are denied by default');
  }
  if (config.googleClientIdIsFallback) {
    log.warn(
      'GOOGLE_CUSTOMER_CLIENT_ID not set; falling back to GOOGLE_OAUTH_CLIENT_ID — set a dedicated client ID for customer sign-in',
    );
  }
  const authWebApiKey =
    config.FIREBASE_WEB_API_KEY ?? (config.FIREBASE_AUTH_EMULATOR_HOST ? 'demo-xeno-web-api-key' : undefined);
  if (!authWebApiKey) {
    log.warn('FIREBASE_WEB_API_KEY not set; customer sign-in is disabled');
  }

  let keyMaterial = config.COOKIE_ENCRYPTION_KEY;
  if (!keyMaterial) {
    // Production refuses to start without it (loadConfig). In development an
    // ephemeral key keeps things running, at the cost of sessions not
    // surviving a restart.
    keyMaterial = Cipher.generateKey();
    log.warn('COOKIE_ENCRYPTION_KEY not set; using an ephemeral key, stored sessions will not survive restart');
  }
  const cipher = new Cipher(keyMaterial);
  const db = createFirestore(config);
  const store = createStore(db, cipher, { maxAccountsPerProxy: config.PROXY_MAX_ACCOUNTS });

  setXClientLogger(log.child({ module: 'x-client' }));

  const pool = new ProxyPool(store, config, log.child({ module: 'proxies' }));
  pool.start();

  const leadProviders = createDefaultLeadProviderChain(config);

  const dispatcher = config.dispatcherEnabled
    ? new Dispatcher({
        store,
        config,
        log: log.child({ module: 'dispatcher' }),
        handlers: defaultHandlers,
        clientFactory: createClientForAccount,
        leadProviders,
      })
    : null;
  dispatcher?.start();

  if (config.FIREBASE_AUTH_EMULATOR_HOST && !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = config.FIREBASE_AUTH_EMULATOR_HOST;
  }
  const customerIdentity = authWebApiKey
    ? new FirebaseCustomerIdentity({
        apiKey: authWebApiKey,
        auth: getAuth(ensureAdminApp(config)),
        ...(config.FIREBASE_AUTH_EMULATOR_HOST ? { emulatorHost: config.FIREBASE_AUTH_EMULATOR_HOST } : {}),
      })
    : null;

  const app = await buildServer({
    config,
    store,
    customerIdentity,
    xops: { identifySession, identifyLoginSession, clientFor: createClientForAccount, login: realLoginOps },
    leadProviders,
    dispatcherStats: () => dispatcher?.stats() ?? null,
    proxyStats: () => pool.getStats(),
    checkDatastore: async () => {
      try {
        await db.collection('_health').doc('probe').get();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
  });

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    pool.stop();
    await app.close();
    await dispatcher?.stop();
    await disposeHttpClient();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.PORT, host: config.HOST });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
