import { SignJWT, jwtVerify } from 'jose';

/** Fixed JWT issuer and audience constants so deployments cannot misconfigure them. */
export const JWT_ISSUER = 'xeno-api';
export const JWT_AUDIENCE = 'xeno-dashboard';
export const CUSTOMER_TOKEN_TYPE = 'customer';

/** Verified claims extracted from a customer access JWT. */
export interface CustomerJwtClaims {
  userId: string;
  tenantId: string;
  tokenVersion: number;
  type: typeof CUSTOMER_TOKEN_TYPE;
}

export interface SignCustomerJwtArgs {
  userId: string;
  tenantId: string;
  tokenVersion: number;
  secret: string;
  ttlSeconds: number;
}

const encoder = new TextEncoder();

/** Sign a short-lived HS256 customer access JWT with pinned algorithm and claims. */
export async function signCustomerAccessToken(args: SignCustomerJwtArgs): Promise<string> {
  const key = encoder.encode(args.secret);
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tid: args.tenantId,
    tv: args.tokenVersion,
    type: CUSTOMER_TOKEN_TYPE,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(args.userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + args.ttlSeconds)
    .sign(key);
}

/**
 * Verify a customer access JWT with strict HS256 pinning, issuer, audience,
 * expiry, and required claims (`sub`, `tid`, `tv`, `type === 'customer'`).
 * Returns null on any invalid or expired token.
 */
export async function verifyCustomerAccessToken(
  token: string,
  secret: string,
): Promise<CustomerJwtClaims | null> {
  try {
    const key = encoder.encode(secret);
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });

    const userId = typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : null;
    const tenantId = typeof payload.tid === 'string' && payload.tid.length > 0 ? payload.tid : null;
    const tokenVersion =
      typeof payload.tv === 'number' && Number.isInteger(payload.tv) && payload.tv > 0
        ? payload.tv
        : null;
    const type = payload.type === CUSTOMER_TOKEN_TYPE ? CUSTOMER_TOKEN_TYPE : null;

    if (!userId || !tenantId || !tokenVersion || !type) {
      return null;
    }

    return { userId, tenantId, tokenVersion, type };
  } catch {
    return null;
  }
}
