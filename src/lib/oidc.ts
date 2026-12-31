import { createPublicKey, createVerify } from "node:crypto";

export type OidcDiscovery = { issuer?: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };
export type OidcClaims = { sub: string; email?: string; name?: string };
type Jwk = { kid?: string; kty?: string; [key: string]: unknown };

const FETCH_TIMEOUT_MS = 10_000;

let discoveryCache: (OidcDiscovery & { issuer: string }) | undefined;

export async function discoverOidc(issuer: string): Promise<OidcDiscovery> {
  if (discoveryCache?.issuer === issuer) return discoveryCache;
  const response = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error("Could not reach the identity provider.");
  const config = await response.json() as OidcDiscovery;
  if (!config.authorization_endpoint || !config.token_endpoint || !config.jwks_uri) throw new Error("Identity provider discovery document is incomplete.");
  if (config.issuer && config.issuer !== issuer) throw new Error("Identity provider issuer does not match OIDC_ISSUER.");
  discoveryCache = { issuer, ...config };
  return config;
}

export async function exchangeCodeForToken(tokenEndpoint: string, params: { code: string; clientId: string; clientSecret: string; redirectUri: string; codeVerifier: string }) {
  const body = new URLSearchParams({ grant_type: "authorization_code", code: params.code, redirect_uri: params.redirectUri, client_id: params.clientId, client_secret: params.clientSecret, code_verifier: params.codeVerifier });
  const response = await fetch(tokenEndpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error("Could not exchange the authorization code with the identity provider.");
  const payload = await response.json() as { id_token?: string };
  if (!payload.id_token) throw new Error("Identity provider did not return an ID token.");
  return payload.id_token;
}

export type VerifyOptions = { nonce?: string; now?: number; allowedDomains?: string[] };
const CLOCK_SKEW_SECONDS = 60;

/** Validates signature (RS256 via JWKS), issuer, audience/azp, exp/nbf/iat, nonce, and verified email domain. */
export async function verifyIdToken(idToken: string, issuer: string, audience: string, jwksUri: string, options: VerifyOptions = {}): Promise<OidcClaims> {
  const [headerB64, payloadB64, signatureB64, extra] = idToken.split(".");
  if (!headerB64 || !payloadB64 || !signatureB64 || extra !== undefined) throw new Error("Malformed ID token.");
  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch { throw new Error("Malformed ID token."); }
  if (header.alg !== "RS256") throw new Error("Only RS256-signed ID tokens are supported.");

  const jwksResponse = await fetch(jwksUri, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!jwksResponse.ok) throw new Error("Could not fetch the identity provider's signing keys.");
  const jwks = await jwksResponse.json() as { keys?: Jwk[] };
  const candidates = (jwks.keys ?? []).filter((key) => key.kty === "RSA" && (key.use === undefined || key.use === "sig"));
  const jwk = header.kid ? candidates.find((key) => key.kid === header.kid) : candidates.length === 1 ? candidates[0] : undefined;
  if (!jwk) throw new Error("Signing key not found for this ID token.");

  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  const validSignature = createVerify("RSA-SHA256").update(`${headerB64}.${payloadB64}`).verify(publicKey, Buffer.from(signatureB64, "base64url"));
  if (!validSignature) throw new Error("ID token signature is invalid.");

  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SECONDS < now) throw new Error("ID token has expired.");
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SECONDS > now) throw new Error("ID token is not valid yet.");
  if (typeof payload.iat === "number" && payload.iat - CLOCK_SKEW_SECONDS > now) throw new Error("ID token was issued in the future.");
  if (payload.iss !== issuer) throw new Error("ID token issuer does not match the configured identity provider.");
  const aud = payload.aud;
  const audienceOk = aud === audience || (Array.isArray(aud) && aud.includes(audience));
  if (!audienceOk) throw new Error("ID token audience does not match this application.");
  if (Array.isArray(aud) && aud.length > 1 && payload.azp !== audience) throw new Error("ID token authorized party does not match this application.");
  if (options.nonce !== undefined && payload.nonce !== options.nonce) throw new Error("ID token nonce does not match this sign-in.");
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("ID token is missing a subject claim.");

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : undefined;
  if (email && payload.email_verified === false) throw new Error("Your email address is not verified with the identity provider.");
  if (options.allowedDomains?.length) {
    const domain = email?.split("@")[1];
    if (!domain || !options.allowedDomains.includes(domain)) throw new Error("Your email domain is not allowed to sign in to this workspace.");
  }
  return { sub: payload.sub, email, name: typeof payload.name === "string" ? payload.name : undefined };
}

export function allowedSsoDomains(value = process.env.OIDC_ALLOWED_DOMAINS) {
  return (value ?? "").split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
}
