import { applicationDefault, cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { readFileSync } from 'node:fs';
import type { Config } from './config.js';

/**
 * Initialise the Admin SDK once per process. The Admin SDK bypasses
 * firestore.rules, which is the whole point: those rules deny all client
 * access and this server is the only principal that touches the data.
 *
 * With FIRESTORE_EMULATOR_HOST set the SDK talks to the emulator and needs
 * no credentials at all.
 */
export function ensureAdminApp(config: Config): App {
  const existing = getApps()[0];
  if (existing) return existing;
  const usingEmulator = Boolean(config.FIRESTORE_EMULATOR_HOST || config.FIREBASE_AUTH_EMULATOR_HOST);
  return initializeApp({
    ...(config.FIREBASE_PROJECT_ID ? { projectId: config.FIREBASE_PROJECT_ID } : {}),
    ...(usingEmulator
      ? {}
      : {
          credential: config.GOOGLE_APPLICATION_CREDENTIALS
            ? cert(JSON.parse(readFileSync(config.GOOGLE_APPLICATION_CREDENTIALS, 'utf8')))
            : applicationDefault(),
        }),
  });
}

export function createFirestore(config: Config): Firestore {
  const db = getFirestore(ensureAdminApp(config));
  db.settings({ ignoreUndefinedProperties: true });
  return db;
}
