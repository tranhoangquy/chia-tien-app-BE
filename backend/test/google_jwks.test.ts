import assert from 'node:assert/strict';
import { generateKeyPairSync, type JsonWebKey } from 'node:crypto';
import { test } from 'node:test';
import { GoogleJwksCache } from '../src/google_jwks.js';

const audience = '123456-testclient.apps.googleusercontent.com';
function key(kid: string): JsonWebKey & { kid: string } {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig' };
}

test('Google JWKS runtime loads only fixed Google URL, rotates and expires closed', async () => {
  let now = 1000;
  let active = key('first');
  const urls: string[] = [];
  const cache = new GoogleJwksCache(audience, async (url) => {
    urls.push(url);
    return new Response(JSON.stringify({ keys: [active] }), {
      headers: { 'cache-control': 'public, max-age=60' },
    });
  }, () => now);
  assert.deepEqual(cache.trust.keys, []);
  await cache.refresh();
  assert.deepEqual(cache.trust.keys, [active]);
  active = key('second');
  await cache.refresh();
  assert.deepEqual(cache.trust.keys, [active]);
  now += 60_000;
  assert.deepEqual(cache.trust.keys, []);
  assert.deepEqual(urls, [
    'https://www.googleapis.com/oauth2/v3/certs',
    'https://www.googleapis.com/oauth2/v3/certs',
  ]);
});

test('Google JWKS runtime rejects malformed/duplicate keys and never trusts stale keys', async () => {
  let now = 0;
  let response: Response = new Response(JSON.stringify({ keys: [key('valid')] }), {
    headers: { 'cache-control': 'max-age=30' },
  });
  const cache = new GoogleJwksCache(audience, async () => response, () => now);
  await cache.refresh();
  assert.equal(cache.trust.keys.length, 1);
  const duplicate = key('same');
  response = new Response(JSON.stringify({ keys: [duplicate, duplicate] }));
  await assert.rejects(cache.refresh(), /Invalid Google signing keys/);
  assert.equal(cache.trust.keys.length, 1);
  now = 30_000;
  assert.deepEqual(cache.trust.keys, []);
  response = new Response(JSON.stringify({ keys: [{ kid: 'bad', kty: 'oct' }] }));
  await assert.rejects(cache.refresh(), /Invalid Google signing keys/);
  assert.deepEqual(cache.trust.keys, []);
  assert.throws(() => new GoogleJwksCache('untrusted-audience'), /Invalid Google OAuth audience/);
});
