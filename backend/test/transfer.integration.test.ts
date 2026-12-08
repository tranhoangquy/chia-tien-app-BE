import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { makeToken } from '../src/security.js';
import { registerGuestFixture, registrationTestMailKey } from './support/register_fixture.js';

const config = readConfig();
const db = createPool(config);
const app = buildApp(config, db, registrationTestMailKey);
const suffix = randomUUID();
const createdAccounts: string[] = [];
const createdGroups: string[] = [];
const password = 'Transfer target password 123!';
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const ip = `2001:db8:${suffix.slice(0, 4)}:${suffix.slice(5, 9)}::6`;
type Auth = { account: { uid: string }; session: { accessToken: string } };

async function guest(): Promise<Auth> {
  const response = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {}, remoteAddress: ip });
  assert.equal(response.statusCode, 201, response.body);
  const result = response.json<Auth>();
  createdAccounts.push(result.account.uid);
  return result;
}
async function registered(email: string): Promise<Auth> {
  const start = await guest();
  const response = await registerGuestFixture(app, db, registrationTestMailKey,
    start.session.accessToken, { email, password, myName: 'Target account' });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<Auth>();
}
async function group(token: string, label: string) {
  const response = await app.inject({ method: 'POST', url: '/v1/groups',
    headers: { ...auth(token), 'idempotency-key': randomUUID() },
    payload: { name: label, icon: '', firstMemberName: 'Owner' } });
  assert.equal(response.statusCode, 201, response.body);
  const snapshot = response.json<{ group: { id: string }; members: Array<{ id: string }> }>();
  createdGroups.push(snapshot.group.id);
  return { id: snapshot.group.id, memberId: snapshot.members[0]!.id };
}
async function transfer(sourceToken: string, email: string, transferKey: string) {
  return app.inject({ method: 'POST', url: '/v1/auth/transfer', headers: auth(sourceToken),
    payload: { email, password, transferKey }, remoteAddress: ip });
}

