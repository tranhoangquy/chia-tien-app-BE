import { createHash } from 'node:crypto';
import { calculateBalances, recompute, validatePersistedExpense, type Expense, type Member, type Payment } from './accounting.js';
import { transaction, type Database } from './database.js';

const maxBigint = 9223372036854775807n;
type AccountRecord = { uid: string; kind: 'guest' | 'registered'; email: string | null; myName: string };
type IdentityRecord = { id: string; name: string; accountUid: string | null; active: boolean };
type MembershipRecord = { uid: string; source: 'creator' | 'invite' | 'legacy'; memberId: string | null };
type ExpenseRecord = { id: string; title: string; amount: string; payer: string;
  participants: Array<{ memberId: string; included: boolean; owed: string }> };
type SettlementRecord = { id: string; from: string; to: string; amount: string;
  status: 'paid' | 'pending'; createdAt: string; paidAt: string | null;
  fromName: string | null; toName: string | null };
type InviteRecord = { token: string; createdAt: string; expiresAt: string; revokedAt: string | null };
type GroupRecord = { id: string; name: string; icon: string; creatorUid: string;
  accountingRevision: string; slotNo: number | null; identities: IdentityRecord[];
  memberships: MembershipRecord[]; expenses: ExpenseRecord[];
  settlements: SettlementRecord[]; invites: InviteRecord[] };
export type LegacyFixtureManifest = { schemaVersion: 1; source: 'synthetic-firebase';
  manifestId: string; checksumSha256: string;
  records: { accounts: AccountRecord[]; groups: GroupRecord[] } };
export type ImportPlan = { accounts: number; groups: number; quarantine: Array<{ path: string; reason: string }>;
  checksumSha256: string };

export function manifestChecksum(records: LegacyFixtureManifest['records']): string {
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}
function money(value: string, positive = false): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('invalid_money');
  const parsed = BigInt(value);
  if (parsed > maxBigint || (positive && parsed === 0n)) throw new Error('invalid_money');
  return parsed;
}
function time(value: string | null): void {
  if (value !== null && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) {
    throw new Error('invalid_timestamp');
  }
}
function groupAccounting(group: GroupRecord): { members: Member[]; expenses: Expense[]; paid: Payment[] } {
  const members = group.identities.filter((item) => item.active).map((item) => ({
    id: item.id, name: item.name, userId: item.accountUid,
  }));
  const expenses = group.expenses.map((item) => ({ id: item.id, amount: money(item.amount, true), payer: item.payer,
    participants: item.participants.map((part) => ({ memberId: part.memberId,
      included: part.included, owed: money(part.owed) })) }));
  for (const expense of expenses) validatePersistedExpense(expense);
  const paid = group.settlements.filter((item) => item.status === 'paid').map((item) => ({
    id: item.id, from: item.from, to: item.to, amount: money(item.amount, true),
    createdAt: item.createdAt, paidAt: item.paidAt!, fromName: item.fromName, toName: item.toName,
  }));
  return { members, expenses, paid };
}
function validateGroup(group: GroupRecord, accountIds: Set<string>): void {
  if (!group.id || !group.name?.trim() || !accountIds.has(group.creatorUid)) throw new Error('invalid_group');
  money(group.accountingRevision);
  const ids = new Set(group.identities.map((item) => item.id));
  const active = new Set(group.identities.filter((item) => item.active).map((item) => item.id));
  if (ids.size !== group.identities.length || !active.size) throw new Error('duplicate_or_missing_member');
  if (group.identities.some((item) => !item.id || !item.name?.trim() ||
    (item.accountUid !== null && !accountIds.has(item.accountUid)))) throw new Error('invalid_member');
  const names = group.identities.filter((item) => item.active).map((item) => item.name.trim().toLowerCase());
  if (new Set(names).size !== names.length) throw new Error('duplicate_active_name');
  const linked = group.identities.filter((item) => item.active && item.accountUid !== null)
    .map((item) => item.accountUid);
  if (new Set(linked).size !== linked.length) throw new Error('duplicate_linked_member');
  if (new Set(group.memberships.map((item) => item.uid)).size !== group.memberships.length) {
    throw new Error('duplicate_membership');
  }
  if (group.memberships.some((item) => !accountIds.has(item.uid) ||
    (item.memberId !== null && (!active.has(item.memberId) ||
      group.identities.find((identity) => identity.id === item.memberId)?.accountUid !== item.uid)))) {
    throw new Error('invalid_membership_link');
  }
  if (group.memberships.filter((item) => item.source === 'creator').length !== 1 ||
    !group.memberships.some((item) => item.uid === group.creatorUid && item.source === 'creator')) {
    throw new Error('invalid_creator_membership');
  }
  const owner = accountIds.has(group.creatorUid);
  if (!owner || (group.slotNo !== null && (!Number.isInteger(group.slotNo) || group.slotNo < 0 || group.slotNo > 2))) {
    throw new Error('invalid_slot');
  }
  const { members, expenses, paid } = groupAccounting(group);
  for (const expense of expenses) {
    if (!active.has(expense.payer) || expense.participants.some((item) => !active.has(item.memberId))) {
      throw new Error('orphan_expense_member');
    }
  }
  if (new Set(group.expenses.map((item) => item.id)).size !== group.expenses.length ||
    new Set(group.settlements.map((item) => item.id)).size !== group.settlements.length) {
    throw new Error('duplicate_business_id');
  }
  for (const item of group.settlements) {
    money(item.amount, true); time(item.createdAt); time(item.paidAt);
    if (!ids.has(item.from) || !ids.has(item.to) || item.from === item.to ||
      (item.status === 'paid') !== (item.paidAt !== null)) throw new Error('invalid_settlement');
  }
  const expected = recompute(members, expenses, paid).pending.map((item) =>
    `${item.from}\0${item.to}\0${item.amount}`).sort();
  const actual = group.settlements.filter((item) => item.status === 'pending').map((item) =>
    `${item.from}\0${item.to}\0${money(item.amount, true)}`).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('pending_parity_mismatch');
  for (const invite of group.invites) {
    time(invite.createdAt); time(invite.expiresAt); time(invite.revokedAt);
    if (!/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/.test(invite.token) ||
      Date.parse(invite.expiresAt) - Date.parse(invite.createdAt) !== 24 * 60 * 60 * 1000) {
      throw new Error('invalid_invite');
    }
  }
  // Materialize exact balances during preflight, including >MAX_SAFE_INTEGER.
  calculateBalances(members, expenses);
}

