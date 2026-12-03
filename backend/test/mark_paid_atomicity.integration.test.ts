import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { buildApp } from '../src/http.js';

const config = readConfig();
const db = createPool(config);
const app = buildApp(config, db);
const adminUser = process.env.TRIPI_MIGRATION_ADMIN_USER;
if (!adminUser) throw new Error('N-03 mark-paid test requires test database migration admin');
const admin = new pg.Pool({ host: config.pgHost, port: config.pgPort, database: config.pgDatabase,
  user: adminUser, password: process.env.TRIPI_MIGRATION_PASSWORD });

test('N-03 PENDING delete + PAID insert is atomic, immutable and idempotent', async () => {
  let uid: string | undefined;
  let groupId: string | undefined;
  let triggerInstalled = false;
  try {
    const guest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
      remoteAddress: `2001:db8:${randomUUID().slice(0, 4)}::1` });
    assert.equal(guest.statusCode, 201, guest.body);
    uid = guest.json<any>().account.uid;
    const headers = { authorization: `Bearer ${guest.json<any>().session.accessToken}` };
    const group = await app.inject({ method: 'POST', url: '/v1/groups',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: { name: 'N03 atomic paid', icon: '🧾', firstMemberName: 'Payer' } });
    assert.equal(group.statusCode, 201, group.body);
    groupId = group.json<any>().group.id;
    const payerId = group.json<any>().members[0].id;
    const other = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/members`,
      headers, payload: { name: 'Other' } });
    assert.equal(other.statusCode, 201, other.body);
    const expense = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/expenses`,
      headers: { ...headers, 'idempotency-key': randomUUID(), 'if-match': '1' },
      payload: { title: 'Atomic test', amount: '101', paidByMemberId: payerId,
        participants: [{ memberId: payerId, included: true },
          { memberId: other.json<any>().id, included: true }] } });
    assert.equal(expense.statusCode, 201, expense.body);
    const pending = expense.json<any>().settlements[0];
    assert.equal(pending.status, 'pending');
    assert.match(pending.id, /^[0-9a-f-]{36}$/);
    const revisionBefore = expense.json<any>().accountingRevision;
    const countBefore = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM outbox_events WHERE group_id=$1', [groupId]);

    // Test-only trigger in this isolated fake-data database. It fails precisely
    // this settlement's INSERT after production code deleted its PENDING row.
    await admin.query(`CREATE FUNCTION tripi_n03_fail_paid_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id='${pending.id}' AND NEW.status='paid' THEN
        PERFORM pg_sleep(0.7);
        RAISE EXCEPTION 'N03 injected paid insert failure';
      END IF; RETURN NEW; END $$`);
    await admin.query(`CREATE TRIGGER tripi_n03_fail_paid_insert BEFORE INSERT ON settlements
      FOR EACH ROW EXECUTE FUNCTION tripi_n03_fail_paid_insert()`);
    triggerInstalled = true;
    const marking = app.inject({ method: 'POST',
      url: `/v1/groups/${groupId}/settlements/${pending.id}/mark-paid`, headers });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const observed = await db.query<{ status: string }>(
      'SELECT status FROM settlements WHERE group_id=$1 AND id=$2', [groupId, pending.id]);
    assert.equal(observed.rows[0]?.status, 'pending', 'other connection must not see intermediate delete');
    const failed = await marking;
    assert.equal(failed.statusCode, 500, failed.body);
    const afterFailure = await db.query<{ status: string; paid_at: Date | null }>(
      'SELECT status,paid_at FROM settlements WHERE group_id=$1 AND id=$2', [groupId, pending.id]);
    assert.equal(afterFailure.rows[0]?.status, 'pending');
    assert.equal(afterFailure.rows[0]?.paid_at, null);
    const unchanged = await db.query<{ accounting_revision: string }>(
      'SELECT accounting_revision FROM groups WHERE id=$1', [groupId]);
    assert.equal(unchanged.rows[0]?.accounting_revision, revisionBefore);
    const countAfterFailure = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM outbox_events WHERE group_id=$1', [groupId]);
    assert.equal(countAfterFailure.rows[0]!.count, countBefore.rows[0]!.count);

    await admin.query('DROP TRIGGER tripi_n03_fail_paid_insert ON settlements');
    await admin.query('DROP FUNCTION tripi_n03_fail_paid_insert()');
    triggerInstalled = false;
    const mark = () => app.inject({ method: 'POST',
      url: `/v1/groups/${groupId}/settlements/${pending.id}/mark-paid`, headers });
    const [first, second] = await Promise.all([mark(), mark()]);
    assert.deepEqual([first.statusCode, second.statusCode], [200, 200]);
    const paid = first.json<any>();
    assert.equal(paid.id, pending.id);
    assert.equal(paid.amount, pending.amount);
    assert.equal(paid.fromMemberId, pending.fromMemberId);
    assert.equal(paid.toMemberId, pending.toMemberId);
    assert.equal(paid.fromMemberName, pending.fromMemberName);
    assert.equal(paid.toMemberName, pending.toMemberName);
    assert.equal(paid.createdAt, pending.createdAt);
    assert.equal(paid.paidAt, second.json<any>().paidAt);
    assert.equal((await mark()).json<any>().paidAt, paid.paidAt);
    const paidEvent = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM outbox_events WHERE group_id=$1 AND kind='settlement.paid'", [groupId]);
    assert.equal(paidEvent.rows[0]!.count, 1);
    await assert.rejects(db.query("UPDATE settlements SET amount=1 WHERE group_id=$1 AND id=$2 AND status='paid'",
      [groupId, pending.id]), (error: any) => error.code === '23514');
    await assert.rejects(db.query("DELETE FROM settlements WHERE group_id=$1 AND id=$2 AND status='paid'",
      [groupId, pending.id]), (error: any) => error.code === '23514');
  } finally {
    if (triggerInstalled) {
      await admin.query('DROP TRIGGER IF EXISTS tripi_n03_fail_paid_insert ON settlements');
      await admin.query('DROP FUNCTION IF EXISTS tripi_n03_fail_paid_insert()');
    }
    if (groupId) {
      await db.query('DELETE FROM expenses WHERE group_id=$1', [groupId]);
      await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    }
    if (uid) await db.query('DELETE FROM accounts WHERE uid=$1', [uid]);
    await app.close();
    await db.end();
    await admin.end();
  }
});
