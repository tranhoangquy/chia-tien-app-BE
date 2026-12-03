import type { Database } from './database.js';

export type Actor = { uid: string; kind: 'guest' | 'registered'; sessionId: string };

export async function mayReadGroup(db: Database, actor: Actor, groupId: string): Promise<boolean> {
  const result = await db.query(
    'SELECT 1 FROM group_memberships WHERE account_uid=$1 AND group_id=$2',
    [actor.uid, groupId],
  );
  return result.rowCount === 1;
}

export async function mayDeleteGroup(db: Database, actor: Actor, groupId: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM groups g JOIN group_memberships m ON m.group_id=g.id
     WHERE g.id=$1 AND g.creator_uid=$2 AND m.account_uid=$2 AND m.source='creator'`,
    [groupId, actor.uid],
  );
  return result.rowCount === 1;
}

export async function currentMemberId(db: Database, actor: Actor, groupId: string): Promise<string | null> {
  const result = await db.query<{ member_id: string }>(
    `SELECT m.member_id FROM group_memberships m JOIN active_members a
       ON a.group_id=m.group_id AND a.member_id=m.member_id
     WHERE m.group_id=$1 AND m.account_uid=$2 AND a.account_uid=$2`,
    [groupId, actor.uid],
  );
  return result.rows[0]?.member_id ?? null;
}

export async function guestOwnedGroupCount(db: Database, actor: Actor): Promise<number> {
  const result = await db.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM guest_group_slots WHERE account_uid=$1',
    [actor.uid],
  );
  return Number(result.rows[0]?.count ?? '0');
}

export async function validInviteGroupId(db: Database, token: string): Promise<string | null> {
  if (!/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/.test(token)) return null;
  const result = await db.query<{ group_id: string }>(
    'SELECT group_id FROM invites WHERE token=$1 AND revoked_at IS NULL AND expires_at>now()',
    [token],
  );
  return result.rows[0]?.group_id ?? null;
}
