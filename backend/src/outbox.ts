import type { PoolClient } from 'pg';

export type GroupEventKind =
  'group.created' | 'group.updated' | 'group.deleted' | 'group.member_left' |
  'member.created' | 'member.updated' | 'member.deleted' | 'member.claimed' |
  'expense.created' | 'expense.updated' | 'expense.deleted' |
  'settlement.paid' | 'invite.created' | 'invite.revoked' | 'group.joined' |
  'account.transferred';

/**
 * Call only inside the business transaction. The transaction-scoped lock makes
 * identity IDs commit-ordered across groups and servers, so an SSE cursor
 * cannot skip a lower ID whose transaction commits after a higher ID.
 */
export async function appendGroupEvent(client: PoolClient, groupId: string, revision: string,
  kind: GroupEventKind, requestId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(827734034)');
  await client.query(
    'INSERT INTO outbox_events (group_id,revision,kind,metadata) VALUES ($1,$2,$3,$4::jsonb)',
    [groupId, revision, kind, JSON.stringify({ requestId })],
  );
}
