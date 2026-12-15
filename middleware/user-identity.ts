import type { Request, Response, NextFunction } from 'express';
import { createPublicKey, verify } from 'crypto';
import { logger } from '../utils/logger';

declare global {
  namespace Express {
    interface Request {
      verifiedUserId?: string;
      /**
       * Set when a token was presented but could not be checked, and the
       * request was allowed through *without* identity. See
       * `userIdentityMiddleware` — this is never set together with
       * `verifiedUserId`, and it only ever appears on stateless routes.
       */
      identityDegraded?: 'unavailable' | 'invalid';
    }
  }
}

/**
 * Identity could not be checked *because the checker was unavailable* — a
 * network failure, a timeout, or a malformed key set from the provider.
 *
 * This is deliberately not the same thing as "the token is invalid": the
 * request is still denied (nothing is verified, so nothing private is read),
 * but the caller is told to retry instead of being told to sign in again. See
 * `userIdentityMiddleware` for why that distinction matters in production.
 */
export class IdentityUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentityUnavailableError';
  }
}

/** How long fetched signing keys are reused without asking the provider again. */
const JWK_TTL_MS = 5 * 60 * 1000;
/**
 * How long cached signing keys may still be used when the provider cannot be
 * reached at all. They are public keys for a project we already verified
 * against, so they can only ever *reject* signatures they do not match; the
 * window exists so a rotated-out key cannot be honoured forever.
 */
const JWK_STALE_FALLBACK_MS = 24 * 60 * 60 * 1000;
/** A cold container's first TLS handshake to Google is the usual suspect. */
const JWK_TIMEOUT_MS = 4_000;
/** One retry: a single transient failure must not look like a bad token. */
const JWK_ATTEMPTS = 2;

const FIREBASE_JWK_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let firebaseKeys: { project: string; keys: any[]; fetchedAt: number; expires: number } | undefined;

/** Test hook: forget cached signing keys so each case starts from cold. */
export function __resetIdentityCacheForTests(): void {
  firebaseKeys = undefined;
}

/**
 * Test hook: move the cached keys `ms` back in time, so a case can reach the
 * "past the refresh window but still usable" state without sleeping.
 */
export function __ageIdentityKeysForTests(ms: number): void {
  if (!firebaseKeys) return;
  firebaseKeys.fetchedAt -= ms;
  firebaseKeys.expires -= ms;
}

async function fetchFirebaseKeysOnce(): Promise<any[]> {
  let res: globalThis.Response;
  try {
    res = await fetch(FIREBASE_JWK_URL, { signal: AbortSignal.timeout(JWK_TIMEOUT_MS) });
  } catch (error) {
    // Timeout, DNS failure, TLS failure, offline container.
    throw new IdentityUnavailableError(
      `Identity key fetch failed: ${error instanceof Error ? error.message : 'network error'}`,
    );
  }
  if (!res.ok) throw new IdentityUnavailableError(`Identity key endpoint returned ${res.status}`);
  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new IdentityUnavailableError('Identity key endpoint returned a non-JSON body');
  }
  if (!Array.isArray(data?.keys)) throw new IdentityUnavailableError('Identity key endpoint returned malformed keys');
  return data.keys;
}

/**
 * Fetch the project's signing keys, retrying once, and fall back to keys
 * already cached for the same project when the provider is unreachable.
 *
 * Only infrastructure failures become `IdentityUnavailableError`; a key set
 * that simply does not contain the token's `kid` is a token problem and is
 * handled by the caller.
 */
async function loadFirebaseKeys(project: string): Promise<any[]> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= JWK_ATTEMPTS; attempt++) {
    try {
      return await fetchFirebaseKeysOnce();
    } catch (error) {
      lastError = error;
    }
  }
  if (
    firebaseKeys &&
    firebaseKeys.project === project &&
    Date.now() - firebaseKeys.fetchedAt <= JWK_STALE_FALLBACK_MS
  ) {
    logger.warn('Identity key endpoint unavailable; verifying against cached keys', {
      project,
      ageMs: Date.now() - firebaseKeys.fetchedAt,
      reason: lastError instanceof Error ? lastError.message : 'unknown error',
    });
    firebaseKeys.expires = Date.now() + JWK_TTL_MS;
    return firebaseKeys.keys;
  }
  throw lastError instanceof IdentityUnavailableError
    ? lastError
    : new IdentityUnavailableError('Identity key fetch failed');
}

/**
 * Verify identity against a configured authority, never a caller-supplied userId.
 *
 * Throws `IdentityUnavailableError` when the authority could not be reached,
 * and a plain `Error` when the token itself is not acceptable. Callers must
 * treat both as "not verified"; only the status code differs.
 */
