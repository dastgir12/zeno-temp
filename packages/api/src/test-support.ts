/**
 * Shared helpers for emulator-backed tests. Not shipped: excluded from the
 * production build via `packages/api/tsconfig.json`'s `exclude` list.
 */
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import type { XClient } from '@xeno/x-client';
import { loadConfig, type Config } from './config.js';
import { Cipher } from './crypto.js';
import { createStore, type Store } from './store/index.js';

export const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST;

export interface TestEnv {
  app: App;
  db: Firestore;
  store: Store;
  config: Config;
  cipher: Cipher;
  /** Each environment is its own emulator project, so parallel test files never see each other's data. */
  projectId: string;
  clear(): Promise<void>;
  close(): Promise<void>;
}

export const TEST_JWT_SECRET = 'dGVzdC1qd3Qtc2VjcmV0LTMyLWJ5dGVzLWZvci10ZXN0cy0xMjM=';

export function testConfig(overrides: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'fatal',
    MACHINE_ID: 'test-machine',
    JWT_SECRET: TEST_JWT_SECRET,
    MAINTENANCE_INTERVAL_SECONDS: '3600',
    INBOX_SYNC_INTERVAL_SECONDS: '0',
    JOB_LEASE_SECONDS: '30',
    ACCOUNT_LOCK_SECONDS: '30',
    DM_DEFAULT_WINDOW_START: '00:00',
    DM_DEFAULT_WINDOW_END: '00:00',
    ...overrides,
  });
}

export function createTestEnv(configOverrides: NodeJS.ProcessEnv = {}): TestEnv {
  const projectId = `demo-xeno-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const app = initializeApp({ projectId }, `test-${projectId}`);
  const db = getFirestore(app);
  db.settings({ ignoreUndefinedProperties: true });
  const cipher = new Cipher(Cipher.generateKey());
  const store = createStore(db, cipher);
  return {
    app,
    db,
    store,
    cipher,
    projectId,
    config: testConfig(configOverrides),
    async clear() {
      const res = await fetch(
        `http://${EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
        { method: 'DELETE' },
      );
      if (!res.ok) throw new Error(`emulator clear failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    },
    async close() {
      await deleteApp(app);
    },
  };
}

export const silentLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** A fake XClient: only the methods a test stubs exist; the rest throw loudly. */
export function fakeClient(impl: Partial<XClient>): XClient {
  return new Proxy(impl as XClient, {
    get(target, prop) {
      if (prop in target) return target[prop as keyof XClient];
      if (prop === 'then') return undefined;
      return () => {
        throw new Error(`fake XClient has no ${String(prop)}`);
      };
    },
  });
}

/** Polls until `predicate` is true or the deadline passes. */
export async function waitFor(predicate: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}