test('N-06 trusted transfer: no overlap preserves IDs/PAID, releases slots, recovery is non-mutating', async () => {
  await app.ready();
  try {
    const source = await guest();
    const targetEmail = `target-${suffix}@example.test`;
    const target = await registered(targetEmail);
    const owned = await group(source.session.accessToken, 'Guest owned');
    await group(target.session.accessToken, 'Target unrelated');
    const otherOwner = await guest();
    const joined = await group(otherOwner.session.accessToken, 'Guest joined');
    const invite = await app.inject({ method: 'POST', url: `/v1/groups/${joined.id}/invites`,
      headers: auth(otherOwner.session.accessToken) });
    assert.equal(invite.statusCode, 201, invite.body);
    const inviteToken = invite.json<{ token: string }>().token;
    const joinedResponse = await app.inject({ method: 'POST', url: `/v1/invites/${inviteToken}/join`,
      headers: auth(source.session.accessToken) });
    assert.equal(joinedResponse.statusCode, 200, joinedResponse.body);

    const member = await app.inject({ method: 'POST', url: `/v1/groups/${owned.id}/members`,
      headers: auth(source.session.accessToken), payload: { name: 'Friend' } });
    assert.equal(member.statusCode, 201, member.body);
    const friendId = member.json<{ id: string }>().id;
    const groupSnapshot = await app.inject({ method: 'GET', url: `/v1/groups/${owned.id}`,
      headers: auth(source.session.accessToken) });
    const revision = groupSnapshot.json<{ group: { accountingRevision: string } }>().group.accountingRevision;
    const expense = await app.inject({ method: 'POST', url: `/v1/groups/${owned.id}/expenses`,
      headers: { ...auth(source.session.accessToken), 'idempotency-key': randomUUID(), 'if-match': revision },
      payload: { title: 'Legacy lunch', amount: '9007199254740993', paidByMemberId: owned.memberId,
        participants: [{ memberId: owned.memberId, included: true }, { memberId: friendId, included: true }] } });
    assert.equal(expense.statusCode, 201, expense.body);
    const expenseBody = expense.json<{ expense: { id: string }; settlements: Array<{ id: string }> }>();
    const paid = await app.inject({ method: 'POST',
      url: `/v1/groups/${owned.id}/settlements/${expenseBody.settlements[0]!.id}/mark-paid`,
      headers: auth(source.session.accessToken) });
    assert.equal(paid.statusCode, 200, paid.body);
    const before = await db.query<{ id: string; from_member_id: string; to_member_id: string;
      amount: string; from_member_name: string; to_member_name: string }>(
      `SELECT id,from_member_id,to_member_id,amount::text,from_member_name,to_member_name
       FROM settlements WHERE group_id=$1 AND status='paid'`, [owned.id]);
    assert.equal(before.rowCount, 1);

    const key = makeToken();
    const moved = await transfer(source.session.accessToken, targetEmail, key);
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal(moved.body.includes(key), false, 'recovery key must never be echoed');
    assert.equal(moved.body.includes(password), false, 'target password must never be echoed');
    assert.equal(moved.json<{ account: { uid: string }; transferredGroupCount: number }>().account.uid,
      target.account.uid);
    assert.equal(moved.json<{ account: { hasPassword: boolean } }>().account.hasPassword, true);
    assert.equal(moved.json<{ transferredGroupCount: number }>().transferredGroupCount, 2);
    const oldAccess = await app.inject({ method: 'GET', url: `/v1/groups/${owned.id}`,
      headers: auth(source.session.accessToken) });
    assert.equal(oldAccess.statusCode, 401);
    assert.equal((await transfer(source.session.accessToken, targetEmail, key)).statusCode, 401);
    const recovered = await app.inject({ method: 'POST', url: '/v1/auth/transfer/recover',
      payload: { email: targetEmail, password, sourceUid: source.account.uid, transferKey: key } });
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.equal(recovered.json<{ account: { uid: string } }>().account.uid, target.account.uid);
    assert.equal(recovered.json<{ account: { hasPassword: boolean } }>().account.hasPassword, true);
    const replayRecovery = await app.inject({ method: 'POST', url: '/v1/auth/transfer/recover',
      payload: { email: targetEmail, password, sourceUid: source.account.uid, transferKey: key } });
    assert.equal(replayRecovery.statusCode, 200, replayRecovery.body);
    assert.equal(replayRecovery.body.includes(key), false);
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1',
      [source.account.uid])).rowCount, 1, 'recovery replay must not repeat business transfer');
    const wrongRecovery = await app.inject({ method: 'POST', url: '/v1/auth/transfer/recover',
      payload: { email: targetEmail, password, sourceUid: source.account.uid, transferKey: makeToken() } });
    assert.equal(wrongRecovery.statusCode, 404);
    assert.equal(wrongRecovery.body.includes(password), false);
    assert.equal(wrongRecovery.body.includes(key), false);

    const linked = await db.query<{ member_id: string; account_uid: string }>(
      'SELECT member_id,account_uid FROM active_members WHERE group_id=$1 AND member_id=$2',
      [owned.id, owned.memberId]);
    assert.deepEqual(linked.rows[0], { member_id: owned.memberId, account_uid: target.account.uid });
    const memberships = await db.query<{ group_id: string; member_id: string | null }>(
      'SELECT group_id,member_id FROM group_memberships WHERE account_uid=$1 ORDER BY group_id',
      [target.account.uid]);
    assert.equal(memberships.rows.length, 3);
    assert.equal(memberships.rows.find((row) => row.group_id === joined.id)?.member_id, null);
    assert.equal((await db.query('SELECT 1 FROM group_memberships WHERE account_uid=$1',
      [source.account.uid])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM guest_group_slots WHERE account_uid=$1',
      [source.account.uid])).rowCount, 0);
    const owner = await db.query<{ creator_uid: string }>('SELECT creator_uid FROM groups WHERE id=$1', [owned.id]);
    assert.equal(owner.rows[0]?.creator_uid, target.account.uid);
    const after = await db.query<typeof before.rows[0]>(
      `SELECT id,from_member_id,to_member_id,amount::text,from_member_name,to_member_name
       FROM settlements WHERE group_id=$1 AND status='paid'`, [owned.id]);
    assert.deepEqual(after.rows, before.rows);
    assert.equal((await db.query('SELECT id FROM expenses WHERE group_id=$1 AND id=$2',
      [owned.id, expenseBody.expense.id])).rowCount, 1);
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1',
      [source.account.uid])).rowCount, 1);

    const conflictGuest = await guest();
    const conflictEmail = `conflict-${suffix}@example.test`;
    const conflictTarget = await registered(conflictEmail);
    const shared = await group(conflictGuest.session.accessToken, 'Shared group');
    const sharedInvite = await app.inject({ method: 'POST', url: `/v1/groups/${shared.id}/invites`,
      headers: auth(conflictGuest.session.accessToken) });
    assert.equal(sharedInvite.statusCode, 201);
    const sharedToken = sharedInvite.json<{ token: string }>().token;
    assert.equal((await app.inject({ method: 'POST', url: `/v1/invites/${sharedToken}/join`,
      headers: auth(conflictTarget.session.accessToken) })).statusCode, 200);
    const stateQuery = async () => ({
      groups: (await db.query('SELECT id,creator_uid FROM groups WHERE id=$1', [shared.id])).rows,
      members: (await db.query('SELECT member_id,account_uid FROM active_members WHERE group_id=$1 ORDER BY member_id',
        [shared.id])).rows,
      memberships: (await db.query(
        'SELECT account_uid,member_id FROM group_memberships WHERE group_id=$1 ORDER BY account_uid',
        [shared.id])).rows,
      slots: (await db.query('SELECT account_uid,slot_no FROM guest_group_slots WHERE group_id=$1', [shared.id])).rows,
    });
    const beforeConflict = await stateQuery();
    const conflict = await transfer(conflictGuest.session.accessToken, conflictEmail, makeToken());
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.equal(conflict.body.includes(password), false);
    assert.equal(conflict.json<{ code: string }>().code, 'same-group-accounting-conflict');
    assert.deepEqual(await stateQuery(), beforeConflict);
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1',
      [conflictGuest.account.uid])).rowCount, 0);
    assert.equal((await app.inject({ method: 'GET', url: `/v1/groups/${shared.id}`,
      headers: auth(conflictGuest.session.accessToken) })).statusCode, 200);
    const wrongPassword = await app.inject({ method: 'POST', url: '/v1/auth/transfer',
      headers: auth(conflictGuest.session.accessToken), remoteAddress: ip,
      payload: { email: conflictEmail, password: 'incorrect', transferKey: makeToken() } });
    assert.equal(wrongPassword.statusCode, 401);
    assert.deepEqual(await stateQuery(), beforeConflict);

    const rollbackGuest = await guest();
    const rollbackEmail = `rollback-${suffix}@example.test`;
    const rollbackTarget = await registered(rollbackEmail);
    const rollbackGroup = await group(rollbackGuest.session.accessToken, 'Rollback probe');
    const eventCountBefore = (await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM outbox_events WHERE group_id=$1', [rollbackGroup.id])).rows[0]!.count;
    const keyCollision = await transfer(rollbackGuest.session.accessToken, rollbackEmail, key);
    assert.equal(keyCollision.statusCode, 409, keyCollision.body);
    assert.equal(keyCollision.json<{ code: string }>().code, 'transfer_key_conflict');
    assert.equal((await db.query<{ creator_uid: string }>(
      'SELECT creator_uid FROM groups WHERE id=$1', [rollbackGroup.id])).rows[0]?.creator_uid,
      rollbackGuest.account.uid);
    assert.equal((await db.query('SELECT 1 FROM group_memberships WHERE account_uid=$1 AND group_id=$2',
      [rollbackGuest.account.uid, rollbackGroup.id])).rowCount, 1);
    assert.equal((await db.query('SELECT 1 FROM active_members WHERE account_uid=$1 AND group_id=$2',
      [rollbackGuest.account.uid, rollbackGroup.id])).rowCount, 1);
    assert.equal((await db.query('SELECT 1 FROM guest_group_slots WHERE account_uid=$1 AND group_id=$2',
      [rollbackGuest.account.uid, rollbackGroup.id])).rowCount, 1);
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1',
      [rollbackGuest.account.uid])).rowCount, 0);
    assert.equal((await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM outbox_events WHERE group_id=$1',
      [rollbackGroup.id])).rows[0]!.count, eventCountBefore);
    assert.equal((await app.inject({ method: 'GET', url: `/v1/groups/${rollbackGroup.id}`,
      headers: auth(rollbackGuest.session.accessToken) })).statusCode, 200);
    assert.notEqual(rollbackTarget.account.uid, rollbackGuest.account.uid);

    const racingGuest = await guest();
    const racingEmail = `race-${suffix}@example.test`;
    const racingTarget = await registered(racingEmail);
    await group(racingGuest.session.accessToken, 'Race initial');
    const raceOther = await guest();
    const raceJoined = await group(raceOther.session.accessToken, 'Race invite');
    const raceInvite = await app.inject({ method: 'POST', url: `/v1/groups/${raceJoined.id}/invites`,
      headers: auth(raceOther.session.accessToken) });
    assert.equal(raceInvite.statusCode, 201);
    const raceToken = raceInvite.json<{ token: string }>().token;
    const [firstTransfer, secondTransfer, createRace, joinRace] = await Promise.all([
      transfer(racingGuest.session.accessToken, racingEmail, makeToken()),
      transfer(racingGuest.session.accessToken, racingEmail, makeToken()),
      app.inject({ method: 'POST', url: '/v1/groups',
        headers: { ...auth(racingGuest.session.accessToken), 'idempotency-key': randomUUID() },
        payload: { name: 'Race created', icon: '', firstMemberName: 'Owner' } }),
      app.inject({ method: 'POST', url: `/v1/invites/${raceToken}/join`,
        headers: auth(racingGuest.session.accessToken) }),
    ]);
    assert.deepEqual([firstTransfer.statusCode, secondTransfer.statusCode].sort(), [200, 401]);
    assert.ok([201, 401].includes(createRace.statusCode), createRace.body);
    assert.ok([200, 401].includes(joinRace.statusCode), joinRace.body);
    if (createRace.statusCode === 201) {
      createdGroups.push(createRace.json<{ group: { id: string } }>().group.id);
    }
    const raceSuccess = [firstTransfer, secondTransfer].find((response) => response.statusCode === 200)!;
    assert.equal(raceSuccess.json<{ transferredGroupCount: number }>().transferredGroupCount,
      1 + Number(createRace.statusCode === 201) + Number(joinRace.statusCode === 200));
    for (const [table, predicate] of [
      ['groups', 'creator_uid'], ['group_memberships', 'account_uid'],
      ['active_members', 'account_uid'], ['guest_group_slots', 'account_uid'],
    ]) {
      assert.equal((await db.query(`SELECT 1 FROM ${table} WHERE ${predicate}=$1`,
        [racingGuest.account.uid])).rowCount, 0);
    }
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1 AND target_uid=$2',
      [racingGuest.account.uid, racingTarget.account.uid])).rowCount, 1);
  } finally {
    await db.query('DELETE FROM expenses WHERE group_id=ANY($1::text[])', [createdGroups]);
    await db.query('DELETE FROM groups WHERE id=ANY($1::text[])', [createdGroups]);
    await db.query('DELETE FROM account_transfers WHERE source_uid=ANY($1::text[])', [createdAccounts]);
    await db.query('DELETE FROM accounts WHERE uid=ANY($1::text[])', [createdAccounts]);
    await app.close();
    await db.end();
  }
});