export function planLegacyFixture(value: LegacyFixtureManifest): ImportPlan {
  if (value.schemaVersion !== 1 || value.source !== 'synthetic-firebase' ||
    !value.manifestId || !Array.isArray(value.records?.accounts) || !Array.isArray(value.records?.groups) ||
    !/^[a-f0-9]{64}$/.test(value.checksumSha256) ||
    manifestChecksum(value.records) !== value.checksumSha256) throw new Error('manifest_checksum_or_schema_invalid');
  const quarantine: ImportPlan['quarantine'] = [];
  const accountIds = new Set<string>();
  for (const account of value.records.accounts) {
    if (!account.uid || accountIds.has(account.uid) ||
      (account.kind !== 'guest' && account.kind !== 'registered') ||
      (account.kind === 'guest' ? account.email !== null : !account.email?.includes('@'))) {
      quarantine.push({ path: `accounts/${account.uid}`, reason: 'ambiguous_account' });
    }
    accountIds.add(account.uid);
  }
  const groups = new Set<string>();
  for (const group of value.records.groups) {
    try {
      if (groups.has(group.id)) throw new Error('duplicate_group');
      groups.add(group.id);
      validateGroup(group, accountIds);
      const owner = value.records.accounts.find((item) => item.uid === group.creatorUid)!;
      if ((owner.kind === 'guest') !== (group.slotNo !== null)) throw new Error('guest_slot_mismatch');
    } catch (error) {
      quarantine.push({ path: `groups/${group.id}`, reason: error instanceof Error ? error.message : 'invalid_group' });
    }
  }
  return { accounts: value.records.accounts.length, groups: value.records.groups.length,
    quarantine, checksumSha256: value.checksumSha256 };
}

