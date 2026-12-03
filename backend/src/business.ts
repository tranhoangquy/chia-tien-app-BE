import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { AccountingError, calculateBalances, recompute, removeMember, validateExpense, validatePersistedExpense,
  type Expense, type Member, type Payment, type Participant } from './accounting.js';
import type { Database } from './database.js';
import { transaction } from './database.js';
import { actorFor, ApiFailure } from './http.js';
import type { Actor } from './authorization.js';
import { checkRateLimit } from './security.js';
import { appendGroupEvent } from './outbox.js';

type RecordValue = Record<string, unknown>;
type GroupRow = { id: string; name: string; icon: string; creator_uid: string;
  created_at: Date; accounting_revision: string };
const maxVnd = 9223372036854775807n;
const tokenAlphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const fail = (status: number, code: string): never => { throw new ApiFailure(status, code, code); };
function body(value: unknown, required: string[], allowed = required): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(422, 'invalid_request');
  const object = value as RecordValue;
  if (required.some((key) => !(key in object)) || Object.keys(object).some((key) => !allowed.includes(key))) {
    return fail(422, 'invalid_request');
  }
  return object;
}
function name(value: unknown, code = 'invalid_name'): string {
  if (typeof value !== 'string') return fail(422, code);
  const clean = value.trim().replace(/\s+/gu, ' ');
  if (clean.length < 1 || clean.length > 120) return fail(422, code);
  return clean;
}
const normalized = (value: string): string => value.trim().replace(/\s+/gu, ' ').toLowerCase();
async function uniqueMemberName(client: PoolClient, groupId: string, memberName: string,
  exceptId?: string): Promise<void> {
  const result = await client.query(`SELECT 1 FROM active_members
    WHERE group_id=$1 AND normalized_name=$2 AND ($3::text IS NULL OR member_id<>$3)`,
    [groupId, normalized(memberName), exceptId ?? null]);
  if (result.rowCount) return fail(409, 'duplicate_member_name');
}
function nonempty(value: unknown, code = 'invalid_id'): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) return fail(422, code);
  return value;
}
export function parseVnd(value: unknown, positive = true): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return fail(422, 'invalid_amount');
  const amount = BigInt(value);
  if (amount > maxVnd || (positive && amount === 0n)) return fail(422, 'invalid_amount');
  return amount;
}
function revisionHeader(request: FastifyRequest): bigint {
  const value = request.headers['if-match'];
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return fail(428, 'revision_required');
  return BigInt(value);
}
function idempotencyKey(request: FastifyRequest): string {
  const value = request.headers['idempotency-key'];
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) return fail(422, 'idempotency_key_required');
  return value;
}
function deterministicId(scope: string): string {
  return createHash('sha256').update(scope).digest('hex').slice(0, 32);
}
function groupWire(row: GroupRow, slot?: number | null) {
  return { id: row.id, name: row.name, icon: row.icon, createdAt: row.created_at.toISOString(),
    createdByUid: row.creator_uid, accountingRevision: row.accounting_revision.toString(),
    guestQuotaSlot: slot === null || slot === undefined ? null : String(slot) };
}
function memberWire(groupId: string, member: Member & { hasGroupAccess?: boolean | null }) {
  return { id: member.id, groupId, name: member.name, userId: member.userId,
    ...(member.hasGroupAccess !== undefined ? { hasGroupAccess: member.hasGroupAccess } : {}) };
}
function expenseWire(groupId: string, expense: Expense & { title: string; note: string | null;
  createdAt: Date; updatedAt: Date }) {
  return { id: expense.id, groupId, title: expense.title, note: expense.note,
    amount: expense.amount.toString(), paidByMemberId: expense.payer,
    createdAt: expense.createdAt.toISOString(), updatedAt: expense.updatedAt.toISOString(),
    participants: expense.participants.map((p) => ({ memberId: p.memberId, included: p.included,
      finalOwedAmount: p.owed.toString() })) };
}
type StoredExpense = Expense & { title: string; note: string | null; createdAt: Date; updatedAt: Date };
type StoredPayment = Payment & { status: 'paid' | 'pending'; groupId: string };
function settlementWire(row: StoredPayment) {
  return { id: row.id, groupId: row.groupId, fromMemberId: row.from, toMemberId: row.to,
    amount: row.amount.toString(), status: row.status, createdAt: row.createdAt,
    paidAt: row.status === 'paid' ? row.paidAt : null, fromMemberName: row.fromName,
    toMemberName: row.toName };
}
async function loadMembers(client: PoolClient, groupId: string): Promise<Array<Member & { hasGroupAccess: boolean | null }>> {
  const rows = await client.query<{ member_id: string; name: string; account_uid: string | null;
    has_group_access: boolean | null }>(
    `SELECT am.member_id,am.name,am.account_uid,
      CASE WHEN am.account_uid IS NULL THEN NULL ELSE gm.account_uid IS NOT NULL END AS has_group_access
     FROM active_members am LEFT JOIN group_memberships gm
       ON gm.group_id=am.group_id AND gm.account_uid=am.account_uid
     WHERE am.group_id=$1 ORDER BY am.member_id`,
    [groupId]);
  return rows.rows.map((row) => ({ id: row.member_id, name: row.name,
    userId: row.account_uid, hasGroupAccess: row.has_group_access }));
}
async function loadExpenses(client: PoolClient, groupId: string): Promise<StoredExpense[]> {
  const rows = await client.query<{ id: string; title: string; note: string | null; amount: string;
    paid_by_member_id: string; created_at: Date; updated_at: Date }>(
    'SELECT id,title,note,amount,paid_by_member_id,created_at,updated_at FROM expenses WHERE group_id=$1 ORDER BY created_at,id',
    [groupId]);
  const participants = await client.query<{ expense_id: string; member_id: string; included: boolean;
    final_owed_amount: string }>(
    'SELECT expense_id,member_id,included,final_owed_amount FROM expense_participants WHERE group_id=$1 ORDER BY expense_id,position',
    [groupId]);
  const byExpense = new Map<string, Participant[]>();
  for (const row of participants.rows) {
    const list = byExpense.get(row.expense_id) ?? [];
    list.push({ memberId: row.member_id, included: row.included, owed: BigInt(row.final_owed_amount) });
    byExpense.set(row.expense_id, list);
  }
  return rows.rows.map((row) => {
    const expense = { id: row.id, title: row.title, note: row.note,
    amount: BigInt(row.amount), payer: row.paid_by_member_id, participants: byExpense.get(row.id) ?? [],
    createdAt: row.created_at, updatedAt: row.updated_at };
    try { validatePersistedExpense(expense); }
    catch (error) { accountingFailure(error); }
    return expense;
  });
}
async function loadSettlements(client: PoolClient, groupId: string): Promise<StoredPayment[]> {
  const rows = await client.query<{ id: string; from_member_id: string; to_member_id: string;
    amount: string; status: 'paid' | 'pending'; created_at: Date; paid_at: Date | null;
    from_member_name: string | null; to_member_name: string | null }>(
    'SELECT * FROM settlements WHERE group_id=$1 ORDER BY created_at,id', [groupId]);
  return rows.rows.map((row) => ({ id: row.id, groupId, from: row.from_member_id,
    to: row.to_member_id, amount: BigInt(row.amount), status: row.status,
    createdAt: row.created_at.toISOString(), paidAt: row.paid_at?.toISOString() ?? '',
    fromName: row.from_member_name, toName: row.to_member_name }));
}
async function groupAccess(client: PoolClient, actor: Actor, groupId: string, lock = false): Promise<GroupRow> {
  await sessionAlive(client, actor);
  const group = await client.query<GroupRow>(
    `SELECT g.* FROM groups g JOIN group_memberships m ON m.group_id=g.id
     WHERE g.id=$1 AND m.account_uid=$2 ${lock ? 'FOR UPDATE OF g' : ''}`,
    [groupId, actor.uid]);
  return group.rows[0] ?? fail(403, 'group_access_denied');
}
async function sessionAlive(client: PoolClient, actor: Actor): Promise<void> {
  const result = await client.query(`SELECT 1 FROM sessions WHERE id=$1 AND account_uid=$2
    AND revoked_at IS NULL AND expires_at>now() FOR SHARE`, [actor.sessionId, actor.uid]);
  if (result.rowCount !== 1) return fail(401, 'unauthorized');
}
async function bumpRevision(client: PoolClient, groupId: string): Promise<string> {
  const result = await client.query<{ accounting_revision: string }>(
    'UPDATE groups SET accounting_revision=accounting_revision+1 WHERE id=$1 RETURNING accounting_revision', [groupId]);
  return result.rows[0]!.accounting_revision;
}
async function refreshPending(client: PoolClient, groupId: string): Promise<StoredPayment[]> {
  const members = await loadMembers(client, groupId);
  const expenses = await loadExpenses(client, groupId);
  const paid = (await loadSettlements(client, groupId)).filter((row) => row.status === 'paid');
  const current = recompute(members, expenses, paid);
  const names = new Map(members.map((member) => [member.id, member.name]));
  for (const item of paid) {
    if (item.fromName && !names.has(item.from)) names.set(item.from, item.fromName);
    if (item.toName && !names.has(item.to)) names.set(item.to, item.toName);
  }
  await client.query("DELETE FROM settlements WHERE group_id=$1 AND status='pending'", [groupId]);
  for (const transfer of current.pending) {
    await client.query(`INSERT INTO settlements (group_id,id,from_member_id,to_member_id,amount,status,
      from_member_name,to_member_name) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7)`,
    [groupId, randomUUID(), transfer.from, transfer.to, transfer.amount.toString(),
      names.get(transfer.from) ?? null, names.get(transfer.to) ?? null]);
  }
  return loadSettlements(client, groupId);
}
function expenseInput(value: unknown) {
  const object = body(value, ['title', 'amount', 'paidByMemberId', 'participants'],
    ['title', 'note', 'amount', 'paidByMemberId', 'participants']);
  const title = name(object.title, 'empty_title');
  const amount = parseVnd(object.amount);
  const payer = nonempty(object.paidByMemberId, 'payer_not_in_group');
  const note = object.note === undefined || object.note === null ? null :
    typeof object.note === 'string' && object.note.length <= 4000 ? object.note : fail(422, 'invalid_note');
  if (!Array.isArray(object.participants) || object.participants.length < 1 || object.participants.length > 500) {
    return fail(422, 'no_participants');
  }
  const participants = object.participants.map((value) => {
    const row = body(value, ['memberId', 'included']);
    if (typeof row.included !== 'boolean') return fail(422, 'invalid_participant');
    return { memberId: nonempty(row.memberId), included: row.included };
  });
  return { title, amount, payer, note, participants };
}
function accountingFailure(error: unknown): never {
  if (error instanceof AccountingError) return fail(409, error.code);
  throw error;
}
async function snapshot(client: PoolClient, actor: Actor, groupId: string) {
  const group = await groupAccess(client, actor, groupId, true);
  const totals = await client.query<{ total_expense_vnd: string; pending_total_vnd: string }>(
    `SELECT COALESCE((SELECT sum(amount) FROM expenses WHERE group_id=$1),0)::text AS total_expense_vnd,
      COALESCE((SELECT sum(amount) FROM settlements WHERE group_id=$1 AND status='pending'),0)::text AS pending_total_vnd`,
    [groupId]);
  const membership = await client.query<{ source: string; member_id: string | null }>(
    'SELECT source,member_id FROM group_memberships WHERE account_uid=$1 AND group_id=$2', [actor.uid, groupId]);
  const slot = await client.query<{ slot_no: number }>('SELECT slot_no FROM guest_group_slots WHERE group_id=$1', [groupId]);
  const total = totals.rows[0]!;
  return { group: { ...groupWire(group, slot.rows[0]?.slot_no),
    totalExpenseVnd: total.total_expense_vnd, pendingTotalVnd: total.pending_total_vnd },
    membership: { groupId, source: membership.rows[0]!.source, memberId: membership.rows[0]!.member_id },
    members: (await loadMembers(client, groupId)).map((member) => memberWire(groupId, member)),
    expenses: (await loadExpenses(client, groupId)).map((expense) => expenseWire(groupId, expense)),
    settlements: (await loadSettlements(client, groupId)).map(settlementWire) };
}

