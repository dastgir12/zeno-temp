import { randomBytes } from 'node:crypto';
import type { Auth } from 'firebase-admin/auth';

/**
 * Dashboard customer identity. The API keeps `/v1/auth/*` and API keys.
 * This module is the only place that talks to Firebase Authentication.
 *
 * Access tokens returned to the dashboard are Firebase ID tokens. Refresh
 * tokens are Firebase refresh tokens. Firestore `users` stay the app profile,
 * linked by `firebaseUid`.
 */

export const FIREBASE_PASSWORD_MARKER = 'firebase';

export type IdentityErrorCode =
  | 'EMAIL_EXISTS'
  | 'INVALID_CREDENTIALS'
  | 'INVALID_REFRESH'
  | 'NOT_CONFIGURED';

export class IdentityError extends Error {
  constructor(
    message: string,
    readonly code: IdentityErrorCode,
  ) {
    super(message);
    this.name = 'IdentityError';
  }
}

export interface IssuedSession {
  uid: string;
  idToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface GoogleIdentityInput {
  /** Google ID token already verified by CustomerGoogleVerifier. */
  idToken: string;
  googleSub: string;
  email: string;
  name: string;
}

export interface CustomerIdentity {
  signUp(email: string, password: string): Promise<IssuedSession>;
  signIn(email: string, password: string): Promise<IssuedSession>;
  signInWithGoogle(input: GoogleIdentityInput): Promise<IssuedSession>;
  refresh(refreshToken: string): Promise<IssuedSession>;
  /** Null when the token is missing, expired, or revoked. */
  verifyIdToken(idToken: string): Promise<{ uid: string } | null>;
  /** Sign out every session for this Firebase user. */
  revokeRefreshTokens(uid: string): Promise<void>;
  /**
   * Sign out one refresh token. The in-memory double does this exactly.
   * Firebase Auth has no API for a single refresh token, so the production
   * client drops it only on the dashboard; the token dies at its own expiry
   * unless `revokeRefreshTokens` is used.
   */
  revokeRefreshToken(refreshToken: string): Promise<void>;
  deleteUser(uid: string): Promise<void>;
}

interface MemoryAccount {
  uid: string;
  email: string;
  password: string | null;
  googleSub: string | null;
  /** Bumped by revokeRefreshTokens. Tokens minted under an older generation fail. */
  generation: number;
}

interface MemoryRefresh {
  uid: string;
  generation: number;
}

interface MemoryIdPayload {
  uid: string;
  gen: number;
  exp: number;
}

const MEMORY_TTL_SECONDS = 900;

function memoryIdToken(payload: MemoryIdPayload): string {
  return `mem.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
}

function parseMemoryIdToken(token: string): MemoryIdPayload | null {
  if (!token.startsWith('mem.')) return null;
  try {
    const parsed = JSON.parse(Buffer.from(token.slice(4), 'base64url').toString('utf8')) as MemoryIdPayload;
    if (typeof parsed.uid !== 'string' || typeof parsed.gen !== 'number' || typeof parsed.exp !== 'number') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * In-process Firebase Auth stand-in for tests and local runs that have no
 * web API key. Tokens are not Firebase ID tokens and must not leave the test.
 */
export interface MemoryCustomerIdentity extends CustomerIdentity {
  /** Drop every account and token. Tests call this between cases. */
  clear(): void;
}

export function createMemoryCustomerIdentity(): MemoryCustomerIdentity {
  const byUid = new Map<string, MemoryAccount>();
  const byEmail = new Map<string, string>();
  const byGoogleSub = new Map<string, string>();
  const refreshes = new Map<string, MemoryRefresh>();

  const issue = (account: MemoryAccount): IssuedSession => {
    const refreshToken = randomBytes(32).toString('base64url');
    refreshes.set(refreshToken, { uid: account.uid, generation: account.generation });
    const exp = Math.floor(Date.now() / 1000) + MEMORY_TTL_SECONDS;
    return {
      uid: account.uid,
      idToken: memoryIdToken({ uid: account.uid, gen: account.generation, exp }),
      refreshToken,
      expiresIn: MEMORY_TTL_SECONDS,
    };
  };

  return {
    async signUp(email, password) {
      const key = email.trim().toLowerCase();
      if (byEmail.has(key)) throw new IdentityError('Email already registered', 'EMAIL_EXISTS');
      const uid = `mem_${randomBytes(12).toString('hex')}`;
      const account: MemoryAccount = { uid, email: key, password, googleSub: null, generation: 1 };
      byUid.set(uid, account);
      byEmail.set(key, uid);
      return issue(account);
    },

    async signIn(email, password) {
      const uid = byEmail.get(email.trim().toLowerCase());
      const account = uid ? byUid.get(uid) : undefined;
      if (!account || account.password === null || account.password !== password) {
        throw new IdentityError('Invalid email or password', 'INVALID_CREDENTIALS');
      }
      return issue(account);
    },

    async signInWithGoogle(input) {
      const existingUid = byGoogleSub.get(input.googleSub);
      let account = existingUid ? byUid.get(existingUid) : undefined;
      if (!account) {
        const emailKey = input.email.trim().toLowerCase();
        const emailUid = byEmail.get(emailKey);
        account = emailUid ? byUid.get(emailUid) : undefined;
        if (account) {
          account.googleSub = input.googleSub;
          byGoogleSub.set(input.googleSub, account.uid);
        }
      }
      if (!account) {
        const uid = `mem_${randomBytes(12).toString('hex')}`;
        account = {
          uid,
          email: input.email.trim().toLowerCase(),
          password: null,
          googleSub: input.googleSub,
          generation: 1,
        };
        byUid.set(uid, account);
        byEmail.set(account.email, uid);
        byGoogleSub.set(input.googleSub, uid);
      }
      return issue(account);
    },

    async refresh(refreshToken) {
      const row = refreshes.get(refreshToken);
      const account = row ? byUid.get(row.uid) : undefined;
      if (!row || !account || row.generation !== account.generation) {
        throw new IdentityError('Refresh token is invalid', 'INVALID_REFRESH');
      }
      refreshes.delete(refreshToken);
      return issue(account);
    },

    async verifyIdToken(idToken) {
      const payload = parseMemoryIdToken(idToken);
      if (!payload || payload.exp * 1000 <= Date.now()) return null;
      const account = byUid.get(payload.uid);
      if (!account || account.generation !== payload.gen) return null;
      return { uid: account.uid };
    },

    async revokeRefreshTokens(uid) {
      const account = byUid.get(uid);
      if (!account) return;
      account.generation += 1;
    },

    async revokeRefreshToken(refreshToken) {
      refreshes.delete(refreshToken);
    },

    async deleteUser(uid) {
      const account = byUid.get(uid);
      if (!account) return;
      byUid.delete(uid);
      byEmail.delete(account.email);
      if (account.googleSub) byGoogleSub.delete(account.googleSub);
    },

    clear() {
      byUid.clear();
      byEmail.clear();
      byGoogleSub.clear();
      refreshes.clear();
    },
  };
}

interface FirebaseIdentityOptions {
  apiKey: string;
  auth: Auth;
  /** `host:port` of the Auth emulator. Unset talks to Google. */
  emulatorHost?: string;
}

interface IdentityToolkitSession {
  localId?: string;
  idToken?: string;
  refreshToken?: string;
  expiresIn?: string;
}

function toolkitErrorCode(message: string): IdentityErrorCode {
  if (message.includes('EMAIL_EXISTS')) return 'EMAIL_EXISTS';
  if (
    message.includes('EMAIL_NOT_FOUND') ||
    message.includes('INVALID_PASSWORD') ||
    message.includes('INVALID_LOGIN_CREDENTIALS')
  ) {
    return 'INVALID_CREDENTIALS';
  }
  if (message.includes('INVALID_REFRESH_TOKEN') || message.includes('TOKEN_EXPIRED')) return 'INVALID_REFRESH';
  return 'INVALID_CREDENTIALS';
}

/**
 * Production customer identity: Identity Toolkit for password and Google
 * sign-in, Admin SDK for ID-token checks and revocation.
 */
export class FirebaseCustomerIdentity implements CustomerIdentity {
  constructor(private readonly options: FirebaseIdentityOptions) {}

  private root(service: 'identitytoolkit' | 'securetoken'): string {
    const host = this.options.emulatorHost;
    if (host) return `http://${host}/${service}.googleapis.com/v1`;
    return `https://${service}.googleapis.com/v1`;
  }

