import { createRemoteJWKSet, decodeJwt, errors, jwtVerify } from 'jose';

/**
 * Sign-in for hosts that cannot send an API key (ChatGPT) or prefer not to (Claude).
 *
 * The authorization server issues one-hour access tokens. A host only refreshes one when it gets an
 * HTTP 401, so an expired token has to be caught here: upstream's 401 would surface as a tool error
 * inside a 200. This check decides that status code and nothing else. The Shumi API verifies the same
 * token again and is the authority on who the caller is.
 */

/** Both forms: the bare path, and the RFC 9728 one that repeats the resource's own path. */
export const metadataPaths = (mcpPath) => [
  '/.well-known/oauth-protected-resource',
  `/.well-known/oauth-protected-resource${mcpPath}`,
];

/** jose errors about fetching the keys. They say nothing about the token. */
const KEY_FETCH_ERRORS = new Set(['ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID', 'ERR_JOSE_GENERIC']);
const isVerdict = (err) => err instanceof errors.JOSEError && !KEY_FETCH_ERRORS.has(err.code);

/**
 * Returns `check(token)`:
 *   { oauth: false }                 not issued by our authorization server (an API key, a CLI login)
 *   { oauth: true, userId }          verified
 *   { oauth: true }                  keys unreachable: pass it on, upstream answers for it
 *   { oauth: true, invalid: reason } answer 401
 */
export function createTokenCheck({ issuer, audience }) {
  // Kept for a day, so an outage of the key endpoint does not slow every request down. A token signed
  // with a new key still triggers a refetch.
  const jwks = createRemoteJWKSet(new URL(`${issuer}/oauth2/jwks`), { timeoutDuration: 5000, cacheMaxAge: 86_400_000 });
  return async function check(token) {
    try {
      if (decodeJwt(token).iss !== issuer) return { oauth: false };
    } catch {
      return { oauth: false }; // not a JWT at all
    }
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer,
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'sub'],
      });
      return { oauth: true, userId: /^shumi_(\d+)$/.exec(payload.sub)?.[1] };
    } catch (err) {
      if (isVerdict(err)) return { oauth: true, invalid: err.code };
      process.stderr.write(`shumi-mcp(oauth): could not check a token: ${err?.message || err}\n`);
      return { oauth: true };
    }
  };
}

/**
 * The one permission a host has to ask for. Without it, hosts ask for everything the authorization server
 * offers (name, picture, email). Its description is what the user reads on the approval page. It must be a
 * default scope at the authorization server, which otherwise refuses the sign-in.
 */
export const SCOPE = 'shumi:read';

/** `WWW-Authenticate` for a 401. `invalid` is set when a token was sent but is no longer good. */
export function challenge(metadataUrl, invalid) {
  const error = invalid ? 'error="invalid_token", error_description="The access token expired or is invalid", ' : '';
  return `Bearer ${error}scope="${SCOPE}", resource_metadata="${metadataUrl}"`;
}