export function registerBusinessRoutes(app: FastifyInstance, db: Database): void {
  app.get('/v1/groups', async (request) => {
    const actor = await actorFor(request, db);
    const result = await db.query<GroupRow & { slot_no: number | null }>(
      `SELECT g.*,s.slot_no FROM groups g JOIN group_memberships m ON m.group_id=g.id
       LEFT JOIN guest_group_slots s ON s.group_id=g.id WHERE m.account_uid=$1 ORDER BY g.created_at DESC,g.id`,
      [actor.uid]);
    return result.rows.map((row) => groupWire(row, row.slot_no));
  });
  app.post('/v1/groups', async (request, reply) => {
    const actor = await actorFor(request, db);
    const key = idempotencyKey(request);
    const input = body(request.body, ['name', 'icon', 'firstMemberName']);
    const groupName = name(input.name, 'empty_group_name');
    const memberName = name(input.firstMemberName, 'empty_member_name');
    if (typeof input.icon !== 'string' || input.icon.length > 120) return fail(422, 'invalid_icon');
    const groupId = deterministicId(`group:${actor.uid}:${key}`);
    const memberId = `member-account-${encodeURIComponent(actor.uid)}`;
    const requestHash = createHash('sha256').update(JSON.stringify([groupName, input.icon, memberName])).digest();
    const result = await transaction(db, async (client) => {
      await sessionAlive(client, actor);
      await client.query('SELECT 1 FROM accounts WHERE uid=$1 FOR UPDATE', [actor.uid]);
      const prior = await client.query<{ request_hash: Buffer; resource_id: string }>(
        "SELECT request_hash,resource_id FROM idempotency_records WHERE account_uid=$1 AND scope='group:create' AND key=$2",
        [actor.uid, key]);
      const existing = await client.query<GroupRow>('SELECT * FROM groups WHERE id=$1', [groupId]);
      if (prior.rows[0]) {
        if (!prior.rows[0].request_hash.equals(requestHash) || prior.rows[0].resource_id !== groupId) {
          return fail(409, 'idempotency_conflict');
        }
        if (!existing.rows[0]) return fail(409, 'idempotency_target_gone');
        return snapshot(client, actor, groupId);
      }
      if (existing.rows[0]) return fail(409, 'idempotency_conflict');
      let slot: number | null = null;
      if (actor.kind === 'guest') {
        const taken = await client.query<{ slot_no: number }>(
          'SELECT slot_no FROM guest_group_slots WHERE account_uid=$1 ORDER BY slot_no', [actor.uid]);
        slot = [0, 1, 2].find((candidate) => !taken.rows.some((row) => row.slot_no === candidate)) ?? null;
        if (slot === null) return fail(409, 'guest_group_quota_exceeded');
      }
      await client.query('INSERT INTO groups (id,name,icon,creator_uid) VALUES ($1,$2,$3,$4)',
        [groupId, groupName, input.icon, actor.uid]);
      await client.query('INSERT INTO member_identities (group_id,member_id,last_known_name) VALUES ($1,$2,$3)',
        [groupId, memberId, memberName]);
      await client.query(`INSERT INTO active_members (group_id,member_id,name,normalized_name,account_uid)
        VALUES ($1,$2,$3,$4,$5)`, [groupId, memberId, memberName, normalized(memberName), actor.uid]);
      await client.query(`INSERT INTO group_memberships (account_uid,group_id,source,member_id)
        VALUES ($1,$2,'creator',$3)`, [actor.uid, groupId, memberId]);
      if (slot !== null) await client.query(
        'INSERT INTO guest_group_slots (account_uid,slot_no,group_id) VALUES ($1,$2,$3)', [actor.uid, slot, groupId]);
      await client.query(`INSERT INTO idempotency_records (account_uid,scope,key,request_hash,resource_id)
        VALUES ($1,'group:create',$2,$3,$4)`, [actor.uid, key, requestHash, groupId]);
      await appendGroupEvent(client, groupId, '0', 'group.created', request.id);
      return snapshot(client, actor, groupId);
    });
    return reply.code(201).send(result);
  });
  app.get('/v1/groups/:groupId', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    return transaction(db, (client) => snapshot(client, actor, groupId));
  });
  app.patch('/v1/groups/:groupId', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    const input = body(request.body, [], ['name', 'icon']);
    if (Object.keys(input).length === 0) return fail(422, 'invalid_request');
    const groupName = input.name === undefined ? undefined : name(input.name, 'empty_group_name');
    if (input.icon !== undefined && (typeof input.icon !== 'string' || input.icon.length > 120)) return fail(422, 'invalid_icon');
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      const result = await client.query<GroupRow>(
        'UPDATE groups SET name=COALESCE($2,name),icon=COALESCE($3,icon) WHERE id=$1 RETURNING *',
        [groupId, groupName ?? null, input.icon ?? null]);
      const slot = await client.query<{ slot_no: number }>('SELECT slot_no FROM guest_group_slots WHERE group_id=$1', [groupId]);
      await appendGroupEvent(client, groupId, result.rows[0]!.accounting_revision,
        'group.updated', request.id);
      return groupWire(result.rows[0]!, slot.rows[0]?.slot_no);
    });
  });
  app.delete('/v1/groups/:groupId', async (request, reply) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    await transaction(db, async (client) => {
      const group = await groupAccess(client, actor, groupId, true);
      if (group.creator_uid !== actor.uid) return fail(403, 'creator_required');
      // The participant→active_member FK is RESTRICT (not a deferred NO ACTION).
      // Remove expenses first, then the group cascade may remove member/access
      // rows and immutable PAID history as the explicit whole-group deletion.
      await client.query('DELETE FROM expenses WHERE group_id=$1', [groupId]);
      await client.query('DELETE FROM groups WHERE id=$1', [groupId]);
      await appendGroupEvent(client, groupId, group.accounting_revision, 'group.deleted', request.id);
    });
    return reply.code(204).send();
  });
  app.post('/v1/groups/:groupId/leave', async (request, reply) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    await transaction(db, async (client) => {
      const group = await groupAccess(client, actor, groupId, true);
      if (group.creator_uid === actor.uid) return fail(403, 'creator_cannot_leave');
      await client.query('DELETE FROM group_memberships WHERE account_uid=$1 AND group_id=$2', [actor.uid, groupId]);
      await appendGroupEvent(client, groupId, group.accounting_revision, 'group.member_left', request.id);
    });
    return reply.code(204).send();
  });
  app.get('/v1/groups/:groupId/members', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      return (await loadMembers(client, groupId)).map((member) => memberWire(groupId, member));
    });
  });
  app.post('/v1/groups/:groupId/members', async (request, reply) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    const memberName = name(body(request.body, ['name']).name, 'empty_member_name');
    const result = await transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      await uniqueMemberName(client, groupId, memberName);
      const memberId = randomUUID();
      await client.query('INSERT INTO member_identities (group_id,member_id,last_known_name) VALUES ($1,$2,$3)',
        [groupId, memberId, memberName]);
      await client.query(`INSERT INTO active_members (group_id,member_id,name,normalized_name)
        VALUES ($1,$2,$3,$4)`, [groupId, memberId, memberName, normalized(memberName)]);
      const revision = await bumpRevision(client, groupId);
      await appendGroupEvent(client, groupId, revision, 'member.created', request.id);
      return memberWire(groupId, { id: memberId, name: memberName, userId: null });
    });
    return reply.code(201).send(result);
  });
  app.patch('/v1/groups/:groupId/members/:memberId', async (request) => {
    const actor = await actorFor(request, db);
    const { groupId, memberId } = request.params as { groupId: string; memberId: string };
    const memberName = name(body(request.body, ['name']).name, 'empty_member_name');
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      await uniqueMemberName(client, groupId, memberName, memberId);
      const result = await client.query<{ name: string; account_uid: string | null }>(
        `UPDATE active_members SET name=$3,normalized_name=$4 WHERE group_id=$1 AND member_id=$2
         RETURNING name,account_uid`, [groupId, memberId, memberName, normalized(memberName)]);
      if (!result.rows[0]) return fail(404, 'member_not_found');
      await client.query('UPDATE member_identities SET last_known_name=$3 WHERE group_id=$1 AND member_id=$2',
        [groupId, memberId, memberName]);
      const revision = await bumpRevision(client, groupId);
      await appendGroupEvent(client, groupId, revision, 'member.updated', request.id);
      return memberWire(groupId, { id: memberId, name: memberName, userId: result.rows[0].account_uid });
    });
  });
  app.delete('/v1/groups/:groupId/members/:memberId', async (request, reply) => {
    const actor = await actorFor(request, db);
    const { groupId, memberId } = request.params as { groupId: string; memberId: string };
    await transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      const members = await loadMembers(client, groupId);
      const expenses = await loadExpenses(client, groupId);
      const paid = (await loadSettlements(client, groupId)).filter((row) => row.status === 'paid');
      let updated: ReturnType<typeof removeMember>;
      try { updated = removeMember(members, expenses, paid, memberId); }
      catch (error) { return accountingFailure(error); }
      await client.query('UPDATE group_memberships SET member_id=NULL WHERE group_id=$1 AND member_id=$2',
        [groupId, memberId]);
      for (const expense of updated.expenses) {
        const before = expenses.find((row) => row.id === expense.id)!;
        if (!before.participants.some((row) => row.memberId === memberId)) continue;
        await client.query('DELETE FROM expense_participants WHERE group_id=$1 AND expense_id=$2 AND member_id=$3',
          [groupId, expense.id, memberId]);
        for (const participant of expense.participants) {
          await client.query(`UPDATE expense_participants SET final_owed_amount=$4
            WHERE group_id=$1 AND expense_id=$2 AND member_id=$3`,
          [groupId, expense.id, participant.memberId, participant.owed.toString()]);
        }
      }
      await client.query('DELETE FROM active_members WHERE group_id=$1 AND member_id=$2', [groupId, memberId]);
      await refreshPending(client, groupId);
      const revision = await bumpRevision(client, groupId);
      await appendGroupEvent(client, groupId, revision, 'member.deleted', request.id);
    });
    return reply.code(204).send();
  });
  app.post('/v1/groups/:groupId/identity/claim', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    const memberId = nonempty(body(request.body, ['memberId']).memberId);
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      const membership = await client.query<{ member_id: string | null }>(
        'SELECT member_id FROM group_memberships WHERE account_uid=$1 AND group_id=$2 FOR UPDATE',
        [actor.uid, groupId]);
      if (membership.rows[0]?.member_id && membership.rows[0].member_id !== memberId) {
        return fail(409, 'identity_already_selected');
      }
      const linked = await client.query<{ member_id: string }>(
        'SELECT member_id FROM active_members WHERE group_id=$1 AND account_uid=$2', [groupId, actor.uid]);
      if (linked.rows.some((row) => row.member_id !== memberId)) return fail(409, 'identity_already_linked');
      const selected = await client.query<{ name: string; account_uid: string | null }>(
        'SELECT name,account_uid FROM active_members WHERE group_id=$1 AND member_id=$2 FOR UPDATE',
        [groupId, memberId]);
      if (!selected.rows[0]) return fail(404, 'member_not_found');
      if (selected.rows[0].account_uid && selected.rows[0].account_uid !== actor.uid) {
        return fail(409, 'member_claimed_by_other_account');
      }
      await client.query('UPDATE active_members SET account_uid=$3 WHERE group_id=$1 AND member_id=$2',
        [groupId, memberId, actor.uid]);
      await client.query('UPDATE group_memberships SET member_id=$3 WHERE account_uid=$1 AND group_id=$2',
        [actor.uid, groupId, memberId]);
      const revision = await client.query<{ accounting_revision: string }>(
        'SELECT accounting_revision FROM groups WHERE id=$1', [groupId]);
      await appendGroupEvent(client, groupId, revision.rows[0]!.accounting_revision,
        'member.claimed', request.id);
      return memberWire(groupId, { id: memberId, name: selected.rows[0].name, userId: actor.uid });
    });
  });
  app.post('/v1/groups/:groupId/identity/new', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      const linked = await client.query<{ member_id: string; name: string }>(
        'SELECT member_id,name FROM active_members WHERE group_id=$1 AND account_uid=$2', [groupId, actor.uid]);
      if (linked.rows[0]) {
        await client.query('UPDATE group_memberships SET member_id=$3 WHERE account_uid=$1 AND group_id=$2',
          [actor.uid, groupId, linked.rows[0].member_id]);
        return memberWire(groupId, { id: linked.rows[0].member_id, name: linked.rows[0].name, userId: actor.uid });
      }
      const membership = await client.query<{ member_id: string | null }>(
        'SELECT member_id FROM group_memberships WHERE account_uid=$1 AND group_id=$2 FOR UPDATE',
        [actor.uid, groupId]);
      if (membership.rows[0]?.member_id) return fail(409, 'identity_already_selected');
      const account = await client.query<{ profile_name: string | null }>(
        'SELECT profile_name FROM accounts WHERE uid=$1', [actor.uid]);
      if (!account.rows[0]?.profile_name) return fail(409, 'profile_name_required');
      const memberName = name(account.rows[0].profile_name);
      const memberId = `member-account-${encodeURIComponent(actor.uid)}`;
      await uniqueMemberName(client, groupId, memberName);
      await client.query('INSERT INTO member_identities (group_id,member_id,last_known_name) VALUES ($1,$2,$3)',
        [groupId, memberId, memberName]);
      await client.query(`INSERT INTO active_members (group_id,member_id,name,normalized_name,account_uid)
        VALUES ($1,$2,$3,$4,$5)`, [groupId, memberId, memberName, normalized(memberName), actor.uid]);
      await client.query('UPDATE group_memberships SET member_id=$3 WHERE account_uid=$1 AND group_id=$2',
        [actor.uid, groupId, memberId]);
      const revision = await bumpRevision(client, groupId);
      await appendGroupEvent(client, groupId, revision, 'member.created', request.id);
      return memberWire(groupId, { id: memberId, name: memberName, userId: actor.uid });
    });
  });
  app.get('/v1/groups/:groupId/expenses', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      return (await loadExpenses(client, groupId)).map((expense) => expenseWire(groupId, expense));
    });
  });
  async function mutateExpense(request: FastifyRequest, action: 'create' | 'update' | 'delete') {
    const actor = await actorFor(request, db);
    const params = request.params as { groupId: string; expenseId?: string };
    const groupId = nonempty(params.groupId);
    const expected = revisionHeader(request);
    const input = action === 'delete' ? null : expenseInput(request.body);
    const key = action === 'create' ? idempotencyKey(request) : null;
    const expenseId = action === 'create' ? deterministicId(`expense:${groupId}:${actor.uid}:${key}`) :
      nonempty(params.expenseId);
    const requestHash = action === 'create' && input ? createHash('sha256').update(JSON.stringify([
      input.title, input.note, input.amount.toString(), input.payer, input.participants,
    ])).digest() : null;
    return transaction(db, async (client) => {
      const group = await groupAccess(client, actor, groupId, true);
      const existing = (await loadExpenses(client, groupId)).find((expense) => expense.id === expenseId);
      if (action === 'create') {
        const prior = await client.query<{ request_hash: Buffer; resource_id: string }>(
          'SELECT request_hash,resource_id FROM idempotency_records WHERE account_uid=$1 AND scope=$2 AND key=$3',
          [actor.uid, `expense:create:${groupId}`, key]);
        if (prior.rows[0]) {
          if (!requestHash || !prior.rows[0].request_hash.equals(requestHash) || prior.rows[0].resource_id !== expenseId) {
            return fail(409, 'idempotency_conflict');
          }
          if (!existing) return fail(409, 'idempotency_target_gone');
          return { expense: expenseWire(groupId, existing), accountingRevision: group.accounting_revision.toString(),
            settlements: (await loadSettlements(client, groupId)).map(settlementWire) };
        }
        if (existing) return fail(409, 'idempotency_conflict');
      }
      if (BigInt(group.accounting_revision) !== expected) return fail(409, 'accounting_revision_conflict');
      if (action !== 'create' && !existing) return fail(404, 'expense_not_found');
      if (action === 'delete') {
        await client.query('DELETE FROM expenses WHERE group_id=$1 AND id=$2', [groupId, expenseId]);
      } else if (input) {
        const members = await loadMembers(client, groupId);
        let participants: Participant[];
        try { participants = validateExpense(input, new Set(members.map((member) => member.id))); }
        catch (error) { return accountingFailure(error); }
        if (action === 'create') {
          await client.query(`INSERT INTO expenses (group_id,id,title,note,amount,paid_by_member_id)
            VALUES ($1,$2,$3,$4,$5,$6)`, [groupId, expenseId, input.title, input.note,
            input.amount.toString(), input.payer]);
        } else {
          await client.query(`UPDATE expenses SET title=$3,note=$4,amount=$5,paid_by_member_id=$6,
            updated_at=now() WHERE group_id=$1 AND id=$2`, [groupId, expenseId, input.title,
            input.note, input.amount.toString(), input.payer]);
          await client.query('DELETE FROM expense_participants WHERE group_id=$1 AND expense_id=$2', [groupId, expenseId]);
        }
        for (const [position, participant] of participants.entries()) {
          await client.query(`INSERT INTO expense_participants
            (group_id,expense_id,position,member_id,included,final_owed_amount)
            VALUES ($1,$2,$3,$4,$5,$6)`, [groupId, expenseId, position, participant.memberId,
            participant.included, participant.owed.toString()]);
        }
        if (action === 'create') await client.query(`INSERT INTO idempotency_records
          (account_uid,scope,key,request_hash,resource_id) VALUES ($1,$2,$3,$4,$5)`,
          [actor.uid, `expense:create:${groupId}`, key, requestHash, expenseId]);
      }
      const settlements = await refreshPending(client, groupId);
      const accountingRevision = await bumpRevision(client, groupId);
      const kind = action === 'create' ? 'expense.created' :
        action === 'update' ? 'expense.updated' : 'expense.deleted';
      await appendGroupEvent(client, groupId, accountingRevision, kind, request.id);
      const expense = action === 'delete' ? undefined :
        (await loadExpenses(client, groupId)).find((row) => row.id === expenseId);
      return { ...(expense ? { expense: expenseWire(groupId, expense) } : {}), accountingRevision,
        settlements: settlements.map(settlementWire) };
    });
  }
  app.post('/v1/groups/:groupId/expenses', async (request, reply) =>
    reply.code(201).send(await mutateExpense(request, 'create')));
  app.patch('/v1/groups/:groupId/expenses/:expenseId', async (request) => mutateExpense(request, 'update'));
  app.delete('/v1/groups/:groupId/expenses/:expenseId', async (request) => mutateExpense(request, 'delete'));
  app.get('/v1/groups/:groupId/balances', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      return calculateBalances(await loadMembers(client, groupId), await loadExpenses(client, groupId)).map((row) => ({
        memberId: row.memberId, totalPaid: row.totalPaid.toString(), totalOwed: row.totalOwed.toString(),
        netBalance: row.net.toString(),
      }));
    });
  });
  app.get('/v1/groups/:groupId/settlements', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      return (await loadSettlements(client, groupId)).map(settlementWire);
    });
  });
  app.post('/v1/groups/:groupId/settlements/:settlementId/mark-paid', async (request) => {
    const actor = await actorFor(request, db);
    const { groupId, settlementId } = request.params as { groupId: string; settlementId: string };
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      const current = (await loadSettlements(client, groupId)).find((row) => row.id === settlementId);
      if (!current) return fail(404, 'settlement_not_found');
      if (current.status === 'paid') return settlementWire(current);
      const original = await client.query<{ created_at_text: string }>(
        "SELECT created_at::text AS created_at_text FROM settlements WHERE group_id=$1 AND id=$2 AND status='pending'",
        [groupId, settlementId]);
      // Migration 002's BEFORE UPDATE trigger returns OLD for a pending row;
      // a direct UPDATE is discarded. Replace only PENDING within this locked
      // transaction. Historical PAID rows remain protected by that trigger.
      await client.query("DELETE FROM settlements WHERE group_id=$1 AND id=$2 AND status='pending'",
        [groupId, settlementId]);
      const result = await client.query<{ paid_at: Date }>(
        `INSERT INTO settlements (group_id,id,from_member_id,to_member_id,amount,status,
          created_at,paid_at,from_member_name,to_member_name)
         VALUES ($1,$2,$3,$4,$5,'paid',$6,now(),$7,$8) RETURNING paid_at`,
        [groupId, settlementId, current.from, current.to, current.amount.toString(),
          original.rows[0]!.created_at_text, current.fromName, current.toName]);
      const revision = await bumpRevision(client, groupId);
      await appendGroupEvent(client, groupId, revision, 'settlement.paid', request.id);
      return settlementWire({ ...current, status: 'paid', paidAt: result.rows[0]!.paid_at.toISOString() });
    });
  });
  app.get('/v1/groups/:groupId/invites', async (request) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    return transaction(db, async (client) => {
      await groupAccess(client, actor, groupId, true);
      const active = await client.query<{ token: string; expires_at: Date; group_name_snapshot: string;
        group_icon_snapshot: string; member_count_snapshot: number; total_spent_snapshot: string }>(
        `SELECT token,expires_at,group_name_snapshot,group_icon_snapshot,
           member_count_snapshot,total_spent_snapshot FROM invites
         WHERE group_id=$1 AND revoked_at IS NULL AND expires_at>now()
         ORDER BY created_at DESC,token LIMIT 1`, [groupId]);
      const row = active.rows[0];
      if (!row) return fail(404, 'invite_not_found');
      return { token: row.token, link: `splitvibe://join?token=${row.token}`,
        groupName: row.group_name_snapshot, groupIcon: row.group_icon_snapshot,
        memberCount: row.member_count_snapshot, totalSpent: row.total_spent_snapshot,
        expiresAt: row.expires_at.toISOString() };
    });
  });
  app.post('/v1/groups/:groupId/invites', async (request, reply) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    const result = await transaction(db, async (client) => {
      const group = await groupAccess(client, actor, groupId, true);
      await client.query('UPDATE invites SET revoked_at=now() WHERE group_id=$1 AND revoked_at IS NULL', [groupId]);
      const count = await client.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM active_members WHERE group_id=$1', [groupId]);
      const expenses = await loadExpenses(client, groupId);
      const totalSpent = expenses.reduce((sum, expense) => sum + expense.amount, 0n);
      if (totalSpent > maxVnd) return fail(409, 'amount_out_of_range');
      for (let attempt = 0; attempt < 5; attempt++) {
        const token = Array.from({ length: 8 }, () => tokenAlphabet[randomInt(tokenAlphabet.length)]).join('');
        const inserted = await client.query<{ expires_at: Date }>(
          `INSERT INTO invites (token,group_id,expires_at,group_name_snapshot,group_icon_snapshot,
            member_count_snapshot,total_spent_snapshot)
           VALUES ($1,$2,now()+interval '24 hours',$3,$4,$5,$6)
           ON CONFLICT (token) DO NOTHING RETURNING expires_at`,
          [token, groupId, group.name, group.icon, count.rows[0]!.count, totalSpent.toString()]);
        if (inserted.rows[0]) {
          await appendGroupEvent(client, groupId, group.accounting_revision, 'invite.created', request.id);
          return { token, link: `splitvibe://join?token=${token}`,
            groupName: group.name, groupIcon: group.icon, memberCount: count.rows[0]!.count,
            totalSpent: totalSpent.toString(), expiresAt: inserted.rows[0].expires_at.toISOString() };
        }
      }
      return fail(503, 'invite_token_unavailable');
    });
    return reply.code(201).send(result);
  });
  app.delete('/v1/groups/:groupId/invites', async (request, reply) => {
    const actor = await actorFor(request, db);
    const groupId = nonempty((request.params as RecordValue).groupId);
    await transaction(db, async (client) => {
      const group = await groupAccess(client, actor, groupId, true);
      await client.query('UPDATE invites SET revoked_at=now() WHERE group_id=$1 AND revoked_at IS NULL', [groupId]);
      await appendGroupEvent(client, groupId, group.accounting_revision, 'invite.revoked', request.id);
    });
    return reply.code(204).send();
  });
  async function invite(client: PoolClient, token: string, lock = false) {
    if (!/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/.test(token)) return fail(410, 'invite_unavailable');
    const result = await client.query<{ group_id: string; group_name_snapshot: string; group_icon_snapshot: string;
      member_count_snapshot: number; total_spent_snapshot: string; expires_at: Date }>(
      `SELECT group_id,group_name_snapshot,group_icon_snapshot,member_count_snapshot,total_spent_snapshot,expires_at
       FROM invites WHERE token=$1 AND revoked_at IS NULL AND expires_at>now() ${lock ? 'FOR UPDATE' : ''}`, [token]);
    return result.rows[0] ?? fail(410, 'invite_unavailable');
  }
  app.get('/v1/invites/:token', async (request) => {
    if (!await checkRateLimit(db, 'invite-preview', request.ip, 60)) return fail(429, 'rate_limited');
    const token = nonempty((request.params as RecordValue).token);
    return transaction(db, async (client) => {
      const row = await invite(client, token);
      return { groupName: row.group_name_snapshot, groupIcon: row.group_icon_snapshot,
        memberCount: row.member_count_snapshot, totalSpent: row.total_spent_snapshot,
        expiresAt: row.expires_at.toISOString() };
    });
  });
  app.post('/v1/invites/:token/join', async (request) => {
    const actor = await actorFor(request, db);
    if (!await checkRateLimit(db, 'invite-join', `${actor.uid}:${request.ip}`, 30)) return fail(429, 'rate_limited');
    const token = nonempty((request.params as RecordValue).token);
    return transaction(db, async (client) => {
      await sessionAlive(client, actor);
      // Serialize membership creation with a Guest→Existing transfer. Both
      // paths lock the live session, then the actor account, then the group.
      await client.query('SELECT 1 FROM accounts WHERE uid=$1 FOR UPDATE', [actor.uid]);
      const row = await invite(client, token);
      const groupId = row.group_id;
      // All invite mutations lock group before invite to avoid lock-order cycles.
      await client.query('SELECT 1 FROM groups WHERE id=$1 FOR UPDATE', [groupId]);
      await invite(client, token, true);
      const priorMembership = await client.query<{ member_id: string | null }>(
        'SELECT member_id FROM group_memberships WHERE account_uid=$1 AND group_id=$2', [actor.uid, groupId]);
      const linked = await client.query<{ member_id: string }>(
        'SELECT member_id FROM active_members WHERE group_id=$1 AND account_uid=$2', [groupId, actor.uid]);
      if (linked.rows.length > 1) return fail(409, 'duplicate_linked_members');
      const memberId = linked.rows[0]?.member_id ?? null;
      await client.query(`INSERT INTO group_memberships (account_uid,group_id,source,invite_token,member_id)
        VALUES ($1,$2,'invite',$3,$4) ON CONFLICT (account_uid,group_id) DO UPDATE
        SET member_id=COALESCE(group_memberships.member_id,EXCLUDED.member_id)`,
      [actor.uid, groupId, token, memberId]);
      const membership = await client.query<{ member_id: string | null }>(
        'SELECT member_id FROM group_memberships WHERE account_uid=$1 AND group_id=$2', [actor.uid, groupId]);
      if (membership.rows[0]?.member_id) {
        if (!priorMembership.rows[0] || priorMembership.rows[0].member_id !== membership.rows[0].member_id) {
          const group = await client.query<{ accounting_revision: string }>(
            'SELECT accounting_revision FROM groups WHERE id=$1', [groupId]);
          await appendGroupEvent(client, groupId, group.rows[0]!.accounting_revision, 'group.joined', request.id);
        }
        return { groupId, identityStatus: 'resolved', eligibleMembers: [] };
      }
      const eligible = (await loadMembers(client, groupId)).filter((member) => member.userId === null);
      if (eligible.length === 0) {
        const account = await client.query<{ profile_name: string | null }>(
          'SELECT profile_name FROM accounts WHERE uid=$1', [actor.uid]);
        if (account.rows[0]?.profile_name) {
          const memberName = name(account.rows[0].profile_name);
          const newMemberId = `member-account-${encodeURIComponent(actor.uid)}`;
          await uniqueMemberName(client, groupId, memberName);
          await client.query('INSERT INTO member_identities (group_id,member_id,last_known_name) VALUES ($1,$2,$3)',
            [groupId, newMemberId, memberName]);
          await client.query(`INSERT INTO active_members (group_id,member_id,name,normalized_name,account_uid)
            VALUES ($1,$2,$3,$4,$5)`, [groupId, newMemberId, memberName, normalized(memberName), actor.uid]);
          await client.query('UPDATE group_memberships SET member_id=$3 WHERE account_uid=$1 AND group_id=$2',
            [actor.uid, groupId, newMemberId]);
          const revision = await bumpRevision(client, groupId);
          await appendGroupEvent(client, groupId, revision, 'group.joined', request.id);
          return { groupId, identityStatus: 'resolved', eligibleMembers: [] };
        }
      }
      if (!priorMembership.rows[0]) {
        const group = await client.query<{ accounting_revision: string }>(
          'SELECT accounting_revision FROM groups WHERE id=$1', [groupId]);
        await appendGroupEvent(client, groupId, group.rows[0]!.accounting_revision, 'group.joined', request.id);
      }
      return { groupId, identityStatus: 'selection_required',
        eligibleMembers: eligible.map((member) => memberWire(groupId, member)) };
    });
  });
  app.get('/v1/home', async (request) => {
    const actor = await actorFor(request, db);
    return transaction(db, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const groups = await client.query<GroupRow & { slot_no: number | null;
        total_expense_vnd: string; pending_total_vnd: string; my_pending_total_vnd: string; member_count: number;
        last_expense_title: string | null }>(
        `SELECT g.*,s.slot_no,
          COALESCE((SELECT sum(e.amount) FROM expenses e WHERE e.group_id=g.id),0)::text AS total_expense_vnd,
          COALESCE((SELECT sum(st.amount) FROM settlements st
            WHERE st.group_id=g.id AND st.status='pending'),0)::text AS pending_total_vnd,
          COALESCE((SELECT sum(st.amount) FROM settlements st
            WHERE st.group_id=g.id AND st.status='pending' AND st.from_member_id=m.member_id),0)::text AS my_pending_total_vnd,
          (SELECT e.title FROM expenses e WHERE e.group_id=g.id
            ORDER BY e.created_at DESC,e.id DESC LIMIT 1) AS last_expense_title,
          (SELECT count(*)::int FROM active_members am WHERE am.group_id=g.id) AS member_count
         FROM groups g JOIN group_memberships m ON m.group_id=g.id
         LEFT JOIN guest_group_slots s ON s.group_id=g.id WHERE m.account_uid=$1 ORDER BY g.created_at DESC,g.id`,
        [actor.uid]);
      const totals = await client.query<{ spent: string; expense_count: number; pending: string; count: number;
        my_pending: string; my_pending_count: number }>(
        `SELECT COALESCE((SELECT sum(e.amount) FROM expenses e JOIN group_memberships m ON m.group_id=e.group_id
           WHERE m.account_uid=$1),0)::text AS spent,
          (SELECT count(*)::int FROM expenses e JOIN group_memberships m ON m.group_id=e.group_id
           WHERE m.account_uid=$1) AS expense_count,
          COALESCE((SELECT sum(s.amount) FROM settlements s JOIN group_memberships m ON m.group_id=s.group_id
           WHERE m.account_uid=$1 AND s.status='pending'),0)::text AS pending,
          (SELECT count(*)::int FROM settlements s JOIN group_memberships m ON m.group_id=s.group_id
           WHERE m.account_uid=$1 AND s.status='pending') AS count,
          COALESCE((SELECT sum(s.amount) FROM settlements s JOIN group_memberships m ON m.group_id=s.group_id
           WHERE m.account_uid=$1 AND s.status='pending' AND s.from_member_id=m.member_id),0)::text AS my_pending,
          (SELECT count(*)::int FROM settlements s JOIN group_memberships m ON m.group_id=s.group_id
           WHERE m.account_uid=$1 AND s.status='pending' AND s.from_member_id=m.member_id) AS my_pending_count`, [actor.uid]);
      const activity = await client.query<{ kind: 'expense' | 'paid'; group_name: string;
        actor_name: string; title: string | null; amount_vnd: string; occurred_at: Date }>(
        `SELECT kind,group_name,actor_name,title,amount_vnd,occurred_at FROM (
          SELECT 'expense'::text AS kind,g.name AS group_name,am.name AS actor_name,
            e.title,e.amount::text AS amount_vnd,e.created_at AS occurred_at,e.id AS item_id
          FROM expenses e JOIN groups g ON g.id=e.group_id
          JOIN group_memberships gm ON gm.group_id=e.group_id AND gm.account_uid=$1
          JOIN active_members am ON am.group_id=e.group_id AND am.member_id=e.paid_by_member_id
          UNION ALL
          SELECT 'paid'::text AS kind,g.name AS group_name,am.name AS actor_name,
            NULL::text AS title,s.amount::text AS amount_vnd,s.paid_at AS occurred_at,s.id AS item_id
          FROM settlements s JOIN groups g ON g.id=s.group_id
          JOIN group_memberships gm ON gm.group_id=s.group_id AND gm.account_uid=$1
          JOIN active_members am ON am.group_id=s.group_id AND am.member_id=s.from_member_id
          WHERE s.status='paid'
        ) recent ORDER BY occurred_at DESC,item_id DESC LIMIT 5`, [actor.uid]);
      const biggest = await client.query<{ title: string; group_name: string; amount_vnd: string }>(
        `SELECT e.title,g.name AS group_name,e.amount::text AS amount_vnd
         FROM expenses e JOIN groups g ON g.id=e.group_id
         JOIN group_memberships gm ON gm.group_id=e.group_id AND gm.account_uid=$1
         ORDER BY e.amount DESC,e.created_at DESC,e.id DESC LIMIT 1`, [actor.uid]);
      const topSpender = await client.query<{ member_name: string; group_name: string; amount_vnd: string }>(
        `SELECT am.name AS member_name,g.name AS group_name,sum(e.amount)::text AS amount_vnd
         FROM expenses e JOIN groups g ON g.id=e.group_id
         JOIN group_memberships gm ON gm.group_id=e.group_id AND gm.account_uid=$1
         JOIN active_members am ON am.group_id=e.group_id AND am.member_id=e.paid_by_member_id
         GROUP BY am.group_id,am.member_id,am.name,g.name,g.created_at
         ORDER BY sum(e.amount) DESC,g.created_at DESC,am.member_id LIMIT 1`, [actor.uid]);
      return { totalExpenseVnd: totals.rows[0]!.spent, expenseCount: totals.rows[0]!.expense_count,
        pendingTotalVnd: totals.rows[0]!.pending,
        pendingCount: totals.rows[0]!.count,
        myPendingTotalVnd: totals.rows[0]!.my_pending,
        myPendingCount: totals.rows[0]!.my_pending_count,
        recentActivities: activity.rows.map((row) => ({
          kind: row.kind, groupName: row.group_name, actorName: row.actor_name,
          title: row.title, amountVnd: row.amount_vnd, occurredAt: row.occurred_at.toISOString(),
        })),
        biggestExpense: biggest.rows[0] ? { title: biggest.rows[0].title,
          groupName: biggest.rows[0].group_name, amountVnd: biggest.rows[0].amount_vnd } : null,
        topSpender: topSpender.rows[0] ? { memberName: topSpender.rows[0].member_name,
          groupName: topSpender.rows[0].group_name, amountVnd: topSpender.rows[0].amount_vnd } : null,
        groups: groups.rows.map((row) => ({
          ...groupWire(row, row.slot_no), totalExpenseVnd: row.total_expense_vnd,
          pendingTotalVnd: row.pending_total_vnd, memberCount: row.member_count,
          myPendingTotalVnd: row.my_pending_total_vnd,
          lastExpenseTitle: row.last_expense_title,
        })) };
    });
  });
}
