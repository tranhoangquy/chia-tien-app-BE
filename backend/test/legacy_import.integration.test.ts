import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { importLegacyFixture, manifestChecksum, planLegacyFixture,
  reconcileLegacyFixture, type LegacyFixtureManifest } from '../src/legacy_import.js';

const fixture = JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/legacy-import.v1.json'),
  'utf8')) as LegacyFixtureManifest;
const db = createPool(readConfig());

test('N-06 synthetic import: checksum, dry-run, quarantine, idempotency and reconciliation', async (suite) => {
  const group = fixture.records.groups[0]!;
  try {
    await suite.test('dry-run writes nothing and checksum mismatch fails closed', async () => {
      const plan = planLegacyFixture(fixture);
      assert.equal(plan.quarantine.length, 0, JSON.stringify(plan.quarantine));
      const dry = await importLegacyFixture(db, fixture, true);
      assert.equal(dry.imported, false);
      assert.equal((await db.query('SELECT 1 FROM groups WHERE id=$1', [group.id])).rowCount, 0);
      const corrupted = structuredClone(fixture);
      corrupted.records.groups[0]!.expenses[0]!.amount = '3';
      await assert.rejects(importLegacyFixture(db, corrupted, false), /manifest_checksum_or_schema_invalid/);
      assert.equal((await db.query('SELECT 1 FROM accounts WHERE uid=$1',
        [fixture.records.accounts[0]!.uid])).rowCount, 0);
    });
    await suite.test('orphan/ambiguous record quarantined with zero writes', async () => {
      const invalid = structuredClone(fixture);
      invalid.records.groups[0]!.expenses[0]!.participants[0]!.memberId = 'orphan/未知';
      invalid.checksumSha256 = manifestChecksum(invalid.records);
      const result = await importLegacyFixture(db, invalid, false);
      assert.equal(result.imported, false);
      assert.equal(result.quarantine.length, 1);
      assert.equal((await db.query('SELECT 1 FROM groups WHERE id=$1', [group.id])).rowCount, 0);
    });
    await suite.test('mid-import database conflict rolls back every earlier insert', async () => {
      const registered = fixture.records.accounts.find((item) => item.kind === 'registered')!;
      const blockerUid = `n07-email-conflict-${randomUUID()}`;
      await db.query(`INSERT INTO accounts(uid,kind,email,email_key,migration_state)
        VALUES ($1,'registered',$2,$2,'migration_pending')`, [blockerUid, registered.email]);
      try {
        await assert.rejects(importLegacyFixture(db, fixture, false));
        assert.equal((await db.query('SELECT 1 FROM accounts WHERE uid=$1',
          [fixture.records.accounts[0]!.uid])).rowCount, 0);
        assert.equal((await db.query('SELECT 1 FROM groups WHERE id=$1', [group.id])).rowCount, 0);
        assert.equal((await db.query(`SELECT 1 FROM migration_map WHERE source_system=$1 AND source_path=$2`,
          [fixture.source, fixture.manifestId])).rowCount, 0);
      } finally {
        await db.query('DELETE FROM accounts WHERE uid=$1', [blockerUid]);
      }
    });
    await suite.test('legacy UID already present is quarantined, never merged by email/name', async () => {
      const account = fixture.records.accounts[0]!;
      await db.query(`INSERT INTO accounts(uid,kind,profile_name) VALUES ($1,'guest','Different owner')`,
        [account.uid]);
      try {
        const result = await importLegacyFixture(db, fixture, false);
        assert.equal(result.imported, false);
        assert.deepEqual(result.quarantine, [
          { path: `accounts/${account.uid}`, reason: 'target_identity_collision' },
        ]);
        assert.equal((await db.query('SELECT 1 FROM groups WHERE id=$1', [group.id])).rowCount, 0);
      } finally {
        await db.query('DELETE FROM accounts WHERE uid=$1', [account.uid]);
      }
    });
    await suite.test('import on PostgreSQL preserves legacy IDs, big VND, PAID and access', async () => {
      const applied = await importLegacyFixture(db, fixture, false);
      assert.equal(applied.imported, true);
      assert.equal(applied.alreadyApplied, false);
      assert.deepEqual(await reconcileLegacyFixture(db, fixture), []);
      const repeated = await importLegacyFixture(db, fixture, false);
      assert.equal(repeated.alreadyApplied, true);
      const accounts = await db.query<{ uid: string; migration_state: string }>(
        'SELECT uid,migration_state FROM accounts WHERE uid=ANY($1::text[]) ORDER BY uid',
        [fixture.records.accounts.map((item) => item.uid)]);
      assert.deepEqual(accounts.rows, [
        { uid: 'guest/À:1', migration_state: 'active' },
        { uid: 'user:β/2', migration_state: 'migration_pending' },
      ]);
      const participants = await db.query<{ member_id: string; final_owed_amount: string }>(
        `SELECT member_id,final_owed_amount::text FROM expense_participants
         WHERE group_id=$1 ORDER BY position`, [group.id]);
      assert.deepEqual(participants.rows.map((row) => row.final_owed_amount),
        ['4503599627370496', '4503599627370497']);
      assert.equal((await db.query(`SELECT 1 FROM member_identities WHERE group_id=$1
        AND member_id='removed member/旧'`, [group.id])).rowCount, 1);
      assert.equal((await db.query(`SELECT 1 FROM active_members WHERE group_id=$1
        AND member_id='removed member/旧'`, [group.id])).rowCount, 0);
      const pending = await db.query<{ amount: string }>(
        `SELECT amount::text FROM settlements WHERE group_id=$1 AND status='pending'`, [group.id]);
      assert.equal(pending.rows[0]?.amount, '1');
      const ownership = await db.query<{ creator_uid: string; slot_no: number }>(
        `SELECT g.creator_uid,s.slot_no FROM groups g JOIN guest_group_slots s ON s.group_id=g.id
         WHERE g.id=$1`, [group.id]);
      assert.deepEqual(ownership.rows[0], { creator_uid: 'guest/À:1', slot_no: 0 });
    });
    await suite.test('tampering after import is detected; checksum collision is denied', async () => {
      await db.query(`UPDATE expenses SET title='Tampered' WHERE group_id=$1`, [group.id]);
      const issues = await reconcileLegacyFixture(db, fixture);
      assert.ok(issues.includes(`${group.id}:expense_values`));
      await db.query(`UPDATE expenses SET title=$2 WHERE group_id=$1`,
        [group.id, group.expenses[0]!.title]);
      const different = structuredClone(fixture);
      different.records.groups[0]!.name = 'Changed';
      different.checksumSha256 = manifestChecksum(different.records);
      await assert.rejects(importLegacyFixture(db, different, false), /manifest_mapping_conflict/);
      assert.deepEqual(await reconcileLegacyFixture(db, fixture), []);
    });
    await suite.test('reconciliation detects account, group, historical Member and quota drift', async () => {
      const guest = fixture.records.accounts.find((item) => item.kind === 'guest')!;
      try {
        await db.query('UPDATE accounts SET profile_name=$2 WHERE uid=$1', [guest.uid, 'Wrong profile']);
        await db.query('UPDATE groups SET name=$2,icon=$3 WHERE id=$1',
          [group.id, 'Wrong group', '❌']);
        await db.query('UPDATE member_identities SET last_known_name=$3 WHERE group_id=$1 AND member_id=$2',
          [group.id, 'removed member/旧', 'Wrong old name']);
        await db.query('UPDATE guest_group_slots SET slot_no=1 WHERE group_id=$1', [group.id]);
        const issues = await reconcileLegacyFixture(db, fixture);
        assert.ok(issues.includes(`accounts/${guest.uid}:profile`), JSON.stringify(issues));
        assert.ok(issues.includes(`${group.id}:group`), JSON.stringify(issues));
        assert.ok(issues.includes(`${group.id}:identities`), JSON.stringify(issues));
        assert.ok(issues.includes(`${group.id}:quota`), JSON.stringify(issues));
      } finally {
        await db.query('UPDATE accounts SET profile_name=$2 WHERE uid=$1', [guest.uid, guest.myName]);
        await db.query('UPDATE groups SET name=$2,icon=$3 WHERE id=$1',
          [group.id, group.name, group.icon]);
        await db.query('UPDATE member_identities SET last_known_name=$3 WHERE group_id=$1 AND member_id=$2',
          [group.id, 'removed member/旧', 'Bạn']);
        await db.query('UPDATE guest_group_slots SET slot_no=$2 WHERE group_id=$1', [group.id, group.slotNo]);
      }
      assert.deepEqual(await reconcileLegacyFixture(db, fixture), []);
    });
  } finally {
    await db.query('DELETE FROM expenses WHERE group_id=$1', [group.id]);
    await db.query('DELETE FROM groups WHERE id=$1', [group.id]);
    await db.query('DELETE FROM accounts WHERE uid=ANY($1::text[])',
      [fixture.records.accounts.map((item) => item.uid)]);
    await db.query(`DELETE FROM migration_map WHERE source_system=$1 AND source_path=$2`,
      [fixture.source, fixture.manifestId]);
    await db.end();
  }
});
