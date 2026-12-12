/**
 * Verifies Google Sign-In ID tokens for the operator console and restricts
 * them to one Google Workspace domain. Verification goes through Google's
 * tokeninfo endpoint, which validates the signature and expiry for us, so
 * no JWKS handling lives here. Results are cached until the token expires.
 */
export interface ConsoleUser {
  email: string;
  name: string;
  picture: string | null;
  /** Token expiry, epoch ms. */
  expiresAt: number;
}

interface TokenInfo {
  aud?: string;
  email?: string;
  email_verified?: string | boolean;
  hd?: string;
  name?: string;
  picture?: string;
  exp?: string;
  error?: string;
}

export interface GoogleVerifierOptions {
  clientId: string;
  allowedDomain: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class ConsoleAuthError extends Error {
  constructor(
    message: string,
    public readonly code: 'INVALID_TOKEN' | 'WRONG_DOMAIN' | 'NOT_CONFIGURED',
  ) {
    super(message);
    this.name = 'ConsoleAuthError';
  }
}

export class GoogleVerifier {
  private readonly cache = new Map<string, ConsoleUser>();

  constructor(private readonly opts: GoogleVerifierOptions) {}

  async verify(idToken: string): Promise<ConsoleUser> {
    const now = this.opts.now?.() ?? Date.now();
    const cached = this.cache.get(idToken);
    if (cached && cached.expiresAt > now) return cached;

    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const res = await fetchImpl(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`, {
      signal: AbortSignal.timeout(10_000),
    });
    const info = (await res.json().catch(() => ({}))) as TokenInfo;
    if (!res.ok || info.error) {
      throw new ConsoleAuthError('Google rejected the sign-in token', 'INVALID_TOKEN');
    }
    if (info.aud !== this.opts.clientId) {
      throw new ConsoleAuthError('Sign-in token was issued for a different application', 'INVALID_TOKEN');
    }
    const verified = info.email_verified === true || info.email_verified === 'true';
    const email = (info.email ?? '').toLowerCase();
    const domain = email.split('@')[1] ?? '';
    if (!verified || !email) {
      throw new ConsoleAuthError('Sign-in token has no verified email', 'INVALID_TOKEN');
    }
    // Both the hosted-domain claim and the address must match: hd alone can
    // be absent for some account types, and the address alone can be spoofed
    // by a lookalike domain only if we skipped hd.
    if (domain !== this.opts.allowedDomain || (info.hd ?? domain) !== this.opts.allowedDomain) {
      throw new ConsoleAuthError(`Only ${this.opts.allowedDomain} accounts may use the console`, 'WRONG_DOMAIN');
    }
    const expiresAt = info.exp ? Number.parseInt(info.exp, 10) * 1000 : now + 5 * 60_000;
    const user: ConsoleUser = { email, name: info.name ?? email, picture: info.picture ?? null, expiresAt };
    this.cache.set(idToken, user);
    if (this.cache.size > 500) this.sweep(now);
    return user;
  }

  sweep(now = Date.now()): void {
    for (const [token, user] of this.cache) {
      if (user.expiresAt <= now) this.cache.delete(token);
    }
  }
}