/** Test-only importer. Quarantine is fail-closed: no partial fixture applies. */
export async function importLegacyFixture(db: Database, manifest: LegacyFixtureManifest,
  dryRun: boolean): Promise<ImportPlan & { imported: boolean; alreadyApplied: boolean }> {
  const plan = planLegacyFixture(manifest);
  if (dryRun || plan.quarantine.length) return { ...plan, imported: false, alreadyApplied: false };
  const result = await transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(827734036)');
    const prior = await client.query<{ source_checksum: string }>(
      `SELECT source_checksum FROM migration_map WHERE source_system=$1 AND source_path=$2`,
      [manifest.source, manifest.manifestId]);
    if (prior.rows[0]) {
      if (prior.rows[0].source_checksum !== manifest.checksumSha256) throw new Error('manifest_mapping_conflict');
      return { alreadyApplied: true, collision: null as string | null };
    }
    const existingAccount = await client.query<{ uid: string }>(
      'SELECT uid FROM accounts WHERE uid=ANY($1::text[]) LIMIT 1',
      [manifest.records.accounts.map((item) => item.uid)]);
    const existingGroup = await client.query<{ id: string }>(
      'SELECT id FROM groups WHERE id=ANY($1::text[]) LIMIT 1',
      [manifest.records.groups.map((item) => item.id)]);
    if (existingAccount.rows[0] || existingGroup.rows[0]) {
      return { alreadyApplied: false, collision: existingAccount.rows[0]
        ? `accounts/${existingAccount.rows[0].uid}` : `groups/${existingGroup.rows[0]!.id}` };
    }
    for (const account of manifest.records.accounts) {
      await client.query(`INSERT INTO accounts(uid,kind,email,email_key,profile_name,migration_state)
        VALUES ($1,$2,$3,$4,$5,$6)`, [account.uid, account.kind, account.email,
        account.email?.toLowerCase() ?? null, account.myName,
        account.kind === 'registered' ? 'migration_pending' : 'active']);
    }
    for (const group of manifest.records.groups) {
      await client.query(`INSERT INTO groups(id,name,icon,creator_uid,accounting_revision)
        VALUES ($1,$2,$3,$4,$5)`, [group.id, group.name, group.icon, group.creatorUid, group.accountingRevision]);
      for (const identity of group.identities) {
        await client.query(`INSERT INTO member_identities(group_id,member_id,last_known_name)
          VALUES ($1,$2,$3)`, [group.id, identity.id, identity.name]);
        if (identity.active) await client.query(`INSERT INTO active_members
          (group_id,member_id,name,normalized_name,account_uid) VALUES ($1,$2,$3,$4,$5)`,
        [group.id, identity.id, identity.name, identity.name.trim().toLowerCase(), identity.accountUid]);
      }
      for (const membership of group.memberships) await client.query(`INSERT INTO group_memberships
        (account_uid,group_id,source,member_id) VALUES ($1,$2,$3,$4)`,
      [membership.uid, group.id, membership.source, membership.memberId]);
      if (group.slotNo !== null) await client.query(`INSERT INTO guest_group_slots(account_uid,slot_no,group_id)
        VALUES ($1,$2,$3)`, [group.creatorUid, group.slotNo, group.id]);
      for (const expense of group.expenses) {
        await client.query(`INSERT INTO expenses(group_id,id,title,amount,paid_by_member_id)
          VALUES ($1,$2,$3,$4,$5)`, [group.id, expense.id, expense.title, expense.amount, expense.payer]);
        for (const [position, participant] of expense.participants.entries()) await client.query(
          `INSERT INTO expense_participants(group_id,expense_id,position,member_id,included,final_owed_amount)
           VALUES ($1,$2,$3,$4,$5,$6)`, [group.id, expense.id, position,
            participant.memberId, participant.included, participant.owed]);
      }
      for (const item of group.settlements) await client.query(`INSERT INTO settlements
        (group_id,id,from_member_id,to_member_id,amount,status,created_at,paid_at,from_member_name,to_member_name)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [group.id, item.id, item.from, item.to,
        item.amount, item.status, item.createdAt, item.paidAt, item.fromName, item.toName]);
      for (const invite of group.invites) await client.query(`INSERT INTO invites(token,group_id,
        created_at,expires_at,revoked_at,group_name_snapshot,group_icon_snapshot,
        member_count_snapshot,total_spent_snapshot)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [invite.token, group.id, invite.createdAt,
        invite.expiresAt, invite.revokedAt, group.name, group.icon,
        group.identities.filter((item) => item.active).length,
        group.expenses.reduce((total, item) => total + BigInt(item.amount), 0n).toString()]);
    }
    await client.query(`INSERT INTO migration_map
      (source_system,source_path,target_table,target_key,source_checksum,status)
      VALUES ($1,$2,'fixture_bundle',$3,$4,'applied')`, [manifest.source, manifest.manifestId,
      manifest.manifestId, manifest.checksumSha256]);
    return { alreadyApplied: false, collision: null as string | null };
  });
  if (result.collision) return { ...plan, imported: false, alreadyApplied: false,
    quarantine: [...plan.quarantine, { path: result.collision, reason: 'target_identity_collision' }] };
  return { ...plan, imported: !result.alreadyApplied, alreadyApplied: result.alreadyApplied };
}

