import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { registerGuestFixture, registrationTestMailKey } from './support/register_fixture.js';

const db = createPool(readConfig());
const app = buildApp(readConfig(), db, registrationTestMailKey);
const accounts = new Set<string>();
const groups = new Set<string>();
const key = () => randomUUID();
async function guest() {
  const response = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
    remoteAddress: `2001:db8:${randomUUID().slice(0, 4)}::1` });
  assert.equal(response.statusCode, 201, response.body);
  const value = response.json<{ account: { uid: string }; session: { accessToken: string } }>();
  accounts.add(value.account.uid);
  return value;
}
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const amount = (value: any) => BigInt(value);
async function createGroup(token: string, suffix: string) {
  const response = await app.inject({ method: 'POST', url: '/v1/groups', headers: {
    ...auth(token), 'idempotency-key': key() }, payload: { name: `N02 ${suffix}`, icon: '🏖️', firstMemberName: 'Creator' } });
  if (response.statusCode === 201) groups.add(response.json<any>().group.id);
  return response;
}
test('N-02 real Fastify/PostgreSQL business API', async (suite) => {
  await app.ready();
  try {
    const creator = await guest();
    const creatorToken = creator.session.accessToken;
    const profileName = 'Account name differs from group Member';
    const profileUpdate = await app.inject({ method: 'PATCH', url: '/v1/me',
      headers: auth(creatorToken), payload: { myName: profileName } });
    assert.equal(profileUpdate.statusCode, 200, profileUpdate.body);
    const groupResponse = await createGroup(creatorToken, 'core');
    assert.equal(groupResponse.statusCode, 201, groupResponse.body);
    const initial = groupResponse.json<any>();
    const groupId = initial.group.id as string;
    const creatorMemberId = initial.members[0].id as string;
    assert.equal(initial.members[0].userId, creator.account.uid);
    assert.equal(initial.members[0].name, 'Creator');
    assert.equal(initial.membership.memberId, creatorMemberId);
    assert.equal(initial.group.guestQuotaSlot, '0');
    const profileAfterGroup = await app.inject({ url: '/v1/me', headers: auth(creatorToken) });
    assert.equal(profileAfterGroup.statusCode, 200, profileAfterGroup.body);
    assert.equal(profileAfterGroup.json<any>().myName, profileName);

    await suite.test('auth boundaries, member access and manual identity', async () => {
      const stranger = await guest();
      const forbidden = await app.inject({ url: `/v1/groups/${groupId}`, headers: auth(stranger.session.accessToken) });
      assert.equal(forbidden.statusCode, 403);
      const created = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/members`,
        headers: auth(creatorToken), payload: { name: 'Other' } });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(created.json<any>().userId, null);
      const duplicate = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/members`,
        headers: auth(creatorToken), payload: { name: ' other ' } });
      assert.equal(duplicate.statusCode, 409, duplicate.body);
      assert.equal(duplicate.json<any>().code, 'duplicate_member_name');
      const forged = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/members`,
        headers: auth(stranger.session.accessToken), payload: { name: 'Forged', userId: stranger.account.uid } });
      assert.equal(forged.statusCode, 422);
      const members = await app.inject({ url: `/v1/groups/${groupId}/members`, headers: auth(creatorToken) });
      assert.equal(members.json<any[]>().length, 2);
    });

    const memberResponse = await app.inject({ url: `/v1/groups/${groupId}/members`, headers: auth(creatorToken) });
    const otherId = memberResponse.json<any[]>().find((row) => row.id !== creatorMemberId).id as string;
    await suite.test('decimal string VND and equal ordered split', async () => {
      const url = `/v1/groups/${groupId}/expenses`;
      for (const invalid of [100, '1.5', '1e3', '-1', '9223372036854775808', '01']) {
        const response = await app.inject({ method: 'POST', url, headers: {
          ...auth(creatorToken), 'idempotency-key': key(), 'if-match': '1' },
          payload: { title: 'Invalid', amount: invalid, paidByMemberId: creatorMemberId,
            participants: [{ memberId: creatorMemberId, included: true }] } });
        assert.equal(response.statusCode, 422, `${String(invalid)}: ${response.body}`);
      }
      const created = await app.inject({ method: 'POST', url, headers: {
        ...auth(creatorToken), 'idempotency-key': key(), 'if-match': '1' },
        payload: { title: 'Lunch', amount: '101', paidByMemberId: creatorMemberId,
          participants: [{ memberId: creatorMemberId, included: true }, { memberId: otherId, included: true }] } });
      assert.equal(created.statusCode, 201, created.body);
      const expense = created.json<any>().expense;
      assert.deepEqual(expense.participants.map((row: any) => row.finalOwedAmount), ['50', '51']);
      assert.equal(created.json<any>().accountingRevision, '2');
      assert.equal(created.json<any>().settlements.length, 1);
      assert.equal(created.json<any>().settlements[0].amount, '51');
      const home = await app.inject({ url: '/v1/home', headers: auth(creatorToken) });
      assert.equal(home.statusCode, 200, home.body);
      assert.equal(home.json<any>().totalExpenseVnd, '101');
      assert.equal(home.json<any>().expenseCount, 1);
      assert.equal(home.json<any>().pendingTotalVnd, '51');
      assert.equal(home.json<any>().myPendingTotalVnd, '0');
      assert.equal(home.json<any>().myPendingCount, 0);
      assert.equal(home.json<any>().groups[0].myPendingTotalVnd, '0');
      assert.equal(home.json<any>().groups[0].lastExpenseTitle, 'Lunch');
      assert.equal(home.json<any>().recentActivities[0].kind, 'expense');
      assert.equal(home.json<any>().recentActivities[0].title, 'Lunch');
      assert.equal(home.json<any>().recentActivities[0].amountVnd, '101');
      assert.equal(home.json<any>().biggestExpense.amountVnd, '101');
      assert.equal(home.json<any>().topSpender.amountVnd, '101');
      const groupSnapshot = await app.inject({ url: `/v1/groups/${groupId}`, headers: auth(creatorToken) });
      assert.equal(groupSnapshot.statusCode, 200, groupSnapshot.body);
      assert.equal(groupSnapshot.json<any>().group.totalExpenseVnd, '101');
      assert.equal(groupSnapshot.json<any>().group.pendingTotalVnd, '51');
      const balances = await app.inject({ url: `/v1/groups/${groupId}/balances`, headers: auth(creatorToken) });
      assert.equal(balances.statusCode, 200, balances.body);
      assert.equal(balances.json<any[]>().find((row) => row.memberId === creatorMemberId).netBalance, '51');
    });

    await suite.test('PAID preserved after expense edit/delete; reverse PENDING; revision CAS', async () => {
      const expenses = (await app.inject({ url: `/v1/groups/${groupId}/expenses`,
        headers: auth(creatorToken) })).json<any[]>();
      const settlements = (await app.inject({ url: `/v1/groups/${groupId}/settlements`,
        headers: auth(creatorToken) })).json<any[]>();
      const mark = () => app.inject({ method: 'POST',
        url: `/v1/groups/${groupId}/settlements/${settlements[0].id}/mark-paid`, headers: auth(creatorToken) });
      const paidResults = await Promise.all([mark(), mark()]);
      assert.deepEqual(paidResults.map((row) => row.statusCode), [200, 200]);
      const firstPaidAt = paidResults[0]!.json<any>().paidAt;
      assert.equal(paidResults[1]!.json<any>().paidAt, firstPaidAt);
      const homeAfterPaid = await app.inject({ url: '/v1/home', headers: auth(creatorToken) });
      assert.equal(homeAfterPaid.statusCode, 200, homeAfterPaid.body);
      assert.equal(homeAfterPaid.json<any>().recentActivities.some((row: any) =>
        row.kind === 'paid' && row.amountVnd === '51' && row.occurredAt === firstPaidAt), true);
      const repeated = await app.inject({ method: 'POST',
        url: `/v1/groups/${groupId}/settlements/${settlements[0].id}/mark-paid`, headers: auth(creatorToken) });
      assert.equal(repeated.json<any>().paidAt, firstPaidAt);
      const conflict = await app.inject({ method: 'PATCH',
        url: `/v1/groups/${groupId}/expenses/${expenses[0].id}`, headers: { ...auth(creatorToken), 'if-match': '2' },
        payload: { title: 'Edited', amount: '1', paidByMemberId: creatorMemberId,
          participants: [{ memberId: creatorMemberId, included: true }, { memberId: otherId, included: true }] } });
      assert.equal(conflict.statusCode, 409);
      const edit = await app.inject({ method: 'PATCH',
        url: `/v1/groups/${groupId}/expenses/${expenses[0].id}`, headers: { ...auth(creatorToken), 'if-match': '3' },
        payload: { title: 'Edited', amount: '1', paidByMemberId: creatorMemberId,
          participants: [{ memberId: creatorMemberId, included: true }, { memberId: otherId, included: true }] } });
      assert.equal(edit.statusCode, 200, edit.body);
      const afterEdit = edit.json<any>().settlements;
      assert.equal(afterEdit.filter((row: any) => row.status === 'paid').length, 1);
      assert.equal(afterEdit.find((row: any) => row.status === 'paid').paidAt, firstPaidAt);
      assert.equal(afterEdit.find((row: any) => row.status === 'pending').fromMemberId, creatorMemberId);
      const deleted = await app.inject({ method: 'DELETE',
        url: `/v1/groups/${groupId}/expenses/${expenses[0].id}`, headers: { ...auth(creatorToken), 'if-match': '4' } });
      assert.equal(deleted.statusCode, 200, deleted.body);
      assert.equal(deleted.json<any>().settlements.filter((row: any) => row.status === 'paid').length, 1);
      assert.equal(deleted.json<any>().settlements.find((row: any) => row.status === 'pending').amount, '51');
      const homeAfterDelete = await app.inject({ url: '/v1/home', headers: auth(creatorToken) });
      assert.equal(homeAfterDelete.statusCode, 200, homeAfterDelete.body);
      assert.equal(homeAfterDelete.json<any>().biggestExpense, null);
      assert.equal(homeAfterDelete.json<any>().topSpender, null);
      assert.equal(homeAfterDelete.json<any>().recentActivities.some((row: any) => row.kind === 'paid'), true);
      const paidId = deleted.json<any>().settlements.find((row: any) => row.status === 'paid').id as string;
      await assert.rejects(db.query("UPDATE settlements SET amount=1 WHERE group_id=$1 AND id=$2 AND status='paid'",
        [groupId, paidId]), (error: any) => error.code === '23514');
      await assert.rejects(db.query("DELETE FROM settlements WHERE group_id=$1 AND id=$2 AND status='paid'",
        [groupId, paidId]), (error: any) => error.code === '23514');
    });

    await suite.test('invite join, explicit claim, access and no quota for joiner', async () => {
      const invite = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/invites`, headers: auth(creatorToken) });
      assert.equal(invite.statusCode, 201, invite.body);
      const token = invite.json<any>().token as string;
      assert.match(token, /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/);
      assert.equal(invite.json<any>().link, `splitvibe://join?token=${token}`);
      assert.equal(token.includes(groupId), false, 'invite token must not encode group ID');
      const expiryDeltaMs = Date.parse(invite.json<any>().expiresAt) - Date.now();
      assert.ok(expiryDeltaMs > 23 * 60 * 60 * 1000 && expiryDeltaMs <= 24 * 60 * 60 * 1000,
        'invite expires after 24 hours');
      const joiner = await guest();
      await app.inject({ method: 'PATCH', url: '/v1/me', headers: auth(joiner.session.accessToken),
        payload: { myName: 'Other' } });
      const preview = await app.inject({ url: `/v1/invites/${token}` });
      assert.equal(preview.statusCode, 200, preview.body);
      const join = await app.inject({ method: 'POST', url: `/v1/invites/${token}/join`,
        headers: auth(joiner.session.accessToken) });
      assert.equal(join.statusCode, 200, join.body);
      assert.equal(join.json<any>().identityStatus, 'selection_required');
      assert.equal(join.json<any>().eligibleMembers.length, 1);
      const beforeClaim = await db.query<{ account_uid: string | null }>(
        'SELECT account_uid FROM active_members WHERE group_id=$1 AND member_id=$2', [groupId, otherId]);
      assert.equal(beforeClaim.rows[0]?.account_uid, null, 'same profile name must never auto-claim');
      const claim = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/identity/claim`,
        headers: auth(joiner.session.accessToken), payload: { memberId: otherId } });
      assert.equal(claim.statusCode, 200, claim.body);
      assert.equal(claim.json<any>().id, otherId);
      assert.equal(claim.json<any>().userId, joiner.account.uid);
      const duplicate = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/identity/claim`,
        headers: auth(creatorToken), payload: { memberId: otherId } });
      assert.equal(duplicate.statusCode, 409);
      const home = await app.inject({ url: '/v1/home', headers: auth(joiner.session.accessToken) });
      assert.equal(home.statusCode, 200, home.body);
      assert.equal(home.json<any>().groups.length, 1);
      assert.equal(home.json<any>().groups[0].totalExpenseVnd, '0');
      assert.equal(home.json<any>().groups[0].lastExpenseTitle, null);
      assert.equal(home.json<any>().groups[0].pendingTotalVnd, '51');
      // The remaining PENDING points from creator to this joiner. It is group
      // debt, not an amount the joiner personally owes.
      assert.equal(home.json<any>().myPendingTotalVnd, '0');
      assert.equal(home.json<any>().myPendingCount, 0);
      assert.equal(home.json<any>().groups[0].myPendingTotalVnd, '0');
      assert.equal(home.json<any>().groups[0].memberCount, 2);
      const quota = await db.query('SELECT count(*)::int AS count FROM guest_group_slots WHERE account_uid=$1',
        [joiner.account.uid]);
      assert.equal(quota.rows[0].count, 0);
      const leave = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/leave`,
        headers: auth(joiner.session.accessToken) });
      assert.equal(leave.statusCode, 204, leave.body);
      const rejoin = await app.inject({ method: 'POST', url: `/v1/invites/${token}/join`,
        headers: auth(joiner.session.accessToken) });
      assert.equal(rejoin.json<any>().identityStatus, 'resolved');
      const cannotLeave = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/leave`,
        headers: auth(creatorToken) });
      assert.equal(cannotLeave.statusCode, 403);
      const cannotDelete = await app.inject({ method: 'DELETE', url: `/v1/groups/${groupId}`,
        headers: auth(joiner.session.accessToken) });
      assert.equal(cannotDelete.statusCode, 403);
    });

    await suite.test('concurrent revision CAS, large VND, linked deletion preserves PAID', async () => {
      const url = `/v1/groups/${groupId}/expenses`;
      const input = (value: string) => ({ title: 'Large', amount: value, paidByMemberId: creatorMemberId,
        participants: [{ memberId: creatorMemberId, included: true }, { memberId: otherId, included: true }] });
      const expenseKey = key();
      const large = await app.inject({ method: 'POST', url,
        headers: { ...auth(creatorToken), 'idempotency-key': expenseKey, 'if-match': '5' },
        payload: input('9007199254740993') });
      assert.equal(large.statusCode, 201, large.body);
      assert.equal(large.json<any>().expense.amount, '9007199254740993');
      const largeId = large.json<any>().expense.id as string;
      const retried = await app.inject({ method: 'POST', url,
        headers: { ...auth(creatorToken), 'idempotency-key': expenseKey, 'if-match': '5' },
        payload: input('9007199254740993') });
      assert.equal(retried.statusCode, 201, retried.body);
      assert.equal(retried.json<any>().expense.id, largeId);
      assert.equal(retried.json<any>().accountingRevision, '6');
      const edits = await Promise.all(['111', '222'].map((value) => app.inject({ method: 'PATCH',
        url: `${url}/${largeId}`, headers: { ...auth(creatorToken), 'if-match': '6' }, payload: input(value) })));
      assert.deepEqual(edits.map((row) => row.statusCode).sort(), [200, 409]);
      const current = edits.find((row) => row.statusCode === 200)!.json<any>();
      const removedExpense = await app.inject({ method: 'DELETE', url: `${url}/${largeId}`,
        headers: { ...auth(creatorToken), 'if-match': current.accountingRevision } });
      assert.equal(removedExpense.statusCode, 200, removedExpense.body);
      const lateRetry = await app.inject({ method: 'POST', url,
        headers: { ...auth(creatorToken), 'idempotency-key': expenseKey,
          'if-match': removedExpense.json<any>().accountingRevision },
        payload: input('9007199254740993') });
      assert.equal(lateRetry.statusCode, 409, lateRetry.body);
      assert.equal(lateRetry.json<any>().code, 'idempotency_target_gone');
      const beforeRemoval = await app.inject({ method: 'POST', url,
        headers: { ...auth(creatorToken), 'idempotency-key': key(),
          'if-match': removedExpense.json<any>().accountingRevision },
        payload: input('101') });
      assert.equal(beforeRemoval.statusCode, 201, beforeRemoval.body);
      const redistributionId = beforeRemoval.json<any>().expense.id as string;
      const deletedMember = await app.inject({ method: 'DELETE',
        url: `/v1/groups/${groupId}/members/${otherId}`, headers: auth(creatorToken) });
      assert.equal(deletedMember.statusCode, 204, deletedMember.body);
      const redistributed = (await app.inject({ url, headers: auth(creatorToken) })).json<any[]>();
      assert.deepEqual(redistributed.find((row) => row.id === redistributionId).participants,
        [{ memberId: creatorMemberId, included: true, finalOwedAmount: '101' }]);
      const paid = await db.query<{ id: string; status: string }>(
        "SELECT id,status FROM settlements WHERE group_id=$1 AND status='paid'", [groupId]);
      assert.equal(paid.rows.length, 1);
      const link = await db.query<{ member_id: string | null }>(
        'SELECT member_id FROM group_memberships WHERE group_id=$1 AND account_uid<>$2',
        [groupId, creator.account.uid]);
      assert.equal(link.rows[0]?.member_id, null);
    });

    await suite.test('revoke and expiry deny invite preview/join', async () => {
      const create = () => app.inject({ method: 'POST', url: `/v1/groups/${groupId}/invites`,
        headers: auth(creatorToken) });
      const first = await create();
      assert.equal(first.statusCode, 201, first.body);
      const firstToken = first.json<any>().token as string;
      const revoke = await app.inject({ method: 'DELETE', url: `/v1/groups/${groupId}/invites`,
        headers: auth(creatorToken) });
      assert.equal(revoke.statusCode, 204);
      assert.equal((await app.inject({ url: `/v1/invites/${firstToken}` })).statusCode, 410);
      const second = await create();
      const secondToken = second.json<any>().token as string;
      await db.query(`UPDATE invites SET created_at=created_at-interval '25 hours',
        expires_at=expires_at-interval '25 hours' WHERE token=$1`, [secondToken]);
      assert.equal((await app.inject({ url: `/v1/invites/${secondToken}` })).statusCode, 410);
      const outsider = await guest();
      assert.equal((await app.inject({ method: 'POST', url: `/v1/invites/${secondToken}/join`,
        headers: auth(outsider.session.accessToken) })).statusCode, 410);
    });

    await suite.test('QR invite HTTP matrix: guest, registered, preview-only, duplicate and unauthorized', async () => {
      const outsider = await guest();
      const forbidden = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/invites`,
        headers: auth(outsider.session.accessToken) });
      assert.equal(forbidden.statusCode, 403);
      const unauthenticated = await app.inject({ method: 'POST', url: '/v1/invites/ABCDEFGH/join' });
      assert.equal(unauthenticated.statusCode, 401);
      const malformed = await app.inject({ url: '/v1/invites/NOT-A-VALID-TOKEN' });
      assert.equal(malformed.statusCode, 410);
      assert.equal(malformed.body.includes('NOT-A-VALID-TOKEN'), false);

      const created = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/invites`,
        headers: auth(creatorToken) });
      assert.equal(created.statusCode, 201, created.body);
      const token = created.json<any>().token as string;
      const registeredGuest = await guest();
      const registration = await registerGuestFixture(app, db, registrationTestMailKey,
        registeredGuest.session.accessToken, {
          email: `n07-qr-${key()}@example.test`, password: 'N07 test password 123!', myName: 'Registered QR',
        });
      assert.equal(registration.statusCode, 200, registration.body);
      const registeredToken = registration.json<any>().session.accessToken as string;
      const before = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM group_memberships WHERE group_id=$1', [groupId]);
      const preview = await app.inject({ url: `/v1/invites/${token}` });
      assert.equal(preview.statusCode, 200, preview.body);
      const afterPreview = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM group_memberships WHERE group_id=$1', [groupId]);
      assert.equal(afterPreview.rows[0]!.count, before.rows[0]!.count,
        'preview must never join an account');

      for (const accessToken of [outsider.session.accessToken, registeredToken]) {
        const first = await app.inject({ method: 'POST', url: `/v1/invites/${token}/join`,
          headers: auth(accessToken) });
        assert.equal(first.statusCode, 200, first.body);
        const again = await app.inject({ method: 'POST', url: `/v1/invites/${token}/join`,
          headers: auth(accessToken) });
        assert.equal(again.statusCode, 200, again.body);
      }
      const memberships = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM group_memberships
         WHERE group_id=$1 AND account_uid=ANY($2::text[])`,
        [groupId, [outsider.account.uid, registeredGuest.account.uid]]);
      assert.equal(memberships.rows[0]!.count, 2, 'duplicate join must not duplicate access');
    });

    await suite.test('active invite read is authorized, stable on reopen and rotates only on request', async () => {
      const owner = await guest();
      const created = await createGroup(owner.session.accessToken, 'share-reopen');
      assert.equal(created.statusCode, 201, created.body);
      const groupId = created.json<any>().group.id as string;
      const url = `/v1/groups/${groupId}/invites`;
      const ownerHeaders = auth(owner.session.accessToken);
      const outsider = await guest();
      assert.equal((await app.inject({ url, headers: ownerHeaders })).statusCode, 404);
      assert.equal((await app.inject({ url, headers: auth(outsider.session.accessToken) })).statusCode, 403);
      const first = await app.inject({ method: 'POST', url, headers: ownerHeaders });
      assert.equal(first.statusCode, 201, first.body);
      const firstToken = first.json<any>().token as string;
      const reopened = await app.inject({ url, headers: ownerHeaders });
      assert.equal(reopened.statusCode, 200, reopened.body);
      assert.equal(reopened.json<any>().token, firstToken);
      assert.equal((await app.inject({ url, headers: auth(outsider.session.accessToken) })).statusCode, 403);
      const rotated = await app.inject({ method: 'POST', url, headers: ownerHeaders });
      assert.equal(rotated.statusCode, 201, rotated.body);
      assert.notEqual(rotated.json<any>().token, firstToken);
      assert.equal((await app.inject({ url, headers: ownerHeaders })).json<any>().token,
        rotated.json<any>().token);
      assert.equal((await app.inject({ url: `/v1/invites/${firstToken}` })).statusCode, 410);
    });

    await suite.test('guest quota serializes concurrent requests and group delete frees slot', async () => {
      assert.equal((await createGroup(creatorToken, 'second')).statusCode, 201);
      const attempts = await Promise.all([createGroup(creatorToken, 'third-a'), createGroup(creatorToken, 'third-b')]);
      assert.deepEqual(attempts.map((row) => row.statusCode).sort(), [201, 409]);
      const owned = await db.query('SELECT count(*)::int AS count FROM guest_group_slots WHERE account_uid=$1',
        [creator.account.uid]);
      assert.equal(owned.rows[0].count, 3);
      const removed = await app.inject({ method: 'DELETE', url: `/v1/groups/${groupId}`,
        headers: auth(creatorToken) });
      assert.equal(removed.statusCode, 204, removed.body);
      groups.delete(groupId);
      assert.equal((await createGroup(creatorToken, 'replacement')).statusCode, 201);
    });

    await suite.test('idempotent group creation, competing claims, no-candidate join and legacy member ID', async () => {
      const owner = await guest();
      const ownerToken = owner.session.accessToken;
      const idempotency = key();
      const create = (name: string) => app.inject({ method: 'POST', url: '/v1/groups',
        headers: { ...auth(ownerToken), 'idempotency-key': idempotency },
        payload: { name, icon: '', firstMemberName: 'Owner' } });
      const first = await create('Identity race');
      assert.equal(first.statusCode, 201, first.body);
      const raceGroupId = first.json<any>().group.id as string;
      groups.add(raceGroupId);
      assert.equal((await create('Identity race')).json<any>().group.id, raceGroupId);
      assert.equal((await create('Changed payload')).statusCode, 409);
      const manual = await app.inject({ method: 'POST', url: `/v1/groups/${raceGroupId}/members`,
        headers: auth(ownerToken), payload: { name: 'Same Name' } });
      assert.equal(manual.statusCode, 201, manual.body);
      const manualId = manual.json<any>().id as string;
      const invitation = await app.inject({ method: 'POST', url: `/v1/groups/${raceGroupId}/invites`,
        headers: auth(ownerToken) });
      const token = invitation.json<any>().token as string;
      const a = await guest();
      const b = await guest();
      for (const person of [a, b]) {
        await app.inject({ method: 'PATCH', url: '/v1/me', headers: auth(person.session.accessToken),
          payload: { myName: 'Same Name' } });
        const joined = await app.inject({ method: 'POST', url: `/v1/invites/${token}/join`,
          headers: auth(person.session.accessToken) });
        assert.equal(joined.json<any>().identityStatus, 'selection_required');
      }
      const claims = await Promise.all([a, b].map((person) => app.inject({ method: 'POST',
        url: `/v1/groups/${raceGroupId}/identity/claim`, headers: auth(person.session.accessToken),
        payload: { memberId: manualId } })));
      assert.deepEqual(claims.map((result) => result.statusCode).sort(), [200, 409]);
      const winner = await db.query<{ account_uid: string }>(
        'SELECT account_uid FROM active_members WHERE group_id=$1 AND member_id=$2', [raceGroupId, manualId]);
      assert.ok([a.account.uid, b.account.uid].includes(winner.rows[0]!.account_uid));
      const c = await guest();
      await app.inject({ method: 'PATCH', url: '/v1/me', headers: auth(c.session.accessToken),
        payload: { myName: 'New Person' } });
      const joined = await app.inject({ method: 'POST', url: `/v1/invites/${token}/join`,
        headers: auth(c.session.accessToken) });
      assert.equal(joined.statusCode, 200, joined.body);
      assert.equal(joined.json<any>().identityStatus, 'resolved');
      const repeatedJoin = await Promise.all([0, 1].map(() => app.inject({ method: 'POST',
        url: `/v1/invites/${token}/join`, headers: auth(c.session.accessToken) })));
      assert.deepEqual(repeatedJoin.map((row) => row.statusCode), [200, 200]);
      const cMembers = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM active_members WHERE group_id=$1 AND account_uid=$2',
        [raceGroupId, c.account.uid]);
      assert.equal(cMembers.rows[0]!.count, 1);
      const legacyId = 'member:/旅行 space';
      await db.query('INSERT INTO member_identities (group_id,member_id,last_known_name) VALUES ($1,$2,$3)',
        [raceGroupId, legacyId, 'Legacy']);
      await db.query(`INSERT INTO active_members (group_id,member_id,name,normalized_name)
        VALUES ($1,$2,'Legacy','legacy')`, [raceGroupId, legacyId]);
      const renamed = await app.inject({ method: 'PATCH',
        url: `/v1/groups/${encodeURIComponent(raceGroupId)}/members/${encodeURIComponent(legacyId)}`,
        headers: auth(ownerToken), payload: { name: 'Legacy Renamed' } });
      assert.equal(renamed.statusCode, 200, renamed.body);
      assert.equal(renamed.json<any>().id, legacyId);
      const removed = await app.inject({ method: 'DELETE', url: `/v1/groups/${raceGroupId}`,
        headers: auth(ownerToken) });
      assert.equal(removed.statusCode, 204, removed.body);
      groups.delete(raceGroupId);
      const lateRetry = await create('Identity race');
      assert.equal(lateRetry.statusCode, 409, lateRetry.body);
      assert.equal(lateRetry.json<any>().code, 'idempotency_target_gone');
    });

    await suite.test('registered creator is not limited to three owned groups', async () => {
      const source = await guest();
      const registration = await registerGuestFixture(app, db, registrationTestMailKey,
        source.session.accessToken, {
          email: `n02-${key()}@example.test`, password: 'N02 test password 123!', myName: 'Registered',
        });
      assert.equal(registration.statusCode, 200, registration.body);
      const token = registration.json<any>().session.accessToken as string;
      const created = await Promise.all([0, 1, 2, 3].map((index) => createGroup(token, `registered-${index}`)));
      assert.deepEqual(created.map((row) => row.statusCode), [201, 201, 201, 201]);
      const owned = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM groups WHERE creator_uid=$1', [source.account.uid]);
      assert.equal(owned.rows[0]!.count, 4);
    });

    await suite.test('legacy null creator pointer remains read-only until explicit identity repair', async () => {
      const owner = await guest();
      const token = owner.session.accessToken;
      const created = await createGroup(token, 'legacy-null-pointer');
      assert.equal(created.statusCode, 201, created.body);
      const groupId = created.json<any>().group.id as string;
      const memberId = created.json<any>().members[0].id as string;
      await db.query('UPDATE group_memberships SET member_id=NULL WHERE account_uid=$1 AND group_id=$2',
        [owner.account.uid, groupId]);
      const visible = await app.inject({ url: `/v1/groups/${groupId}`, headers: auth(token) });
      assert.equal(visible.statusCode, 200, visible.body);
      assert.equal(visible.json<any>().membership.memberId, null);
      const stillNull = await db.query<{ member_id: string | null }>(
        'SELECT member_id FROM group_memberships WHERE account_uid=$1 AND group_id=$2',
        [owner.account.uid, groupId]);
      assert.equal(stillNull.rows[0]?.member_id, null, 'read must not silently mutate identity');
      for (let attempt = 0; attempt < 2; attempt++) {
        const repaired = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/identity/new`,
          headers: auth(token) });
        assert.equal(repaired.statusCode, 200, repaired.body);
        assert.equal(repaired.json<any>().id, memberId);
      }
      const links = await db.query<{ member_id: string }>(
        'SELECT member_id FROM active_members WHERE group_id=$1 AND account_uid=$2',
        [groupId, owner.account.uid]);
      assert.deepEqual(links.rows.map((row) => row.member_id), [memberId]);
      const repairedSnapshot = await app.inject({ url: `/v1/groups/${groupId}`, headers: auth(token) });
      assert.equal(repairedSnapshot.json<any>().membership.memberId, memberId);
    });

    await suite.test('HTTP persists ordered participants including excluded rows', async () => {
      const owner = await guest();
      const token = owner.session.accessToken;
      const group = await createGroup(token, 'ordered');
      assert.equal(group.statusCode, 201, group.body);
      const id = group.json<any>().group.id as string;
      const payerId = group.json<any>().members[0].id as string;
      const add = (memberName: string) => app.inject({ method: 'POST', url: `/v1/groups/${id}/members`,
        headers: auth(token), payload: { name: memberName } });
      const a = await add('A');
      const b = await add('B');
      assert.equal(a.statusCode, 201);
      assert.equal(b.statusCode, 201);
      const ordered = [{ memberId: payerId, included: true },
        { memberId: a.json<any>().id, included: false }, { memberId: b.json<any>().id, included: true }];
      const expense = await app.inject({ method: 'POST', url: `/v1/groups/${id}/expenses`,
        headers: { ...auth(token), 'idempotency-key': key(), 'if-match': '2' },
        payload: { title: 'Ordered', amount: '101', paidByMemberId: payerId, participants: ordered } });
      assert.equal(expense.statusCode, 201, expense.body);
      assert.deepEqual(expense.json<any>().expense.participants.map((row: any) =>
        [row.memberId, row.included, row.finalOwedAmount]),
      [[payerId, true, '50'], [a.json<any>().id, false, '0'], [b.json<any>().id, true, '51']]);
      const listed = (await app.inject({ url: `/v1/groups/${id}/expenses`, headers: auth(token) })).json<any[]>();
      assert.deepEqual(listed[0].participants, expense.json<any>().expense.participants);
    });
  } finally {
    for (const groupId of groups) {
      await db.query('DELETE FROM expenses WHERE group_id=$1', [groupId]);
      await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    }
    for (const accountUid of accounts) await db.query('DELETE FROM accounts WHERE uid=$1', [accountUid]);
    await app.close();
    await db.end();
  }
});
