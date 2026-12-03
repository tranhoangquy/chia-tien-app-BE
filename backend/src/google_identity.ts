import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';

export type GoogleTrust = {
  audiences: ReadonlySet<string>;
  keys: ReadonlyArray<JsonWebKey & { kid: string }>;
  nowSeconds?: number;
  expectedNonce?: string;
};

export type VerifiedGoogleIdentity = { subject: string; email: string | null; emailVerified: boolean };

function fail(): never { throw new Error('google_token_invalid'); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  return value as Record<string, unknown>;
}
function decode(segment: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) fail();
  try { return record(JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))); }
  catch { return fail(); }
}

// Only the signed Google subject is an account identity. Email is display or
// notification data, never an account-linking key. The caller must inject a
// trusted Google JWKS snapshot; no client-supplied key is accepted.
export function verifyGoogleIdToken(token: string, trust: GoogleTrust): VerifiedGoogleIdentity {
  if (token.length > 8192 || trust.audiences.size === 0) fail();
  const segments = token.split('.');
  if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2] ||
    !/^[A-Za-z0-9_-]+$/.test(segments[2])) fail();
  const header = decode(segments[0]);
  const body = decode(segments[1]);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' ||
    (header.typ !== undefined && header.typ !== 'JWT')) fail();
  const matchingKeys = trust.keys.filter((item) => item.kid === header.kid && item.kty === 'RSA');
  // A duplicate kid in a JWKS snapshot is ambiguous. Never guess which key
  // signs a token, even when one happens to verify.
  if (matchingKeys.length !== 1) fail();
  const key = matchingKeys[0]!;
  try {
    const publicKey = createPublicKey({ key, format: 'jwk' });
    if (!verify('RSA-SHA256', Buffer.from(`${segments[0]}.${segments[1]}`),
      publicKey, Buffer.from(segments[2], 'base64url'))) fail();
  } catch { fail(); }
  const now = trust.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (body.iss !== 'accounts.google.com' && body.iss !== 'https://accounts.google.com') fail();
  if (typeof body.aud !== 'string' || !trust.audiences.has(body.aud)) fail();
  if (typeof body.exp !== 'number' || !Number.isInteger(body.exp) || body.exp <= now) fail();
  if (typeof body.iat !== 'number' || !Number.isInteger(body.iat) || body.iat > now + 60) fail();
  if (body.nbf !== undefined && (typeof body.nbf !== 'number' || body.nbf > now + 60)) fail();
  if (typeof body.sub !== 'string' || body.sub.length < 1 || body.sub.length > 255) fail();
  if (trust.expectedNonce !== undefined &&
    (trust.expectedNonce.length === 0 || body.nonce !== trust.expectedNonce)) fail();
  return { subject: body.sub, email: typeof body.email === 'string' ? body.email : null,
    emailVerified: body.email_verified === true };
}
