import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { ApiFailure } from './http.js';
import { transaction, type Database } from './database.js';
import { hashToken } from './security.js';

type EventRow = { event_id: string; group_id: string; revision: string; kind: string };
const pollMillis = 1000;
const maxStreams = 256;
const replayBatch = 100;

function bearerHash(request: FastifyRequest): Buffer {
  const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(request.headers.authorization ?? '');
  if (!match?.[1]) throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.');
  return hashToken(match[1]);
}

async function sessionUid(db: Database, accessHash: Buffer): Promise<{ uid: string; id: string }> {
  const result = await db.query<{ uid: string; id: string }>(
    `SELECT s.id,a.uid FROM sessions s JOIN accounts a ON a.uid=s.account_uid
     WHERE s.access_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
       AND a.migration_state='active'`, [accessHash]);
  return result.rows[0] ?? (() => { throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.'); })();
}

export function registerEventRoutes(app: FastifyInstance, db: Database):
  () => { activeStreams: number; sentEvents: number; failedPolls: number } {
  const closeStreams = new Set<() => void>();
  let sentEvents = 0;
  let totalFailedPolls = 0;
  app.addHook('preClose', async () => { for (const close of [...closeStreams]) close(); });

  app.get('/v1/events', async (request, reply) => {
    if (closeStreams.size >= maxStreams) {
      throw new ApiFailure(503, 'event_capacity', 'Luồng sự kiện đang quá tải.');
    }
    const accessHash = bearerHash(request);
    const session = await sessionUid(db, accessHash);
    const header = request.headers['last-event-id'];
    if (header !== undefined && (typeof header !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(header))) {
      throw new ApiFailure(422, 'invalid_event_cursor', 'Mốc sự kiện không hợp lệ.');
    }
    const bounds = await db.query<{ high: string; floor: string }>(
      `SELECT COALESCE((SELECT max(event_id) FROM outbox_events),0)::text AS high,
        (SELECT min_replay_event_id FROM outbox_retention_state WHERE singleton=true)::text AS floor`);
    const high = BigInt(bounds.rows[0]!.high);
    const floor = BigInt(bounds.rows[0]!.floor);
    let cursor = header === undefined ? high : BigInt(header);
    if (cursor < floor) throw new ApiFailure(410, 'event_cursor_expired', 'Mốc sự kiện đã hết hạn; hãy tải lại dữ liệu nhóm.');
    if (cursor > high) throw new ApiFailure(422, 'invalid_event_cursor', 'Mốc sự kiện không hợp lệ.');

    const initial = await db.query<{ group_id: string }>(
      'SELECT group_id FROM group_memberships WHERE account_uid=$1', [session.uid]);
    const initialGroups = new Set(initial.rows.map((row) => row.group_id));
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    reply.raw.write('retry: 1500\n\n: connected\n\n');
    let closed = false;
    let busy = false;
    let failedPolls = 0;
    let lastHeartbeat = Date.now();
    let timer: NodeJS.Timeout;
    const close = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      closeStreams.delete(close);
      reply.raw.end();
    };
    closeStreams.add(close);
    reply.raw.on('close', close);

    const pump = async (): Promise<void> => {
      if (closed || busy) return;
      busy = true;
      try {
        await transaction(db, async (client: PoolClient) => {
          // Event scan and high-water mark must observe one snapshot. Under
          // READ COMMITTED an event can commit between these two SELECTs and
          // be skipped forever when cursor advances to the newer max ID.
          await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          // Hold SHARE locks until the frame is queued. Revocation/rotation
          // cannot commit between this check and that send.
          const live = await client.query(
            `SELECT 1 FROM sessions s JOIN accounts a ON a.uid=s.account_uid
             WHERE s.id=$1 AND s.account_uid=$2 AND s.access_hash=$3
               AND s.revoked_at IS NULL AND s.expires_at>now()
               AND a.migration_state='active' FOR SHARE OF s,a`,
            [session.id, session.uid, accessHash]);
          if (!live.rowCount) { close(); return; }
          const memberships = await client.query<{ group_id: string }>(
            'SELECT group_id FROM group_memberships WHERE account_uid=$1 FOR SHARE', [session.uid]);
          const groupIds = memberships.rows.map((row) => row.group_id);
          if ([...initialGroups].some((groupId) => !groupIds.includes(groupId))) { close(); return; }
          for (const groupId of groupIds) initialGroups.add(groupId);
          const result = await client.query<EventRow>(
            `SELECT event_id::text,group_id,revision::text,kind FROM outbox_events
             WHERE event_id>$1 AND group_id=ANY($2::text[]) ORDER BY event_id LIMIT $3`,
            [cursor.toString(), groupIds, replayBatch]);
          for (const event of result.rows) {
            if (closed) break;
            const frame = `id: ${event.event_id}\nevent: group-changed\ndata: ${JSON.stringify({
              eventId: event.event_id, groupId: event.group_id, revision: event.revision, kind: event.kind,
            })}\n\n`;
            if (!reply.raw.write(frame)) { close(); break; }
            sentEvents++;
            cursor = BigInt(event.event_id);
          }
          // Only advance over invisible groups after the visible batch is
          // exhausted. IDs are commit ordered by the outbox advisory lock.
          if (!closed && result.rows.length < replayBatch) {
            const latest = await client.query<{ high: string }>(
              'SELECT COALESCE(max(event_id),0)::text AS high FROM outbox_events');
            cursor = BigInt(latest.rows[0]!.high);
          }
          if (!closed && Date.now() - lastHeartbeat >= 15000) {
            if (!reply.raw.write(': heartbeat\n\n')) close();
            lastHeartbeat = Date.now();
          }
        });
        failedPolls = 0;
      } catch (error) {
        // Never send an event while authorization cannot be revalidated.
        failedPolls++;
        totalFailedPolls++;
        request.log.warn({ requestId: request.id,
          errorClass: error instanceof Error ? error.name : 'unknown' }, 'SSE poll unavailable');
        if (failedPolls >= 30) close();
      } finally { busy = false; }
    };
    timer = setInterval(() => { void pump(); }, pollMillis);
    timer.unref();
    void pump();
  });
  return () => ({ activeStreams: closeStreams.size, sentEvents, failedPolls: totalFailedPolls });
}
