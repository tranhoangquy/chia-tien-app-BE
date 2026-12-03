import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createPool, transaction } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { importLegacyFixture, manifestChecksum, planLegacyFixture,
  reconcileLegacyFixture, type LegacyFixtureManifest } from '../src/legacy_import.js';
import { createSession } from '../src/security.js';

/** Simulates the source write fence only; no Firebase SDK or real data. */
class FakeSourceAuthority {
  writable = true;
  writes = 0;
  write(): void {
    if (!this.writable) throw new Error('source_write_fenced');
    this.writes++;
  }
}

test('N-06 fake-data cutover: one write authority and rollback blocked after first Node write', async () => {
  const fixture = JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/legacy-import.v1.json'),
    'utf8')) as LegacyFixtureManifest;
  const suffix = randomUUID();
  const sourceUid = `guest/rehearsal:${suffix}`;
  const targetUid = `user/rehearsal:${suffix}`;
  fixture.manifestId = `n06-rehearsal-${suffix}`;
  fixture.records.accounts[0]!.uid = sourceUid;
  fixture.records.accounts[1]!.uid = targetUid;
  fixture.records.accounts[1]!.email = `rehearsal-${suffix}@example.test`;
  const group = fixture.records.groups[0]!;
  group.id = `group/rehearsal:${suffix}`;
  group.creatorUid = sourceUid;
  group.identities[0]!.accountUid = sourceUid;
  group.identities[1]!.accountUid = targetUid;
  group.memberships[0]!.uid = sourceUid;
  group.memberships[1]!.uid = targetUid;
  group.invites = [];
  fixture.checksumSha256 = manifestChecksum(fixture.records);
  const source = new FakeSourceAuthority();
  const db = createPool(readConfig());
  const app = buildApp(readConfig(), db);
  try {
    // Preflight and immutable source snapshot/manifest checksum.
    assert.deepEqual(planLegacyFixture(fixture).quarantine, []);
    const sourceSnapshot = structuredClone(fixture);
    source.write();
    const sourceWritesBeforeFence = source.writes;
    source.writable = false;
    assert.throws(() => source.write(), /source_write_fenced/);
    const dry = await importLegacyFixture(db, sourceSnapshot, true);
    assert.equal(dry.imported, false);
    const applied = await importLegacyFixture(db, sourceSnapshot, false);
    assert.equal(applied.imported, true);
    assert.deepEqual(await reconcileLegacyFixture(db, sourceSnapshot), []);
    assert.equal(source.writes, sourceWritesBeforeFence);

    // Open only the Node test cohort. The first committed Node mutation makes
    // a flag-only return to source unsafe: it lacks this new delta.
    const session = await transaction(db, (client) => createSession(client, sourceUid));
    const changed = await app.inject({ method: 'PATCH', url: `/v1/groups/${encodeURIComponent(group.id)}`,
      headers: { authorization: `Bearer ${session.accessToken}` },
      payload: { name: 'Node cohort write' } });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal((await db.query<{ name: string }>('SELECT name FROM groups WHERE id=$1',
      [group.id])).rows[0]?.name, 'Node cohort write');
    assert.equal(sourceSnapshot.records.groups[0]!.name, 'Đi biển');
    assert.throws(() => {
      if (sourceSnapshot.records.groups[0]!.name !== 'Node cohort write') {
        throw new Error('rollback_requires_delta_reconciliation_or_forward_fix');
      }
      source.writable = true;
    }, /rollback_requires_delta_reconciliation_or_forward_fix/);
    assert.equal(source.writable, false);
    assert.throws(() => source.write(), /source_write_fenced/);
  } finally {
    await db.query('DELETE FROM expenses WHERE group_id=$1', [group.id]);
    await db.query('DELETE FROM groups WHERE id=$1', [group.id]);
    await db.query('DELETE FROM accounts WHERE uid=ANY($1::text[])', [[sourceUid, targetUid]]);
    await db.query('DELETE FROM migration_map WHERE source_system=$1 AND source_path=$2',
      [fixture.source, fixture.manifestId]);
    await app.close();
    await db.end();
  }
});
