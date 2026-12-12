/** Verified Google identity returned to customer auth routes. */
export interface CustomerGoogleUser {
  sub: string;
  email: string;
  name: string;
  /** Token expiry, epoch ms. */
  expiresAt: number;
}

interface GoogleTokenInfo {
  aud?: string;
  iss?: string;
  sub?: string;
  email?: string;
  email_verified?: string | boolean;
  name?: string;
  exp?: string;
  error?: string;
}

export interface CustomerGoogleVerifierOptions {
  clientId: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class CustomerGoogleAuthError extends Error {
  constructor(
    message: string,
    public readonly code: 'INVALID_TOKEN',
  ) {
    super(message);
    this.name = 'CustomerGoogleAuthError';
  }
}

const VALID_GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

/**
 * Verifies Google Sign-In ID tokens for customer login/registration.
 * Unlike the internal operator console verifier, allows any verified Google
 * account (any domain) while strictly enforcing `aud`, `iss`, `exp`, `sub`,
 * and `email_verified`.
 */
export class CustomerGoogleVerifier {
  private readonly cache = new Map<string, CustomerGoogleUser>();

  constructor(private readonly opts: CustomerGoogleVerifierOptions) {}

  async verify(idToken: string): Promise<CustomerGoogleUser> {
    const now = this.opts.now?.() ?? Date.now();
    const cached = this.cache.get(idToken);
    if (cached && cached.expiresAt > now) {
      return cached;
    }

    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const res = await fetchImpl(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    const info = (await res.json().catch(() => ({}))) as GoogleTokenInfo;
    if (!res.ok || info.error) {
      throw new CustomerGoogleAuthError('Google rejected the sign-in token', 'INVALID_TOKEN');
    }
    if (info.aud !== this.opts.clientId) {
      throw new CustomerGoogleAuthError('Google token audience does not match this app', 'INVALID_TOKEN');
    }
    if (!info.iss || !VALID_GOOGLE_ISSUERS.has(info.iss)) {
      throw new CustomerGoogleAuthError('Google token has an unexpected issuer', 'INVALID_TOKEN');
    }
    const expSec = info.exp ? Number.parseInt(info.exp, 10) : Number.NaN;
    if (!Number.isFinite(expSec)) {
      throw new CustomerGoogleAuthError('Google token is missing expiry', 'INVALID_TOKEN');
    }
    const expiresAt = expSec * 1000;
    if (expiresAt <= now) {
      throw new CustomerGoogleAuthError('Google token is expired', 'INVALID_TOKEN');
    }

    const verified = info.email_verified === true || info.email_verified === 'true';
    const sub = typeof info.sub === 'string' ? info.sub.trim() : '';
    const email = typeof info.email === 'string' ? info.email.trim().toLowerCase() : '';
    if (!verified || !sub || !email) {
      throw new CustomerGoogleAuthError('Google account must have a verified email and subject', 'INVALID_TOKEN');
    }

    const user: CustomerGoogleUser = {
      sub,
      email,
      name: info.name?.trim() || email.split('@')[0] || email,
      expiresAt,
    };
    this.cache.set(idToken, user);
    if (this.cache.size > 500) {
      this.sweep(now);
    }
    return user;
  }

  sweep(now = Date.now()): void {
    for (const [token, user] of this.cache) {
      if (user.expiresAt <= now) {
        this.cache.delete(token);
      }
    }
  }
}
