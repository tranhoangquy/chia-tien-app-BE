import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { readConfig } from '../src/config.js';
import { createPool, transaction } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { appendGroupEvent } from '../src/outbox.js';
import { registerGuestFixture, registrationTestMailKey } from './support/register_fixture.js';

const config = readConfig();
const db = createPool(config);
const app = buildApp(config, db, registrationTestMailKey);
const accounts = new Set<string>();
const groups = new Set<string>();
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

type Event = { eventId: string; groupId: string; revision: string; kind: string };
class EventStream {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = '';
  constructor(readonly response: Response, private readonly controller: AbortController) {
    this.reader = response.body!.getReader();
  }
  async next(timeoutMs = 4000): Promise<Event | null> {
    let timeoutHandle: NodeJS.Timeout;
    const timeout = new Promise<null>((resolve) => { timeoutHandle = setTimeout(() => resolve(null), timeoutMs); });
    const read = async (): Promise<Event | null> => {
      while (true) {
        const end = this.buffer.indexOf('\n\n');
        if (end !== -1) {
          const frame = this.buffer.slice(0, end);
          this.buffer = this.buffer.slice(end + 2);
          const data = frame.split('\n').find((line) => line.startsWith('data: '));
          if (data) return JSON.parse(data.slice(6)) as Event;
          continue;
        }
        const chunk = await this.reader.read();
        if (chunk.done) return null;
        this.buffer += new TextDecoder().decode(chunk.value);
      }
    };
    try { return await Promise.race([read(), timeout]); }
    finally { clearTimeout(timeoutHandle!); }
  }
  close(): void { this.controller.abort(); }
}

