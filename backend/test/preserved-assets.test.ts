import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

type AssetManifest = { formatVersion: number; assets: Record<string, string> };
const root = process.cwd();
const manifest = JSON.parse(readFileSync(
  resolve(root, 'test/fixtures/preserved-assets.v1.json'), 'utf8',
)) as AssetManifest;

test('N-00 preserves every SQL migration, SQL regression and migration tool byte-for-byte', () => {
  assert.equal(manifest.formatVersion, 1);
  assert.equal(Object.keys(manifest.assets).length, 13);
  for (const [path, expected] of Object.entries(manifest.assets)) {
    assert.match(expected, /^[a-f0-9]{64}$/);
    const actual = createHash('sha256')
      .update(readFileSync(resolve(root, path))).digest('hex');
    assert.equal(actual, expected, path);
  }
});

test('OpenAPI marks N-03 SSE, business routes and decimal-string money', () => {
  const contract = readFileSync(resolve(root, 'openapi.yaml'), 'utf8');
  assert.match(contract, /N-03 implements local\/test business routes/);
  assert.match(contract, /\/v1\/events:[\s\S]*x-implementation-status: implemented-local-test/);
  assert.match(contract, /\/health\/live:/);
  assert.match(contract, /\/v1\/auth\/guest:/);
  assert.match(contract, /\/v1\/groups:/);
  assert.match(contract, /\/v1\/groups\/\{groupId\}\/balances:/);
  assert.match(contract, /\/v1\/groups\/\{groupId\}\/expenses:/);
  assert.match(contract, /\/v1\/groups\/\{groupId\}\/settlements:/);
  assert.match(contract, /\/v1\/invites\/\{token\}\/join:/);
  assert.match(contract, /PositiveVnd:\s+type: string/);
  assert.match(contract, /totalExpenseVnd: \{\$ref: '#\/components\/schemas\/Vnd'\}/);
});