  private async post<T>(url: string, body: Record<string, unknown>): Promise<T> {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    } & T;
    if (!response.ok) {
      const message = payload.error?.message ?? `identity request failed (${response.status})`;
      throw new IdentityError(message, toolkitErrorCode(message));
    }
    return payload;
  }

  private sessionFrom(body: IdentityToolkitSession): IssuedSession {
    if (!body.localId || !body.idToken || !body.refreshToken) {
      throw new IdentityError('Identity provider returned an incomplete session', 'INVALID_CREDENTIALS');
    }
    const expiresIn = Number(body.expiresIn);
    return {
      uid: body.localId,
      idToken: body.idToken,
      refreshToken: body.refreshToken,
      expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600,
    };
  }

  async signUp(email: string, password: string): Promise<IssuedSession> {
    const body = await this.post<IdentityToolkitSession>(
      `${this.root('identitytoolkit')}/accounts:signUp?key=${encodeURIComponent(this.options.apiKey)}`,
      { email, password, returnSecureToken: true },
    );
    return this.sessionFrom(body);
  }

  async signIn(email: string, password: string): Promise<IssuedSession> {
    const body = await this.post<IdentityToolkitSession>(
      `${this.root('identitytoolkit')}/accounts:signInWithPassword?key=${encodeURIComponent(this.options.apiKey)}`,
      { email, password, returnSecureToken: true },
    );
    return this.sessionFrom(body);
  }

  async signInWithGoogle(input: GoogleIdentityInput): Promise<IssuedSession> {
    const body = await this.post<IdentityToolkitSession>(
      `${this.root('identitytoolkit')}/accounts:signInWithIdp?key=${encodeURIComponent(this.options.apiKey)}`,
      {
        postBody: `id_token=${encodeURIComponent(input.idToken)}&providerId=google.com`,
        requestUri: 'http://localhost',
        returnIdpCredential: true,
        returnSecureToken: true,
      },
    );
    return this.sessionFrom(body);
  }

  async refresh(refreshToken: string): Promise<IssuedSession> {
    const body = await this.post<{
      user_id?: string;
      id_token?: string;
      refresh_token?: string;
      expires_in?: string;
    }>(`${this.root('securetoken')}/token?key=${encodeURIComponent(this.options.apiKey)}`, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    return this.sessionFrom({
      ...(body.user_id ? { localId: body.user_id } : {}),
      ...(body.id_token ? { idToken: body.id_token } : {}),
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
      ...(body.expires_in ? { expiresIn: body.expires_in } : {}),
    });
  }

  async verifyIdToken(idToken: string): Promise<{ uid: string } | null> {
    try {
      const decoded = await this.options.auth.verifyIdToken(idToken);
      return { uid: decoded.uid };
    } catch {
      return null;
    }
  }

  async revokeRefreshTokens(uid: string): Promise<void> {
    await this.options.auth.revokeRefreshTokens(uid);
  }

  async revokeRefreshToken(_refreshToken: string): Promise<void> {
    // Firebase Auth cannot revoke one refresh token. The dashboard drops it.
  }

  async deleteUser(uid: string): Promise<void> {
    await this.options.auth.deleteUser(uid);
  }
}