export async function verifyUserToken(token: string): Promise<string> {
  const provider = process.env.USER_AUTH_PROVIDER || (process.env.FIREBASE_PROJECT_ID ? 'firebase' : 'supabase');
  if (provider === 'firebase') {
    const project = process.env.FIREBASE_PROJECT_ID;
    if (!project) throw new IdentityUnavailableError('Identity provider not configured');
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('Invalid token');
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Invalid algorithm');
    if (!firebaseKeys || firebaseKeys.project !== project || firebaseKeys.expires < Date.now()) {
      const keys = await loadFirebaseKeys(project);
      firebaseKeys = { project, keys, fetchedAt: Date.now(), expires: Date.now() + JWK_TTL_MS };
    }
    const jwk = firebaseKeys.keys.find(key => key.kid === header.kid && key.kty === 'RSA');
    if (!jwk || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) throw new Error('Invalid signature');
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    const now = Date.now() / 1000;
    if (claims.iss !== `https://securetoken.google.com/${project}` || claims.aud !== project ||
      typeof claims.exp !== 'number' || claims.exp <= now || typeof claims.iat !== 'number' || claims.iat > now + 60 ||
      typeof claims.auth_time !== 'number' || claims.auth_time > now + 60 ||
      typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128) throw new Error('Invalid claims');
    return claims.sub;
  }
  if (provider !== 'supabase') throw new IdentityUnavailableError('Unsupported identity provider');
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new IdentityUnavailableError('Identity provider not configured');
  let res: globalThis.Response;
  try {
    res = await fetch(`${url.replace(/\/$/, '')}/auth/v1/user`, {
      headers: { apikey: key, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(JWK_TIMEOUT_MS),
    });
  } catch (error) {
    throw new IdentityUnavailableError(
      `Identity provider fetch failed: ${error instanceof Error ? error.message : 'network error'}`,
    );
  }
  // A 5xx from the provider says nothing about the token; a 401/403 does.
  if (res.status >= 500) throw new IdentityUnavailableError(`Identity provider returned ${res.status}`);
  if (!res.ok) throw new Error('Invalid identity');
  const user: any = await res.json();
  if (typeof user.id !== 'string' || !user.id || user.role === 'service_role') throw new Error('Invalid user');
  return user.id;
}

export function userIdentityMiddleware(verifier = verifyUserToken) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.path === '/health' || req.path.startsWith('/health/')) { next(); return; }
    // Public knowledge from conversations is quarantined, including direct APIs.
    if (/^\/memory\/knowledge(?:\/|$)/.test(req.path)) {
      res.status(403).json({ error: 'SHARED_KNOWLEDGE_QUARANTINED' }); return;
    }
    const token = req.headers['x-user-token'];
    const claimed = [req.body?.userId, req.query?.userId].filter(value => value !== undefined);
    const privateRoute = /^\/(?:memory|documents)(?:\/|$)/.test(req.path);
    if (!token) {
      if (claimed.length || privateRoute) { res.status(401).json({ error: 'USER_AUTH_REQUIRED', message: 'Send a signed user ID/access token in X-User-Token. A shared API key is not a user identity.' }); return; }
      next(); return; // Stateless chat is allowed; no userId means no private memory.
    }
    if (typeof token !== 'string' || token.length > 16_384) { res.status(401).json({ error: 'INVALID_USER_TOKEN' }); return; }
    try {
      const uid = await verifier(token.replace(/^Bearer /i, ''));
      if (!uid || claimed.some(value => typeof value !== 'string' || value !== uid)) {
        res.status(403).json({ error: 'USER_ID_MISMATCH' }); return;
      }
      req.verifiedUserId = uid;
      next();
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      const outage = error instanceof IdentityUnavailableError;

      /*
       * A stateless feature must not go dark because identity could not be
       * checked.
       *
       * When the token cannot be verified — the parser is down, the key set is
       * unreachable, the token is stale — the honest thing to do with a public
       * request is to serve it with *no* identity, exactly as if the browser
       * had sent no token at all. Nothing private is read or written either
       * way, so this gives away no access; it only stops a failed sign-in check
       * from breaking chat. The client is told, through the response, that this
       * answer is anonymous.
       *
       * Two cases still fail closed, because "anonymous" is not a safe reading
       * of them:
       *   • private routes (`/memory`, `/documents`) are exactly what the token
       *     is for, and a silently anonymous answer would look like data loss;
       *   • a request that *claims* a userId is asking to act as someone. It
       *     cannot be honoured without proof, and it must not be quietly served
       *     as a different (anonymous) caller either.
       */
      if (!privateRoute && claimed.length === 0) {
        req.identityDegraded = outage ? 'unavailable' : 'invalid';
        logger.warn('Identity not verified — serving the request anonymously', {
          path: req.originalUrl, requestId: req.requestId, reason,
        });
        next();
        return;
      }

      /*
       * An outage is not a bad session.
       *
       * Reporting "identity unavailable" as `401 INVALID_USER_TOKEN` is what
       * made a cold backend (whose signing-key fetch timed out) look like a
       * signed-out browser: the client refreshed its perfectly good token,
       * retried, was rejected again, and told the user to sign in. Verified
       * requests are still refused — `verifiedUserId` is never set on this
       * path — but the caller can retry instead of re-authenticating.
       */
      if (outage) {
        logger.warn('User identity unavailable — request refused, retry suggested', {
          path: req.originalUrl, requestId: req.requestId, reason,
        });
        res.setHeader('Retry-After', '1');
        res.status(503).json({
          error: 'IDENTITY_UNAVAILABLE',
          message: 'Sign-in could not be verified right now. Please retry — you do not need to sign in again.',
          retryable: true,
          requestId: req.requestId,
        });
        return;
      }
      // Logged without the token: the reason is enough to tell a bad signature
      // from an expired or mismatched claim, and a token in a log is a leak.
      logger.warn('User identity rejected', { path: req.originalUrl, requestId: req.requestId, reason });
      res.status(401).json({ error: 'INVALID_USER_TOKEN', message: 'User identity could not be verified. No private data was accessed.' });
    }
  };
}

/** Repeat ownership checks after route params/multipart fields are parsed. */
export function requireOwnedUser(req: Request, res: Response): string | undefined {
  const uid = req.verifiedUserId;
  if (!uid) { res.status(401).json({ error: 'USER_AUTH_REQUIRED' }); return; }
  const claims = [req.params?.userId, req.body?.userId, req.query?.userId].filter(value => value !== undefined);
  if (claims.some(value => typeof value !== 'string' || value !== uid)) { res.status(403).json({ error: 'USER_ID_MISMATCH' }); return; }
  return uid;
}