export async function reconcileLegacyFixture(db: Database, manifest: LegacyFixtureManifest): Promise<string[]> {
  const issues: string[] = [];
  for (const account of manifest.records.accounts) {
    const actual = await db.query<{ kind: string; email: string | null; profile_name: string | null }>(
      'SELECT kind,email,profile_name FROM accounts WHERE uid=$1', [account.uid]);
    if (actual.rows[0]?.kind !== account.kind || actual.rows[0]?.email !== account.email ||
      actual.rows[0]?.profile_name !== account.myName) {
      issues.push(`accounts/${account.uid}:profile`);
    }
  }
  for (const group of manifest.records.groups) {
    const data = await db.query<{ id: string; name: string; icon: string;
      creator_uid: string; accounting_revision: string }>(
      'SELECT id,name,icon,creator_uid,accounting_revision::text FROM groups WHERE id=$1', [group.id]);
    if (data.rows[0]?.name !== group.name || data.rows[0]?.icon !== group.icon ||
      data.rows[0]?.creator_uid !== group.creatorUid ||
      data.rows[0]?.accounting_revision !== group.accountingRevision) issues.push(`${group.id}:group`);
    for (const [table, expected] of [
      ['member_identities', group.identities.length], ['active_members', group.identities.filter((x) => x.active).length],
      ['group_memberships', group.memberships.length], ['expenses', group.expenses.length],
      ['settlements', group.settlements.length], ['invites', group.invites.length],
    ] as const) {
      const count = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table} WHERE group_id=$1`,
        [group.id]);
      if (count.rows[0]?.count !== expected) issues.push(`${group.id}:${table}`);
    }
    const identities = await db.query<{ member_id: string; last_known_name: string }>(
      'SELECT member_id,last_known_name FROM member_identities WHERE group_id=$1', [group.id]);
    const expectedIdentities = group.identities.map((item) => ({
      member_id: item.id, last_known_name: item.name,
    })).sort((a, b) => a.member_id.localeCompare(b.member_id));
    if (JSON.stringify(identities.rows.sort((a, b) => a.member_id.localeCompare(b.member_id))) !==
      JSON.stringify(expectedIdentities)) issues.push(`${group.id}:identities`);
    const slots = await db.query<{ slot_no: number }>(
      'SELECT slot_no FROM guest_group_slots WHERE group_id=$1', [group.id]);
    if (slots.rows.length !== (group.slotNo === null ? 0 : 1) ||
      (group.slotNo !== null && slots.rows[0]?.slot_no !== group.slotNo)) {
      issues.push(`${group.id}:quota`);
    }
    const expenses = await db.query<{ id: string; title: string; amount: string; paid_by_member_id: string }>(
      'SELECT id,title,amount::text,paid_by_member_id FROM expenses WHERE group_id=$1 ORDER BY id', [group.id]);
    if (JSON.stringify(expenses.rows) !== JSON.stringify(group.expenses.map((item) => ({
      id: item.id, title: item.title, amount: item.amount, paid_by_member_id: item.payer,
    })).sort((a, b) => a.id.localeCompare(b.id)))) issues.push(`${group.id}:expense_values`);
    const actualMembers = await db.query<{ member_id: string; name: string; account_uid: string | null }>(
      'SELECT member_id,name,account_uid FROM active_members WHERE group_id=$1 ORDER BY member_id', [group.id]);
    const expectedMembers = group.identities.filter((item) => item.active).map((item) => ({
      member_id: item.id, name: item.name, account_uid: item.accountUid,
    })).sort((a, b) => a.member_id.localeCompare(b.member_id));
    if (JSON.stringify(actualMembers.rows.sort((a, b) => a.member_id.localeCompare(b.member_id))) !==
      JSON.stringify(expectedMembers)) issues.push(`${group.id}:member_links`);
    const actualMemberships = await db.query<{ account_uid: string; source: string; member_id: string | null }>(
      'SELECT account_uid,source,member_id FROM group_memberships WHERE group_id=$1 ORDER BY account_uid', [group.id]);
    const expectedMemberships = group.memberships.map((item) => ({
      account_uid: item.uid, source: item.source, member_id: item.memberId,
    })).sort((a, b) => a.account_uid.localeCompare(b.account_uid));
    if (JSON.stringify(actualMemberships.rows.sort((a, b) => a.account_uid.localeCompare(b.account_uid))) !==
      JSON.stringify(expectedMemberships)) {
      issues.push(`${group.id}:memberships`);
    }
    const paid = await db.query<{ id: string; from_member_id: string; to_member_id: string;
      amount: string; paid_at: Date; from_member_name: string | null; to_member_name: string | null }>(
      `SELECT id,from_member_id,to_member_id,amount::text,paid_at,from_member_name,to_member_name
       FROM settlements WHERE group_id=$1 AND status='paid' ORDER BY id`, [group.id]);
    for (const item of group.settlements.filter((row) => row.status === 'paid')) {
      const actual = paid.rows.find((row) => row.id === item.id);
      if (!actual || actual.from_member_id !== item.from || actual.to_member_id !== item.to ||
        actual.amount !== item.amount || actual.paid_at.toISOString() !== item.paidAt ||
        actual.from_member_name !== item.fromName || actual.to_member_name !== item.toName) {
        issues.push(`${group.id}:paid:${item.id}`);
      }
    }
    const { members, expenses: sourceExpenses } = groupAccounting(group);
    const expectedBalances = calculateBalances(members, sourceExpenses).map((row) =>
      `${row.memberId}:${row.net}`).sort();
    const dbParticipants = await db.query<{ expense_id: string; member_id: string; included: boolean;
      final_owed_amount: string }>(
      `SELECT expense_id,member_id,included,final_owed_amount::text FROM expense_participants
       WHERE group_id=$1 ORDER BY expense_id,position`, [group.id]);
    const expectedParticipants = group.expenses.flatMap((expense) => expense.participants.map((part) => ({
      expense_id: expense.id, member_id: part.memberId, included: part.included,
      final_owed_amount: part.owed,
    })));
    if (JSON.stringify(dbParticipants.rows) !== JSON.stringify(expectedParticipants)) {
      issues.push(`${group.id}:participants`);
    }
    const actualExpenses: Expense[] = expenses.rows.map((row) => ({ id: row.id,
      amount: BigInt(row.amount), payer: row.paid_by_member_id,
      participants: dbParticipants.rows.filter((part) => part.expense_id === row.id).map((part) => ({
        memberId: part.member_id, included: part.included, owed: BigInt(part.final_owed_amount),
      })) }));
    const actualBalances = calculateBalances(members, actualExpenses).map((row) =>
      `${row.memberId}:${row.net}`).sort();
    if (JSON.stringify(actualBalances) !== JSON.stringify(expectedBalances)) issues.push(`${group.id}:balance`);
    const pending = await db.query<{ id: string; from_member_id: string; to_member_id: string; amount: string }>(
      `SELECT id,from_member_id,to_member_id,amount::text FROM settlements
       WHERE group_id=$1 AND status='pending' ORDER BY id`, [group.id]);
    const expectedPending = group.settlements.filter((item) => item.status === 'pending').map((item) => ({
      id: item.id, from_member_id: item.from, to_member_id: item.to, amount: item.amount,
    })).sort((a, b) => a.id.localeCompare(b.id));
    if (JSON.stringify(pending.rows) !== JSON.stringify(expectedPending)) issues.push(`${group.id}:pending`);
    const invites = await db.query<{ token: string; expires_at: Date; revoked_at: Date | null }>(
      'SELECT token,expires_at,revoked_at FROM invites WHERE group_id=$1 ORDER BY token', [group.id]);
    const expectedInvites = group.invites.map((item) => ({ token: item.token,
      expires_at: item.expiresAt, revoked_at: item.revokedAt })).sort((a, b) => a.token.localeCompare(b.token));
    if (JSON.stringify(invites.rows.map((item) => ({ token: item.token,
      expires_at: item.expires_at.toISOString(), revoked_at: item.revoked_at?.toISOString() ?? null }))) !==
      JSON.stringify(expectedInvites)) issues.push(`${group.id}:invites`);
  }
  return issues;
}
