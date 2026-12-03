import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type JsonWebKey } from 'node:crypto';
import { test } from 'node:test';
import { verifyGoogleIdToken } from '../src/google_identity.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const trustedKey = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-key' } as JsonWebKey & { kid: string };
const now = 1_800_000_000;
const trust = { audiences: new Set(['tripi-test-ios']), keys: [trustedKey], nowSeconds: now };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function token(payload: Record<string, unknown>, header: Record<string, unknown> = {}) {
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'fixture-key', ...header })}.${encode({
    iss: 'https://accounts.google.com', aud: 'tripi-test-ios', sub: 'google-sub-123',
    exp: now + 300, iat: now - 1, email: 'same@example.test', email_verified: true, ...payload,
  })}`;
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
}

test('N-06 Google fixture: signed sub accepted; invalid signature, issuer, audience and time denied', () => {
  const authentic = token({});
  const pieces = authentic.split('.');
  const forged = `${pieces[0]}.${pieces[1]}.${pieces[2]![0] === 'A' ? 'B' : 'A'}${pieces[2]!.slice(1)}`;
  assert.deepEqual(verifyGoogleIdToken(token({}), trust), {
    subject: 'google-sub-123', email: 'same@example.test', emailVerified: true,
  });
  for (const invalid of [
    token({ aud: 'other-client' }), token({ iss: 'https://evil.example' }),
    token({ exp: now }), token({ iat: now + 61 }), token({ nbf: now + 61 }),
    token({ sub: '' }), token({}, { alg: 'none' }), token({}, { kid: 'other-key' }),
    forged,
  ]) assert.throws(() => verifyGoogleIdToken(invalid, trust), /google_token_invalid/);
  const differentSubject = verifyGoogleIdToken(token({ sub: 'other-google-sub', email: 'same@example.test' }), trust);
  assert.equal(differentSubject.subject, 'other-google-sub');
});

test('N-07 OIDC nonce binding and JWKS rotation fail closed', () => {
  const withNonce = token({ nonce: 'one-time-nonce' });
  assert.equal(verifyGoogleIdToken(withNonce, { ...trust, expectedNonce: 'one-time-nonce' }).subject,
    'google-sub-123');
  for (const invalid of [token({}), token({ nonce: 'wrong' })]) {
    assert.throws(() => verifyGoogleIdToken(invalid, { ...trust, expectedNonce: 'one-time-nonce' }),
      /google_token_invalid/);
  }
  assert.throws(() => verifyGoogleIdToken(withNonce, { ...trust, expectedNonce: '' }),
    /google_token_invalid/);
  assert.throws(() => verifyGoogleIdToken(withNonce, { ...trust, keys: [] }),
    /google_token_invalid/);
  assert.throws(() => verifyGoogleIdToken(withNonce, { ...trust, keys: [trustedKey, trustedKey] }),
    /google_token_invalid/);

  const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rotatedKey = { ...rotated.publicKey.export({ format: 'jwk' }), kid: 'rotated-key' } as
    JsonWebKey & { kid: string };
  const unsigned = `${encode({ alg: 'RS256', kid: 'rotated-key' })}.${encode({
    iss: 'https://accounts.google.com', aud: 'tripi-test-ios', sub: 'rotated-sub',
    exp: now + 300, iat: now - 1, nonce: 'one-time-nonce',
  })}`;
  const rotatedToken = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned),
    rotated.privateKey).toString('base64url')}`;
  assert.throws(() => verifyGoogleIdToken(rotatedToken, { ...trust, expectedNonce: 'one-time-nonce' }),
    /google_token_invalid/);
  assert.equal(verifyGoogleIdToken(rotatedToken, { ...trust, keys: [rotatedKey],
    expectedNonce: 'one-time-nonce' }).subject, 'rotated-sub');
});