async function guest() {
  const response = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
    remoteAddress: `2001:db8:${randomUUID().slice(0, 4)}::1` });
  assert.equal(response.statusCode, 201, response.body);
  const value = response.json<{ account: { uid: string }; session: { accessToken: string } }>();
  accounts.add(value.account.uid);
  return value;
}
async function group(token: string) {
  const response = await app.inject({ method: 'POST', url: '/v1/groups',
    headers: { ...auth(token), 'idempotency-key': randomUUID() },
    payload: { name: `N03 ${randomUUID()}`, icon: '🏖️', firstMemberName: 'Owner' } });
  assert.equal(response.statusCode, 201, response.body);
  const id = response.json<{ group: { id: string } }>().group.id;
  groups.add(id);
  return id;
}
async function addMember(token: string, groupId: string) {
  const response = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/members`,
    headers: auth(token), payload: { name: `Member ${randomUUID()}` } });
  assert.equal(response.statusCode, 201, response.body);
  return response.json<{ id: string }>().id;
}
async function stream(base: string, token: string, cursor?: string): Promise<EventStream> {
  const controller = new AbortController();
  const headers: Record<string, string> = auth(token);
  if (cursor !== undefined) headers['last-event-id'] = cursor;
  const response = await fetch(`${base}/v1/events`, { headers, signal: controller.signal });
  assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
  return new EventStream(response, controller);
}

test('N-03 committed outbox, real SSE authorization, replay and revocation', async (suite) => {
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const streams: EventStream[] = [];
  try {
    const a = await guest();
    const b = await guest();
    const aToken = a.session.accessToken;
    const bToken = b.session.accessToken;
    const aGroup = await group(aToken);
    const bGroup = await group(bToken);

    await suite.test('local metrics expose only aggregate counters', async () => {
      const metrics = await app.inject('/health/metrics');
      assert.equal(metrics.statusCode, 200);
      const value = metrics.json<any>();
      assert.equal(typeof value.pool.total, 'number');
      assert.equal(typeof value.sse.activeStreams, 'number');
      assert.equal(typeof value.requests.success, 'number');
      assert.doesNotMatch(metrics.body, new RegExp(`${a.account.uid}|${b.account.uid}|accessToken|password`));
    });

    await suite.test('migration-pending account cannot use SSE with a stale session', async () => {
      const source = await guest();
      const created = await registerGuestFixture(app, db, registrationTestMailKey,
        source.session.accessToken, { email: `sse-pending-${randomUUID()}@example.test`,
          password: 'N07 test password 123!', myName: 'Pending' });
      assert.equal(created.statusCode, 200, created.body);
      const token = created.json<{ session: { accessToken: string } }>().session.accessToken;
      await group(token);
      await db.query("UPDATE accounts SET migration_state='migration_pending' WHERE uid=$1",
        [source.account.uid]);
      const ordinary = await app.inject({ url: '/v1/me', headers: auth(token) });
      assert.equal(ordinary.statusCode, 401);
      const controller = new AbortController();
      try {
        const response = await fetch(`${base}/v1/events`,
          { headers: auth(token), signal: controller.signal });
        assert.equal(response.status, 401,
          'SSE must enforce the same active-account boundary as ordinary API routes');
      } finally { controller.abort(); }
    });

    await suite.test('unauthorized, malformed/future/expired cursors fail before streaming', async () => {
      assert.equal((await fetch(`${base}/v1/events`)).status, 401);
      assert.equal((await fetch(`${base}/v1/events`, { headers: { ...auth(aToken), 'last-event-id': 'bad' } })).status, 422);
      assert.equal((await fetch(`${base}/v1/events`, { headers: {
        ...auth(aToken), 'last-event-id': '9223372036854775807',
      } })).status, 422);
      const latest = await db.query<{ event_id: string }>(
        'SELECT max(event_id)::text AS event_id FROM outbox_events');
      const floor = latest.rows[0]!.event_id;
      await db.query('UPDATE outbox_retention_state SET min_replay_event_id=$1', [floor]);
      try {
        assert.equal((await fetch(`${base}/v1/events`, { headers: {
          ...auth(aToken), 'last-event-id': '0',
        } })).status, 410);
      } finally { await db.query('UPDATE outbox_retention_state SET min_replay_event_id=0'); }
    });

    await suite.test('committed event reaches only member; rollback produces no row', async () => {
      const aStream = await stream(base, aToken);
      const bStream = await stream(base, bToken);
      streams.push(aStream, bStream);
      await addMember(aToken, aGroup);
      const event = await aStream.next();
      assert.equal(event?.groupId, aGroup);
      assert.equal(event?.kind, 'member.created');
      assert.equal(event?.revision, '1');
      assert.equal(await bStream.next(1400), null, 'cross-group event must not reach B');
      const before = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM outbox_events WHERE group_id=$1', [aGroup]);
      await assert.rejects(transaction(db, async (client) => {
        await appendGroupEvent(client, aGroup, '1', 'group.updated', randomUUID());
        throw new Error('test rollback');
      }), /test rollback/);
      const after = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM outbox_events WHERE group_id=$1', [aGroup]);
      assert.equal(after.rows[0]!.count, before.rows[0]!.count);
      aStream.close(); bStream.close();
    });

    await suite.test('replay after disconnected worker/server and concurrent readers use stable ID', async () => {
      const last = await db.query<{ event_id: string }>(
        'SELECT max(event_id)::text AS event_id FROM outbox_events WHERE group_id=$1', [aGroup]);
      const cursor = last.rows[0]!.event_id;
      await addMember(aToken, aGroup); // commit while no SSE client is connected
      const secondServer = buildApp(config, db);
      const secondBase = await secondServer.listen({ host: '127.0.0.1', port: 0 });
      try {
        const first = await stream(base, aToken, cursor);
        const second = await stream(secondBase, aToken, cursor);
        streams.push(first, second);
        const [one, two] = await Promise.all([first.next(), second.next()]);
        assert.equal(one?.eventId, two?.eventId);
        assert.equal(one?.kind, 'member.created');
        first.close(); second.close();
      } finally { await secondServer.close(); }
    });

    await suite.test('session logout and membership leave stop an open stream', async () => {
      const bStream = await stream(base, bToken);
      streams.push(bStream);
      const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: auth(bToken) });
      assert.equal(logout.statusCode, 204);
      assert.equal(await bStream.next(4000), null);

      const joiner = await guest();
      const invite = await app.inject({ method: 'POST', url: `/v1/groups/${aGroup}/invites`, headers: auth(aToken) });
      assert.equal(invite.statusCode, 201);
      const token = invite.json<{ token: string }>().token;
      const joined = await app.inject({ method: 'POST', url: `/v1/invites/${token}/join`,
        headers: auth(joiner.session.accessToken) });
      assert.equal(joined.statusCode, 200);
      const claimId = joined.json<{ eligibleMembers: Array<{ id: string }> }>().eligibleMembers[0]?.id;
      assert.ok(claimId);
      const claim = await app.inject({ method: 'POST', url: `/v1/groups/${aGroup}/identity/claim`,
        headers: auth(joiner.session.accessToken), payload: { memberId: claimId } });
      assert.equal(claim.statusCode, 200, claim.body);
      const joinStream = await stream(base, joiner.session.accessToken);
      streams.push(joinStream);
      const remainingMemberStream = await stream(base, aToken);
      streams.push(remainingMemberStream);
      const leave = await app.inject({ method: 'POST', url: `/v1/groups/${aGroup}/leave`,
        headers: auth(joiner.session.accessToken) });
      assert.equal(leave.statusCode, 204);
      const leaveEvent = await remainingMemberStream.next();
      assert.equal(leaveEvent?.groupId, aGroup);
      assert.equal(leaveEvent?.kind, 'group.member_left');
      const access = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM group_memberships WHERE group_id=$1 AND account_uid=$2',
        [aGroup, joiner.account.uid]);
      assert.equal(access.rows[0]?.count, 0);
      const survivingView = await app.inject({ url: `/v1/groups/${aGroup}`, headers: auth(aToken) });
      assert.equal(survivingView.statusCode, 200, survivingView.body);
      const departed = survivingView.json<{ members: Array<{ id: string; userId: string | null;
        hasGroupAccess: boolean | null }> }>().members.find((member) => member.id === claimId);
      assert.equal(departed?.userId, joiner.account.uid,
        'accounting Member and historical link remain stable after leave');
      assert.equal(departed?.hasGroupAccess, false);
      assert.equal(await joinStream.next(4000), null);
      const rejoined = await app.inject({ method: 'POST', url: `/v1/invites/${token}/join`,
        headers: auth(joiner.session.accessToken) });
      assert.equal(rejoined.statusCode, 200, rejoined.body);
      assert.equal(rejoined.json<{ identityStatus: string }>().identityStatus, 'resolved');
      assert.equal((await remainingMemberStream.next())?.kind, 'group.joined');
      const afterRejoin = (await app.inject({ url: `/v1/groups/${aGroup}`,
        headers: auth(aToken) })).json<{ members: Array<{ id: string; hasGroupAccess: boolean | null }> }>();
      assert.equal(afterRejoin.members.find((member) => member.id === claimId)?.hasGroupAccess, true);
      remainingMemberStream.close();
    });

    await suite.test('two members receive expense, edit, PAID and delete invalidations', async () => {
      const shared = await group(aToken);
      const otherMemberId = await addMember(aToken, shared);
      const other = await guest();
      const invited = await app.inject({ method: 'POST', url: `/v1/groups/${shared}/invites`,
        headers: auth(aToken) });
      assert.equal(invited.statusCode, 201, invited.body);
      const joined = await app.inject({ method: 'POST',
        url: `/v1/invites/${invited.json<{ token: string }>().token}/join`,
        headers: auth(other.session.accessToken) });
      assert.equal(joined.statusCode, 200, joined.body);
      const claimed = await app.inject({ method: 'POST', url: `/v1/groups/${shared}/identity/claim`,
        headers: auth(other.session.accessToken), payload: { memberId: otherMemberId } });
      assert.equal(claimed.statusCode, 200, claimed.body);
      const snapshot = (await app.inject({ url: `/v1/groups/${shared}`, headers: auth(aToken) })).json<{
        group: { accountingRevision: string }; members: Array<{ id: string }> }>();
      const creatorMemberId = snapshot.members.find((member) => member.id !== otherMemberId)!.id;
      const otherStream = await stream(base, other.session.accessToken);
      streams.push(otherStream);
      const expenseUrl = `/v1/groups/${shared}/expenses`;
      const payload = { title: 'Shared trip', amount: '101', paidByMemberId: creatorMemberId,
        participants: [{ memberId: creatorMemberId, included: true },
          { memberId: otherMemberId, included: true }] };
      const created = await app.inject({ method: 'POST', url: expenseUrl,
        headers: { ...auth(aToken), 'idempotency-key': randomUUID(),
          'if-match': snapshot.group.accountingRevision }, payload });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal((await otherStream.next())?.kind, 'expense.created');
      const creation = created.json<{ expense: { id: string }; accountingRevision: string;
        settlements: Array<{ id: string; status: string }> }>();
      const observed = await app.inject({ url: `/v1/groups/${shared}`, headers: auth(other.session.accessToken) });
      assert.equal(observed.json<{ expenses: Array<{ id: string }> }>().expenses[0]?.id, creation.expense.id);

      const edited = await app.inject({ method: 'PATCH', url: `${expenseUrl}/${creation.expense.id}`,
        headers: { ...auth(aToken), 'if-match': creation.accountingRevision },
        payload: { ...payload, title: 'Shared trip edited' } });
      assert.equal(edited.statusCode, 200, edited.body);
      assert.equal((await otherStream.next())?.kind, 'expense.updated');
      const afterEdit = edited.json<{ accountingRevision: string;
        settlements: Array<{ id: string; status: string }> }>();
      const pending = afterEdit.settlements.find((item) => item.status === 'pending');
      assert.ok(pending);
      const paid = await app.inject({ method: 'POST',
        url: `/v1/groups/${shared}/settlements/${pending.id}/mark-paid`, headers: auth(aToken) });
      assert.equal(paid.statusCode, 200, paid.body);
      assert.equal((await otherStream.next())?.kind, 'settlement.paid');
      const paidSnapshot = await app.inject({ url: `/v1/groups/${shared}`, headers: auth(other.session.accessToken) });
      assert.equal(paidSnapshot.json<{ settlements: Array<{ id: string; status: string }> }>()
        .settlements.find((item) => item.id === pending.id)?.status, 'paid');

      const current = paidSnapshot.json<{ group: { accountingRevision: string } }>();
      const removed = await app.inject({ method: 'DELETE', url: `${expenseUrl}/${creation.expense.id}`,
        headers: { ...auth(aToken), 'if-match': current.group.accountingRevision } });
      assert.equal(removed.statusCode, 200, removed.body);
      assert.equal((await otherStream.next())?.kind, 'expense.deleted');
      const finalSnapshot = (await app.inject({ url: `/v1/groups/${shared}`,
        headers: auth(other.session.accessToken) })).json<{
          expenses: Array<unknown>; settlements: Array<{ id: string; status: string }> }>();
      assert.equal(finalSnapshot.expenses.length, 0);
      assert.equal(finalSnapshot.settlements.find((item) => item.id === pending.id)?.status, 'paid');
      otherStream.close();
    });

    await suite.test('session expiry closes stream; Member unlink keeps membership stream alive', async () => {
      const expiring = await guest();
      const expiringStream = await stream(base, expiring.session.accessToken);
      streams.push(expiringStream);
      await db.query("UPDATE sessions SET expires_at=issued_at+interval '1 microsecond' WHERE account_uid=$1",
        [expiring.account.uid]);
      assert.equal(await expiringStream.next(4000), null);

      const manualId = await addMember(aToken, aGroup);
      const member = await guest();
      const invite = await app.inject({ method: 'POST', url: `/v1/groups/${aGroup}/invites`, headers: auth(aToken) });
      assert.equal(invite.statusCode, 201);
      const join = await app.inject({ method: 'POST', url: `/v1/invites/${invite.json<any>().token}/join`,
        headers: auth(member.session.accessToken) });
      assert.equal(join.statusCode, 200);
      const claim = await app.inject({ method: 'POST', url: `/v1/groups/${aGroup}/identity/claim`,
        headers: auth(member.session.accessToken), payload: { memberId: manualId } });
      assert.equal(claim.statusCode, 200);
      const memberStream = await stream(base, member.session.accessToken);
      streams.push(memberStream);
      const remove = await app.inject({ method: 'DELETE', url: `/v1/groups/${aGroup}/members/${manualId}`,
        headers: auth(aToken) });
      assert.equal(remove.statusCode, 204, remove.body);
      assert.equal((await memberStream.next())?.kind, 'member.deleted');
      const membership = await db.query<{ member_id: string | null }>(
        'SELECT member_id FROM group_memberships WHERE account_uid=$1 AND group_id=$2',
        [member.account.uid, aGroup]);
      assert.equal(membership.rows[0]?.member_id, null);
      await addMember(aToken, aGroup);
      assert.equal((await memberStream.next())?.kind, 'member.created');
      memberStream.close();
    });

    await suite.test('lost PostgreSQL pool socket reconnects and SSE resumes durable event', async () => {
      const adminUser = process.env.TRIPI_MIGRATION_ADMIN_USER;
      const adminPassword = process.env.TRIPI_MIGRATION_PASSWORD;
      assert.ok(adminUser && adminPassword,
        'isolated socket recovery test requires migration admin credentials');
      const isolated = new pg.Pool({ host: config.pgHost, port: config.pgPort,
        database: config.pgDatabase, user: config.pgUser, password: config.pgPassword,
        max: 1, application_name: 'tripi_n03_recovery' });
      isolated.on('error', () => {});
      const otherApp = buildApp(config, isolated);
      const admin = new pg.Pool({ host: config.pgHost, port: config.pgPort,
        database: config.pgDatabase, user: adminUser,
        password: adminPassword });
      let recoveryStream: EventStream | undefined;
      try {
        const otherBase = await otherApp.listen({ host: '127.0.0.1', port: 0 });
        recoveryStream = await stream(otherBase, aToken);
        const pid = await isolated.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const killed = await admin.query<{ stopped: boolean }>('SELECT pg_terminate_backend($1) AS stopped',
          [pid.rows[0]!.pid]);
        assert.equal(killed.rows[0]!.stopped, true);
        await addMember(aToken, aGroup);
        assert.equal((await recoveryStream.next(5000))?.kind, 'member.created');
      } finally {
        recoveryStream?.close();
        try { await otherApp.close(); }
        finally { await isolated.end(); await admin.end(); }
      }
    });

    await suite.test('no secret or invite token is stored in outbox metadata', async () => {
      const rows = await db.query<{ metadata: unknown; kind: string }>(
        'SELECT metadata,kind FROM outbox_events WHERE group_id=ANY($1::text[])', [[aGroup, bGroup]]);
      assert.ok(rows.rows.length > 0);
      for (const row of rows.rows) {
        assert.deepEqual(Object.keys(row.metadata as object), ['requestId']);
        assert.doesNotMatch(JSON.stringify(row), /Bearer|password|refreshToken|splitvibe:\/\/join/);
      }
    });
  } finally {
    for (const item of streams) item.close();
    for (const groupId of groups) {
      await db.query('DELETE FROM expenses WHERE group_id=$1', [groupId]);
      await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    }
    for (const uid of accounts) await db.query('DELETE FROM accounts WHERE uid=$1', [uid]);
    await app.close();
    await db.end();
  }
});
