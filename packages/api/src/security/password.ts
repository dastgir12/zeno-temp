import { hash, verify, type Options } from '@node-rs/argon2';

/** OWASP minimum Argon2id baseline: 19 MiB memory, 2 iterations, 1 parallelism. */
export const ARGON2_MEMORY_KIB = 19_456;
export const ARGON2_TIME_COST = 2;
export const ARGON2_PARALLELISM = 1;

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

/** Numeric value of `Algorithm.Argon2id` (avoids ambient const enum under isolatedModules). */
const ARGON2ID_ALGORITHM = 2 as NonNullable<Options['algorithm']>;

const ARGON2_OPTIONS: Options = {
  algorithm: ARGON2ID_ALGORITHM,
  memoryCost: ARGON2_MEMORY_KIB,
  timeCost: ARGON2_TIME_COST,
  parallelism: ARGON2_PARALLELISM,
};

let cachedDummyHashPromise: Promise<string> | null = null;

function getDummyHash(): Promise<string> {
  if (!cachedDummyHashPromise) {
    cachedDummyHashPromise = hash('xeno-dummy-timing-guard-password', ARGON2_OPTIONS);
  }
  return cachedDummyHashPromise;
}

/**
 * Hash a plaintext password with Argon2id using OWASP minimum parameters.
 * Produces a self-identifying PHC string (`$argon2id$v=19$m=19456,t=2,p=1$...`).
 */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`);
  }
  return hash(password, ARGON2_OPTIONS);
}

/**
 * Check whether an existing stored hash uses weaker parameters or an older
 * algorithm than the current Argon2id baseline.
 */
export function needsPasswordRehash(storedHash: string): boolean {
  if (!storedHash.startsWith('$argon2id$')) return true;
  const match = /^\$argon2id\$v=\d+\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(storedHash);
  if (!match) return true;
  const memory = Number.parseInt(match[1] ?? '0', 10);
  const time = Number.parseInt(match[2] ?? '0', 10);
  const parallelism = Number.parseInt(match[3] ?? '0', 10);
  return memory < ARGON2_MEMORY_KIB || time < ARGON2_TIME_COST || parallelism < ARGON2_PARALLELISM;
}

export interface PasswordVerifyResult {
  valid: boolean;
  needsRehash: boolean;
}

/**
 * Verify a candidate password against a self-identifying stored hash.
 * Enforces the maximum password length before running Argon2id to avoid CPU DoS.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<PasswordVerifyResult> {
  if (password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
    return { valid: false, needsRehash: false };
  }
  if (
    !storedHash.startsWith('$argon2id$') &&
    !storedHash.startsWith('$argon2i$') &&
    !storedHash.startsWith('$argon2d$')
  ) {
    return { valid: false, needsRehash: false };
  }
  try {
    const valid = await verify(storedHash, password);
    return { valid, needsRehash: valid && needsPasswordRehash(storedHash) };
  } catch {
    return { valid: false, needsRehash: false };
  }
}

/**
 * Burn equivalent Argon2id verification time when an email does not exist or
 * has no password hash, preventing response-time user enumeration.
 */
export async function verifyDummyPassword(password: string): Promise<void> {
  const dummy = await getDummyHash();
  const bounded = password.slice(0, MAX_PASSWORD_LENGTH) || 'x';
  await verify(dummy, bounded).catch(() => false);
}
