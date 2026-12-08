import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { AppConfig } from './config.js';
import type { Actor } from './authorization.js';
import { isReady, transaction, type Database } from './database.js';
import { checkRateLimit, createSession, hashPassword, hashToken,
  makeToken, makeUid, verifyPassword } from './security.js';
import { registerBusinessRoutes } from './business.js';
import { registerEventRoutes } from './events.js';
import { appendGroupEvent } from './outbox.js';
import { assertMailKey, passwordResetToken, registrationToken } from './legacy_mail.js';
import { verifyGoogleIdToken, type GoogleTrust } from './google_identity.js';

export class ApiFailure extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const credentialsSchema = {
  type: 'object', required: ['email', 'password'], additionalProperties: false,
  properties: { email: { type: 'string' }, password: { type: 'string' } },
} as const;
const registerSchema = {
  type: 'object', required: ['email', 'password', 'myName'], additionalProperties: false,
  properties: { ...credentialsSchema.properties, myName: { type: 'string' } },
} as const;
const registerCompleteSchema = {
  type: 'object', required: ['token'], additionalProperties: false,
  properties: { token: { type: 'string' } },
} as const;
const refreshSchema = {
  type: 'object', required: ['refreshToken'], additionalProperties: false,
  properties: { refreshToken: { type: 'string' } },
} as const;
const passwordSchema = {
  type: 'object', required: ['currentPassword', 'newPassword'], additionalProperties: false,
  properties: { currentPassword: { type: 'string' }, newPassword: { type: 'string' } },
} as const;
const emailRequestSchema = {
  type: 'object', required: ['email'], additionalProperties: false,
  properties: { email: { type: 'string' } },
} as const;
const passwordResetCompleteSchema = {
  type: 'object', required: ['token', 'newPassword'], additionalProperties: false,
  properties: { token: { type: 'string' }, newPassword: { type: 'string' } },
} as const;
const googleCompleteSchema = {
  type: 'object', required: ['idToken', 'state', 'nonce'], additionalProperties: false,
  properties: { idToken: { type: 'string' }, state: { type: 'string' }, nonce: { type: 'string' } },
} as const;
const googleTransferStartSchema = {
  type: 'object', required: ['transferKey'], additionalProperties: false,
  properties: { transferKey: { type: 'string' } },
} as const;
const googleTransferCompleteSchema = {
  type: 'object', required: ['transferKey', 'idToken', 'state', 'nonce'], additionalProperties: false,
  properties: { transferKey: { type: 'string' }, idToken: { type: 'string' },
    state: { type: 'string' }, nonce: { type: 'string' } },
} as const;
const googleRecoverStartSchema = {
  type: 'object', required: ['sourceUid', 'transferKey'], additionalProperties: false,
  properties: { sourceUid: { type: 'string' }, transferKey: { type: 'string' } },
} as const;
const googleRecoverCompleteSchema = {
  type: 'object', required: ['sourceUid', 'transferKey', 'idToken', 'state', 'nonce'],
  additionalProperties: false,
  properties: { sourceUid: { type: 'string' }, transferKey: { type: 'string' },
    idToken: { type: 'string' }, state: { type: 'string' }, nonce: { type: 'string' } },
} as const;
const transferSchema = {
  type: 'object', required: ['email', 'password', 'transferKey'], additionalProperties: false,
  properties: { email: { type: 'string' }, password: { type: 'string' }, transferKey: { type: 'string' } },
} as const;
const transferRecoverSchema = {
  type: 'object', required: ['email', 'password', 'sourceUid', 'transferKey'], additionalProperties: false,
  properties: { ...transferSchema.properties, sourceUid: { type: 'string' } },
} as const;

function emailFields(value: string): { email: string; emailKey: string } {
  const email = value.trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiFailure(422, 'invalid_email', 'Email không hợp lệ.');
  }
  return { email, emailKey: email.toLowerCase() };
}

function passwordInput(value: string): void {
  if (value.length < 12 || value.length > 256) {
    throw new ApiFailure(422, 'invalid_password', 'Mật khẩu phải dài từ 12 đến 256 ký tự.');
  }
}

function profileName(value: string): string {
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 1 || name.length > 120) {
    throw new ApiFailure(422, 'invalid_name', 'Tên hiển thị không hợp lệ.');
  }
  return name;
}

export async function actorFor(request: FastifyRequest, db: Database): Promise<Actor> {
  const header = request.headers.authorization;
  const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(header ?? '');
  if (!match?.[1]) throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.');
  const result = await db.query<{ id: string; uid: string; kind: 'guest' | 'registered' }>(
    `SELECT s.id, a.uid, a.kind FROM sessions s JOIN accounts a ON a.uid=s.account_uid
     WHERE s.access_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
       AND a.migration_state='active'`,
    [hashToken(match[1])],
  );
  const row = result.rows[0];
  if (!row) throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.');
  return { uid: row.uid, kind: row.kind, sessionId: row.id };
}

async function assertSessionAlive(client: PoolClient, actor: Actor): Promise<void> {
  const result = await client.query(
    `SELECT 1 FROM sessions WHERE id=$1 AND account_uid=$2
     AND revoked_at IS NULL AND expires_at>now() FOR UPDATE`,
    [actor.sessionId, actor.uid],
  );
  if (result.rowCount !== 1) throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.');
}

async function publicAccount(db: Database | PoolClient,
  row: { uid: string; kind: string; email: string | null; profile_name: string | null }) {
  const credential = await db.query<{ has_password: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM account_credentials
      WHERE account_uid=$1 AND provider='password') AS has_password`, [row.uid]);
  return { uid: row.uid, kind: row.kind, email: row.email, myName: row.profile_name,
    hasPassword: credential.rows[0]?.has_password === true };
}

function transferKeyHash(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(value)) {
    throw new ApiFailure(422, 'invalid_transfer_key', 'Mã yêu cầu chuyển không hợp lệ.');
  }
  return hashToken(value);
}

async function identityGroups(client: PoolClient, uid: string): Promise<string[]> {
  const groups = await client.query<{ group_id: string }>(
    `SELECT DISTINCT group_id FROM (
       SELECT group_id FROM group_memberships WHERE account_uid=$1
       UNION ALL SELECT id FROM groups WHERE creator_uid=$1
       UNION ALL SELECT group_id FROM active_members WHERE account_uid=$1
     ) identities ORDER BY group_id`, [uid]);
  return groups.rows.map((row) => row.group_id);
}

type VerifiedTransferTarget = {
  uid: string;
  kind: string;
  email: string | null;
  profile_name: string | null;
};

// The caller must authenticate the target first. This function accepts only a
// server-resolved account row; it never consumes a client-supplied target UID.
async function executeTrustedTransfer(client: PoolClient, source: Actor,
  target: VerifiedTransferTarget, attemptHash: Buffer, requestId: string) {
  const locked = await client.query<{ uid: string; kind: string; migration_state: string }>(
    'SELECT uid,kind,migration_state FROM accounts WHERE uid=ANY($1::text[]) ORDER BY uid FOR UPDATE',
    [[source.uid, target.uid]]);
  if (locked.rows.length !== 2 || !locked.rows.some((row) => row.uid === target.uid &&
    row.kind === 'registered' && row.migration_state === 'active')) {
    throw new ApiFailure(409, 'target_unavailable', 'Tài khoản đích không sẵn sàng.');
  }
  const sourceAccount = await client.query<{ kind: string }>('SELECT kind FROM accounts WHERE uid=$1',
    [source.uid]);
  if (sourceAccount.rows[0]?.kind !== 'guest') {
    throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách.');
  }
  const existing = await client.query('SELECT 1 FROM account_transfers WHERE source_uid=$1', [source.uid]);
  if (existing.rowCount) throw new ApiFailure(409, 'transfer_already_completed', 'Yêu cầu đã được xử lý.');
  const initialGroups = [...new Set([
    ...await identityGroups(client, source.uid), ...await identityGroups(client, target.uid),
  ])].sort();
  for (const groupId of initialGroups) await client.query('SELECT 1 FROM groups WHERE id=$1 FOR UPDATE', [groupId]);
  const sourceGroups = await identityGroups(client, source.uid);
  const targetGroups = new Set(await identityGroups(client, target.uid));
  if (sourceGroups.some((groupId) => targetGroups.has(groupId))) {
    throw new ApiFailure(409, 'same-group-accounting-conflict',
      'Hai tài khoản cùng tham gia ít nhất một nhóm; dữ liệu Khách vẫn được giữ nguyên.');
  }
  await client.query('UPDATE active_members SET account_uid=$2 WHERE account_uid=$1', [source.uid, target.uid]);
  await client.query('UPDATE group_memberships SET account_uid=$2 WHERE account_uid=$1', [source.uid, target.uid]);
  await client.query('UPDATE groups SET creator_uid=$2 WHERE creator_uid=$1', [source.uid, target.uid]);
  await client.query('DELETE FROM guest_group_slots WHERE account_uid=$1', [source.uid]);
  await client.query(`INSERT INTO account_transfers(source_uid,target_uid,status,completed_at,group_count,
    result_checksum,attempt_key_hash) VALUES ($1,$2,'completed',now(),$3,$4,$5)`,
  [source.uid, target.uid, sourceGroups.length,
    hashToken(JSON.stringify([source.uid, target.uid, sourceGroups])).toString('hex'), attemptHash]);
  for (const groupId of sourceGroups) {
    const group = await client.query<{ accounting_revision: string }>(
      'SELECT accounting_revision FROM groups WHERE id=$1', [groupId]);
    if (group.rows[0]) await appendGroupEvent(client, groupId,
      group.rows[0].accounting_revision, 'account.transferred', requestId);
  }
  await client.query('UPDATE sessions SET revoked_at=now() WHERE account_uid=$1 AND revoked_at IS NULL',
    [source.uid]);
  return { account: await publicAccount(client, target), session: await createSession(client, target.uid),
    transferredGroupCount: sourceGroups.length };
}

async function recoverTrustedTransfer(client: PoolClient, sourceUid: string,
  target: VerifiedTransferTarget, attemptHash: Buffer) {
  const result = await client.query<{ group_count: number }>(
    `SELECT group_count FROM account_transfers
     WHERE source_uid=$1 AND target_uid=$2 AND status='completed' AND attempt_key_hash=$3`,
    [sourceUid, target.uid, attemptHash]);
  if (!result.rows[0]) throw new ApiFailure(404, 'transfer_not_found', 'Không tìm thấy yêu cầu chuyển.');
  return { account: await publicAccount(client, target), session: await createSession(client, target.uid),
    transferredGroupCount: result.rows[0].group_count };
}

function verifiedGoogleProof(input: { idToken: string; state: string; nonce: string }, trust?: GoogleTrust) {
  if (!trust) throw new ApiFailure(503, 'google_trust_unavailable', 'Chưa thể xác minh Google.');
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(input.state) ||
      !/^[A-Za-z0-9_-]{40,100}$/.test(input.nonce)) {
    throw new ApiFailure(401, 'oidc_challenge_invalid', 'Yêu cầu xác minh không hợp lệ.');
  }
  try { return verifyGoogleIdToken(input.idToken, { ...trust, expectedNonce: input.nonce }); }
  catch { throw new ApiFailure(401, 'google_token_invalid', 'Không thể xác minh tài khoản Google.'); }
}

async function activeGoogleLoginChallenge(client: PoolClient, sourceSessionId: string,
  state: string, nonce: string): Promise<string> {
  const result = await client.query<{ id: string; active: boolean }>(
    `SELECT id, expires_at > now() AS active FROM oidc_login_challenges
     WHERE source_session_id=$1 AND state_hash=$2 AND nonce_hash=$3
       AND consumed_at IS NULL FOR UPDATE`,
    [sourceSessionId, hashToken(state), hashToken(nonce)]);
  const challenge = result.rows[0];
  if (!challenge) {
    throw new ApiFailure(401, 'oidc_challenge_invalid', 'Yêu cầu xác minh không hợp lệ.');
  }
  if (!challenge.active) {
    throw new ApiFailure(401, 'oidc_challenge_expired',
      'Phiên xác minh Google đã hết hạn. Vui lòng thử đăng nhập lại.');
  }
  return challenge.id;
}

async function mappedGoogleTarget(client: PoolClient, subject: string): Promise<VerifiedTransferTarget> {
  const result = await client.query<VerifiedTransferTarget & { migration_state: string }>(
    `SELECT a.uid,a.kind,a.email,a.profile_name,a.migration_state FROM account_credentials c
     JOIN accounts a ON a.uid=c.account_uid
     WHERE c.provider='google' AND c.provider_subject=$1`, [subject]);
  const target = result.rows[0];
  if (!target || target.kind !== 'registered' || target.migration_state !== 'active') {
    throw new ApiFailure(401, 'google_target_unavailable', 'Danh tính Google chưa liên kết tài khoản.');
  }
  return target;
}

async function assertGuestCanSwitchIdentity(client: PoolClient, actor: Actor): Promise<void> {
  await assertSessionAlive(client, actor);
  const account = await client.query<{ kind: string }>(
    'SELECT kind FROM accounts WHERE uid=$1 FOR UPDATE', [actor.uid]);
  if (account.rows[0]?.kind !== 'guest') {
    throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách để chuyển tài khoản.');
  }
  if ((await identityGroups(client, actor.uid)).length !== 0) {
    throw new ApiFailure(409, 'guest_transfer_required',
      'Tài khoản Khách có dữ liệu nhóm; cần dùng quy trình chuyển dữ liệu an toàn.');
  }
}

export function buildApp(config: AppConfig, db: Database, legacyMailKey?: Buffer,
  googleTrust?: GoogleTrust): FastifyInstance {
  if (legacyMailKey) assertMailKey(legacyMailKey);
  const statusCounts = { success: 0, clientError: 0, serverError: 0 };
  const app = Fastify({
    logger: config.environment === 'test' ? false : {
      level: 'info',
      // Invite codes are bearer-like access secrets embedded in URL paths.
      // Redact the raw URL as well as credential fields before Pino writes it.
      redact: { paths: ['req.url', 'req.originalUrl', 'req.headers.authorization',
        'req.headers.cookie', 'req.body.password',
        'req.body.currentPassword', 'req.body.newPassword', 'req.body.refreshToken',
        'req.body.token', 'req.body.idToken', 'req.body.transferKey',
        'req.body.state', 'req.body.nonce'], censor: '[redacted]' },
    },
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    bodyLimit: 16 * 1024,
    connectionTimeout: 10000,
    requestTimeout: 15000,
    pluginTimeout: 10000,
    genReqId: () => randomUUID(),
  });

  app.setErrorHandler((error, request, reply) => {
    const failure = error instanceof ApiFailure ? error : null;
    const fastifyError = error as { validation?: unknown; statusCode?: number };
    const unavailable = isDatabaseUnavailable(error);
    const frameworkStatus = fastifyError.statusCode;
    const status = failure?.status ?? (fastifyError.validation ? 422 :
      frameworkStatus && frameworkStatus >= 400 && frameworkStatus < 500 ? frameworkStatus :
      unavailable ? 503 : 500);
    const code = failure?.code ?? (status === 413 ? 'body_too_large' :
      status === 415 ? 'unsupported_media_type' : status >= 400 && status < 500 ? 'invalid_request' :
      status === 503 ? 'database_unavailable' : 'internal_error');
    const message = failure?.message ?? (status === 500 ? 'Không thể xử lý yêu cầu.' : 'Yêu cầu không hợp lệ.');
    if (status >= 500) request.log.error({ requestId: request.id, status,
      errorClass: error instanceof Error ? error.name : 'unknown' }, 'request failed');
    reply.code(status).send({ code, message, requestId: request.id });
  });
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({ code: 'not_found', message: 'Không tìm thấy.', requestId: request.id });
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    if (request.url.startsWith('/v1/')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.addHook('onRequest', async (request) => {
    if (request.url === '/health/live' || request.url === '/health/ready' ||
      request.url === '/health/metrics') return;
    if (!await isReady(db)) {
      throw new ApiFailure(503, 'backend_not_ready', 'Dịch vụ chưa sẵn sàng.');
    }
  });
  app.addHook('onResponse', async (_request, reply) => {
    if (reply.statusCode >= 500) statusCounts.serverError++;
    else if (reply.statusCode >= 400) statusCounts.clientError++;
    else statusCounts.success++;
  });

  app.get('/health/live', async () => ({ status: 'live' }));
  app.get('/health/ready', async (_request, reply) => {
    if (!await isReady(db)) return reply.code(503).send({ status: 'not_ready' });
    return { status: 'ready', migrationVersion: 11 };
  });

  app.post('/v1/auth/guest', async (request, reply) => {
    const body = request.body;
    if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 0)) {
      throw new ApiFailure(422, 'invalid_request', 'Yêu cầu không hợp lệ.');
    }
    if (!await checkRateLimit(db, 'guest', request.ip, 30)) {
      throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
    }
    const result = await transaction(db, async (client) => {
      const uid = makeUid();
      await client.query('INSERT INTO accounts (uid,kind) VALUES ($1,$2)', [uid, 'guest']);
      return { account: { uid, kind: 'guest', email: null, myName: null, hasPassword: false },
        session: await createSession(client, uid) };
    });
    return reply.code(201).send(result);
  });

  app.post('/v1/auth/register', { schema: { body: registerSchema } }, async (request, reply) => {
    const actor = await actorFor(request, db);
    if (actor.kind !== 'guest') throw new ApiFailure(409, 'already_registered', 'Tài khoản đã đăng ký.');
    if (!legacyMailKey) throw new ApiFailure(503, 'mail_delivery_unavailable', 'Chưa thể gửi xác minh.');
    const body = request.body as { email: string; password: string; myName: string };
    const { email, emailKey } = emailFields(body.email);
    passwordInput(body.password);
    const name = profileName(body.myName);
    const ipAllowed = await checkRateLimit(db, 'email-recovery-ip', request.ip, 20);
    const emailAllowed = await checkRateLimit(db, 'email-recovery-address', emailKey, 5);
    if (!ipAllowed || !emailAllowed) {
      throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
    }
    const passwordHash = await hashPassword(body.password);
    await transaction(db, async (client) => {
      await assertSessionAlive(client, actor);
      const account = await client.query<{ kind: string }>('SELECT kind FROM accounts WHERE uid=$1 FOR UPDATE', [actor.uid]);
      if (account.rows[0]?.kind !== 'guest') throw new ApiFailure(409, 'already_registered', 'Tài khoản đã đăng ký.');
      const existing = await client.query<{ email_key: string }>(
        'SELECT email_key FROM pending_email_registrations WHERE account_uid=$1', [actor.uid]);
      if (existing.rows[0] && existing.rows[0].email_key !== emailKey) return;
      const cooldown = await client.query(
        `INSERT INTO legacy_email_cooldowns(email_key_hash,last_issued_at)
         VALUES ($1,now()) ON CONFLICT (email_key_hash) DO UPDATE SET last_issued_at=now()
         WHERE legacy_email_cooldowns.last_issued_at<=now()-interval '60 seconds'
         RETURNING 1`, [hashToken(emailKey)]);
      if (cooldown.rowCount !== 1) return;
      const activeEmail = await client.query('SELECT 1 FROM accounts WHERE email_key=$1', [emailKey]);
      if (activeEmail.rowCount !== 0) return;
      const claim = await client.query<{ account_uid: string; status: string }>(
        `INSERT INTO account_email_claims(email_key,account_uid,status)
         VALUES ($1,$2,'pending') ON CONFLICT (email_key) DO NOTHING
         RETURNING account_uid,status`, [emailKey, actor.uid]);
      const owner = claim.rows[0] ?? (await client.query<{ account_uid: string; status: string }>(
        'SELECT account_uid,status FROM account_email_claims WHERE email_key=$1', [emailKey])).rows[0];
      if (owner?.account_uid !== actor.uid || owner.status !== 'pending') return;
      await client.query(`INSERT INTO pending_email_registrations
        (account_uid,email,email_key,profile_name,password_hash)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (account_uid) DO UPDATE SET profile_name=EXCLUDED.profile_name,
          password_hash=EXCLUDED.password_hash WHERE pending_email_registrations.email_key=EXCLUDED.email_key`,
      [actor.uid, email, emailKey, name, passwordHash]);
      const verificationId = randomUUID();
      await client.query(`UPDATE registration_verifications SET consumed_at=now()
        WHERE account_uid=$1 AND consumed_at IS NULL`, [actor.uid]);
      await client.query(`INSERT INTO registration_verifications(id,account_uid,token_hash,expires_at)
        VALUES ($1,$2,$3,now()+interval '15 minutes')`,
      [verificationId, actor.uid, hashToken(registrationToken(legacyMailKey, verificationId))]);
      await client.query(`INSERT INTO registration_mail_outbox(id,verification_id,recipient_email)
        VALUES ($1,$2,$3)`, [randomUUID(), verificationId, email]);
    });
    return reply.code(202).send({ status: 'accepted' });
  });

  app.post('/v1/auth/register/complete', { schema: { body: registerCompleteSchema } }, async (request) => {
    const actor = await actorFor(request, db);
    if (actor.kind !== 'guest') throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách.');
    const token = (request.body as { token: string }).token;
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) {
      throw new ApiFailure(409, 'verification_invalid', 'Mã xác minh không hợp lệ hoặc đã hết hạn.');
    }
    if (!await checkRateLimit(db, 'registration-complete', `${actor.uid}:${request.ip}`, 10)) {
      throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
    }
    return transaction(db, async (client) => {
      await assertSessionAlive(client, actor);
      const account = await client.query<{ kind: string }>('SELECT kind FROM accounts WHERE uid=$1 FOR UPDATE',
        [actor.uid]);
      if (account.rows[0]?.kind !== 'guest') {
        throw new ApiFailure(409, 'verification_invalid', 'Mã xác minh không hợp lệ hoặc đã hết hạn.');
      }
      const verification = await client.query<{ id: string }>(
        `SELECT id FROM registration_verifications
         WHERE account_uid=$1 AND token_hash=$2 AND consumed_at IS NULL AND expires_at>now()
         FOR UPDATE`, [actor.uid, hashToken(token)]);
      if (!verification.rows[0]) {
        throw new ApiFailure(409, 'verification_invalid', 'Mã xác minh không hợp lệ hoặc đã hết hạn.');
      }
      const pending = await client.query<{ email: string; email_key: string; profile_name: string;
        password_hash: string }>(
        'SELECT email,email_key,profile_name,password_hash FROM pending_email_registrations WHERE account_uid=$1',
        [actor.uid]);
      const row = pending.rows[0];
      if (!row) throw new ApiFailure(409, 'verification_invalid', 'Mã xác minh không hợp lệ hoặc đã hết hạn.');
      await client.query(`UPDATE accounts SET kind='registered',email=$2,email_key=$3,
        profile_name=$4,updated_at=now() WHERE uid=$1`,
      [actor.uid, row.email, row.email_key, row.profile_name]);
      await client.query(`INSERT INTO account_credentials(account_uid,provider,password_hash)
        VALUES ($1,'password',$2)`, [actor.uid, row.password_hash]);
      await client.query(`UPDATE account_email_claims SET status='verified',verified_at=now()
        WHERE email_key=$1 AND account_uid=$2 AND status='pending'`, [row.email_key, actor.uid]);
      await client.query('DELETE FROM pending_email_registrations WHERE account_uid=$1', [actor.uid]);
      await client.query('UPDATE sessions SET revoked_at=now() WHERE account_uid=$1 AND revoked_at IS NULL', [actor.uid]);
      return { account: { uid: actor.uid, kind: 'registered', email: row.email,
        myName: row.profile_name, hasPassword: true },
        session: await createSession(client, actor.uid) };
    });
  });

  app.post('/v1/auth/login', { schema: { body: credentialsSchema } }, async (request) => {
    const source = await actorFor(request, db);
    if (source.kind !== 'guest') throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách để đăng nhập.');
    const body = request.body as { email: string; password: string };
    const { emailKey } = emailFields(body.email);
    if (!await checkRateLimit(db, 'login', `${request.ip}:${emailKey}`, 5)) {
      throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
    }
    return transaction(db, async (client) => {
      await assertSessionAlive(client, source);
      const result = await client.query<{ uid: string; kind: string; email: string | null;
        profile_name: string | null; password_hash: string | null }>(
        `SELECT a.uid,a.kind,a.email,a.profile_name,c.password_hash FROM account_credentials c
         JOIN accounts a ON a.uid=c.account_uid
         WHERE a.email_key=$1 AND a.migration_state='active' AND c.provider='password'
         FOR SHARE OF a,c`, [emailKey],
      );
      const target = result.rows[0];
      if (!await verifyPassword(target?.password_hash ?? null, body.password) || !target || target.kind !== 'registered') {
        throw new ApiFailure(401, 'invalid_credentials', 'Email hoặc mật khẩu không đúng.');
      }
      const sourceAccount = await client.query<{ kind: string }>(
        'SELECT kind FROM accounts WHERE uid=$1 FOR UPDATE', [source.uid],
      );
      if (sourceAccount.rows[0]?.kind !== 'guest') throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách.');
      if ((await identityGroups(client, source.uid)).length !== 0) {
        throw new ApiFailure(503, 'guest-transfer-unavailable',
          'Chưa thể chuyển dữ liệu Khách sang tài khoản đã có; phiên Khách vẫn được giữ nguyên.');
      }
      const session = await createSession(client, target.uid);
      await client.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [source.sessionId]);
      return { account: await publicAccount(client, target), session };
    });
  });

  app.post('/v1/auth/transfer', { schema: { body: transferSchema } }, async (request) => {
    const source = await actorFor(request, db);
    if (source.kind !== 'guest') throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách.');
    const input = request.body as { email: string; password: string; transferKey: string };
    const { emailKey } = emailFields(input.email);
    const attemptHash = transferKeyHash(input.transferKey);
    if (!await checkRateLimit(db, 'transfer', `${source.uid}:${request.ip}:${emailKey}`, 5)) {
      throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
    }
    try {
      return await transaction(db, async (client) => {
      await assertSessionAlive(client, source);
      const targetResult = await client.query<{ uid: string; kind: string; email: string | null;
        profile_name: string | null; password_hash: string | null }>(
        `SELECT a.uid,a.kind,a.email,a.profile_name,c.password_hash FROM account_credentials c
         JOIN accounts a ON a.uid=c.account_uid
         WHERE a.email_key=$1 AND a.migration_state='active' AND c.provider='password'
         FOR SHARE OF c`, [emailKey]);
      const target = targetResult.rows[0];
      if (!await verifyPassword(target?.password_hash ?? null, input.password) ||
          !target || target.kind !== 'registered') {
        throw new ApiFailure(401, 'invalid_credentials', 'Email hoặc mật khẩu không đúng.');
      }
      return executeTrustedTransfer(client, source, target, attemptHash, request.id);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ApiFailure(409, 'transfer_key_conflict', 'Mã yêu cầu chuyển đã được sử dụng.');
      }
      throw error;
    }
  });

  // The original Guest bearer is revoked on commit. A lost response can be
  // recovered using the original random attempt key plus target credentials;
  // this route never re-runs the business transfer.
  app.post('/v1/auth/transfer/recover', { schema: { body: transferRecoverSchema } }, async (request) => {
    const input = request.body as { email: string; password: string; sourceUid: string; transferKey: string };
    const { emailKey } = emailFields(input.email);
    const attemptHash = transferKeyHash(input.transferKey);
    if (!input.sourceUid || input.sourceUid.length > 512) {
      throw new ApiFailure(422, 'invalid_source_uid', 'Định danh không hợp lệ.');
    }
    if (!await checkRateLimit(db, 'transfer-recover', `${request.ip}:${emailKey}`, 5)) {
      throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
    }
    return transaction(db, async (client) => {
      const targetResult = await client.query<{ uid: string; kind: string; email: string | null;
        profile_name: string | null; password_hash: string | null }>(
        `SELECT a.uid,a.kind,a.email,a.profile_name,c.password_hash FROM account_credentials c
         JOIN accounts a ON a.uid=c.account_uid
         WHERE a.email_key=$1 AND a.migration_state='active' AND c.provider='password'
         FOR SHARE OF c`, [emailKey]);
      const target = targetResult.rows[0];
      if (!await verifyPassword(target?.password_hash ?? null, input.password) ||
          !target || target.kind !== 'registered') {
        throw new ApiFailure(401, 'invalid_credentials', 'Email hoặc mật khẩu không đúng.');
      }
      return recoverTrustedTransfer(client, input.sourceUid, target, attemptHash);
    });
  });

  // The response is identical whether the active password account exists or not.
  app.post('/v1/auth/password-reset/request', { schema: { body: emailRequestSchema } },
    async (request, reply) => {
      if (!legacyMailKey) throw new ApiFailure(503, 'mail_delivery_unavailable', 'Chưa thể gửi xác minh.');
      const { email, emailKey } = emailFields((request.body as { email: string }).email);
      const ipAllowed = await checkRateLimit(db, 'email-recovery-ip', request.ip, 20);
      const emailAllowed = await checkRateLimit(db, 'email-recovery-address', emailKey, 5);
      if (!ipAllowed || !emailAllowed) {
        throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
      }
      await transaction(db, async (client) => {
        const cooldown = await client.query(
          `INSERT INTO legacy_email_cooldowns(email_key_hash,last_issued_at)
           VALUES ($1,now()) ON CONFLICT (email_key_hash) DO UPDATE
           SET last_issued_at=now()
           WHERE legacy_email_cooldowns.last_issued_at<=now()-interval '60 seconds'
           RETURNING 1`, [hashToken(emailKey)]);
        if (cooldown.rowCount !== 1) return;
        const account = await client.query<{ uid: string }>(
          `SELECT a.uid FROM accounts a JOIN account_credentials c ON c.account_uid=a.uid
           WHERE a.email_key=$1 AND a.kind='registered' AND a.migration_state='active'
             AND c.provider='password' FOR UPDATE OF a`, [emailKey]);
        const uid = account.rows[0]?.uid;
        if (!uid) return;
        const verificationId = randomUUID();
        await client.query(
          `UPDATE password_reset_verifications SET consumed_at=now()
           WHERE account_uid=$1 AND consumed_at IS NULL`, [uid]);
        await client.query(
          `INSERT INTO password_reset_verifications(id,account_uid,token_hash,expires_at)
           VALUES ($1,$2,$3,now()+interval '15 minutes')`,
          [verificationId, uid, hashToken(passwordResetToken(legacyMailKey, verificationId))]);
        await client.query(
          `INSERT INTO password_reset_mail_outbox(id,verification_id,recipient_email)
           VALUES ($1,$2,$3)`, [randomUUID(), verificationId, email]);
      });
      return reply.code(202).send({ status: 'accepted' });
    });

  app.post('/v1/auth/password-reset/complete', { schema: { body: passwordResetCompleteSchema } },
    async (request, reply) => {
      const { token, newPassword } = request.body as { token: string; newPassword: string };
      if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) {
        throw new ApiFailure(409, 'verification_invalid', 'Mã xác minh không hợp lệ hoặc đã hết hạn.');
      }
      passwordInput(newPassword);
      if (!await checkRateLimit(db, 'password-reset-complete', request.ip, 10)) {
        throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
      }
      const newHash = await hashPassword(newPassword);
      await transaction(db, async (client) => {
        const candidate = await client.query<{ id: string; account_uid: string }>(
          'SELECT id,account_uid FROM password_reset_verifications WHERE token_hash=$1',
          [hashToken(token)]);
        const row = candidate.rows[0];
        if (!row) throw new ApiFailure(409, 'verification_invalid', 'Mã xác minh không hợp lệ hoặc đã hết hạn.');
        const account = await client.query<{ uid: string }>(
          `SELECT a.uid FROM accounts a JOIN account_credentials c ON c.account_uid=a.uid
           WHERE a.uid=$1 AND a.kind='registered' AND a.migration_state='active'
             AND c.provider='password' FOR UPDATE OF a`, [row.account_uid]);
        if (!account.rows[0]) {
          throw new ApiFailure(409, 'verification_invalid', 'Mã xác minh không hợp lệ hoặc đã hết hạn.');
        }
        const verification = await client.query(
          `SELECT 1 FROM password_reset_verifications WHERE id=$1
           AND consumed_at IS NULL AND expires_at>now() FOR UPDATE`, [row.id]);
        if (verification.rowCount !== 1) {
          throw new ApiFailure(409, 'verification_invalid', 'Mã xác minh không hợp lệ hoặc đã hết hạn.');
        }
        await client.query(
          `UPDATE account_credentials SET password_hash=$2
           WHERE account_uid=$1 AND provider='password'`, [row.account_uid, newHash]);
        await client.query(
          `UPDATE password_reset_verifications SET consumed_at=now()
           WHERE account_uid=$1 AND consumed_at IS NULL`, [row.account_uid]);
        await client.query(
          'UPDATE sessions SET revoked_at=now() WHERE account_uid=$1 AND revoked_at IS NULL',
          [row.account_uid]);
      });
      return reply.code(204).send();
    });

  // Mock OIDC trust is injected only by local/test harnesses. The deployed
  // server injects no JWKS source and therefore fails closed at this boundary.
  app.post('/v1/auth/google/transfer/challenge', { schema: { body: googleTransferStartSchema } },
    async (request, reply) => {
      const source = await actorFor(request, db);
      if (source.kind !== 'guest') throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách.');
      if (!googleTrust || googleTrust.keys.length === 0) throw new ApiFailure(503, 'google_trust_unavailable', 'Chưa thể xác minh Google.');
      const attemptHash = transferKeyHash((request.body as { transferKey: string }).transferKey);
      if (!await checkRateLimit(db, 'google-transfer-challenge', `${source.uid}:${request.ip}`, 10)) {
        throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
      }
      const state = makeToken(); const nonce = makeToken();
      await transaction(db, async (client) => {
        await assertSessionAlive(client, source);
        await client.query(`INSERT INTO google_transfer_challenges
          (id,mode,source_uid,source_session_id,intent_hash,state_hash,nonce_hash,expires_at)
          VALUES ($1,'transfer',$2,$3,$4,$5,$6,now()+interval '15 minutes')`,
        [randomUUID(), source.uid, source.sessionId, attemptHash, hashToken(state), hashToken(nonce)]);
      });
      return reply.header('Cache-Control', 'no-store').send({ state, nonce });
    });

  app.post('/v1/auth/google/transfer', { schema: { body: googleTransferCompleteSchema } },
    async (request, reply) => {
      const source = await actorFor(request, db);
      if (source.kind !== 'guest') throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách.');
      const input = request.body as { transferKey: string; idToken: string; state: string; nonce: string };
      const attemptHash = transferKeyHash(input.transferKey);
      const verified = verifiedGoogleProof(input, googleTrust);
      if (!await checkRateLimit(db, 'google-transfer', `${source.uid}:${request.ip}`, 10)) {
        throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
      }
      try {
        const result = await transaction(db, async (client) => {
          await assertSessionAlive(client, source);
          const challenge = await client.query<{ id: string }>(
            `SELECT id FROM google_transfer_challenges
             WHERE mode='transfer' AND source_uid=$1 AND source_session_id=$2
               AND intent_hash=$3 AND state_hash=$4 AND nonce_hash=$5
               AND consumed_at IS NULL AND expires_at>now() FOR UPDATE`,
            [source.uid, source.sessionId, attemptHash, hashToken(input.state), hashToken(input.nonce)]);
          if (!challenge.rows[0]) throw new ApiFailure(401, 'oidc_challenge_invalid', 'Proof không hợp lệ.');
          const target = await mappedGoogleTarget(client, verified.subject);
          const moved = await executeTrustedTransfer(client, source, target, attemptHash, request.id);
          await client.query('UPDATE google_transfer_challenges SET consumed_at=now() WHERE id=$1',
            [challenge.rows[0].id]);
          return moved;
        });
        return reply.header('Cache-Control', 'no-store').send(result);
      } catch (error) {
        if (isUniqueViolation(error)) throw new ApiFailure(409, 'transfer_key_conflict', 'Mã chuyển đã được sử dụng.');
        throw error;
      }
    });

  app.post('/v1/auth/google/transfer/recover/challenge', { schema: { body: googleRecoverStartSchema } },
    async (request, reply) => {
      if (!googleTrust || googleTrust.keys.length === 0) throw new ApiFailure(503, 'google_trust_unavailable', 'Chưa thể xác minh Google.');
      const input = request.body as { sourceUid: string; transferKey: string };
      if (!input.sourceUid || input.sourceUid.length > 512) {
        throw new ApiFailure(422, 'invalid_source_uid', 'Định danh không hợp lệ.');
      }
      const attemptHash = transferKeyHash(input.transferKey);
      if (!await checkRateLimit(db, 'google-transfer-recover', request.ip, 10)) {
        throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
      }
      const state = makeToken(); const nonce = makeToken();
      await transaction(db, async (client) => {
        const completed = await client.query<{ target_uid: string }>(
          `SELECT target_uid FROM account_transfers WHERE source_uid=$1 AND status='completed'
           AND attempt_key_hash=$2`, [input.sourceUid, attemptHash]);
        if (!completed.rows[0]) throw new ApiFailure(404, 'transfer_not_found', 'Không tìm thấy yêu cầu chuyển.');
        await client.query(`INSERT INTO google_transfer_challenges
          (id,mode,source_uid,target_uid,intent_hash,state_hash,nonce_hash,expires_at)
          VALUES ($1,'recover',$2,$3,$4,$5,$6,now()+interval '15 minutes')`,
        [randomUUID(), input.sourceUid, completed.rows[0].target_uid,
          attemptHash, hashToken(state), hashToken(nonce)]);
      });
      return reply.header('Cache-Control', 'no-store').send({ state, nonce });
    });

  app.post('/v1/auth/google/transfer/recover', { schema: { body: googleRecoverCompleteSchema } },
    async (request, reply) => {
      const input = request.body as { sourceUid: string; transferKey: string;
        idToken: string; state: string; nonce: string };
      if (!input.sourceUid || input.sourceUid.length > 512) {
        throw new ApiFailure(422, 'invalid_source_uid', 'Định danh không hợp lệ.');
      }
      const attemptHash = transferKeyHash(input.transferKey);
      const verified = verifiedGoogleProof(input, googleTrust);
      if (!await checkRateLimit(db, 'google-transfer-recover-complete', request.ip, 10)) {
        throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
      }
      const result = await transaction(db, async (client) => {
        const challenge = await client.query<{ id: string; target_uid: string }>(
          `SELECT id,target_uid FROM google_transfer_challenges WHERE mode='recover'
           AND source_uid=$1 AND intent_hash=$2 AND state_hash=$3 AND nonce_hash=$4
           AND consumed_at IS NULL AND expires_at>now() FOR UPDATE`,
          [input.sourceUid, attemptHash, hashToken(input.state), hashToken(input.nonce)]);
        if (!challenge.rows[0]) throw new ApiFailure(401, 'oidc_challenge_invalid', 'Proof không hợp lệ.');
        const target = await mappedGoogleTarget(client, verified.subject);
        if (target.uid !== challenge.rows[0].target_uid) {
          throw new ApiFailure(401, 'google_target_mismatch', 'Danh tính Google không khớp tài khoản đích.');
        }
        const recovered = await recoverTrustedTransfer(client, input.sourceUid, target, attemptHash);
        await client.query('UPDATE google_transfer_challenges SET consumed_at=now() WHERE id=$1',
          [challenge.rows[0].id]);
        return recovered;
      });
      return reply.header('Cache-Control', 'no-store').send(result);
    });

  app.post('/v1/auth/google/challenge', async (request, reply) => {
    const source = await actorFor(request, db);
    if (!googleTrust || googleTrust.keys.length === 0) throw new ApiFailure(503, 'google_trust_unavailable', 'Chưa thể xác minh Google.');
    if (!await checkRateLimit(db, 'google-challenge', `${source.uid}:${request.ip}`, 10)) {
      throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
    }
    const state = makeToken();
    const nonce = makeToken();
    await transaction(db, async (client) => {
      await assertSessionAlive(client, source);
      await client.query(`INSERT INTO oidc_login_challenges
        (id,source_session_id,state_hash,nonce_hash,expires_at)
        VALUES ($1,$2,$3,$4,now()+interval '15 minutes')`,
      [randomUUID(), source.sessionId, hashToken(state), hashToken(nonce)]);
    });
    return reply.header('Cache-Control', 'no-store').send({ state, nonce });
  });

  app.post('/v1/auth/google/link/complete', { schema: { body: googleCompleteSchema } },
    async (request, reply) => {
      const source = await actorFor(request, db);
      if (source.kind !== 'registered') {
        throw new ApiFailure(409, 'registered_session_required', 'Cần xác minh tài khoản Tripi.');
      }
      if (!googleTrust || googleTrust.keys.length === 0) throw new ApiFailure(503, 'google_trust_unavailable', 'Chưa thể xác minh Google.');
      if (!await checkRateLimit(db, 'google-link', `${source.uid}:${request.ip}`, 20)) {
        throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
      }
      const input = request.body as { idToken: string; state: string; nonce: string };
      if (!/^[A-Za-z0-9_-]{40,100}$/.test(input.state) ||
          !/^[A-Za-z0-9_-]{40,100}$/.test(input.nonce)) {
        throw new ApiFailure(401, 'oidc_challenge_invalid', 'Yêu cầu xác minh không hợp lệ.');
      }
      let verified: ReturnType<typeof verifyGoogleIdToken>;
      try {
        verified = verifyGoogleIdToken(input.idToken, { ...googleTrust, expectedNonce: input.nonce });
      } catch {
        throw new ApiFailure(401, 'google_token_invalid', 'Không thể xác minh tài khoản Google.');
      }
      if (!verified.emailVerified || !verified.email) {
        throw new ApiFailure(409, 'google_email_unverified', 'Email Google chưa được xác minh.');
      }
      const { emailKey } = emailFields(verified.email);
      try {
        const result = await transaction(db, async (client) => {
          await assertSessionAlive(client, source);
          const challengeId = await activeGoogleLoginChallenge(
            client, source.sessionId, input.state, input.nonce);
          const subjectLock = hashToken(`google-sub:${verified.subject}`).readBigInt64BE(0).toString();
          await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [subjectLock]);
          const existing = await client.query<{ account_uid: string }>(
            `SELECT account_uid FROM account_credentials
             WHERE provider='google' AND provider_subject=$1 FOR UPDATE`, [verified.subject]);
          if (existing.rows[0] && existing.rows[0].account_uid !== source.uid) {
            throw new ApiFailure(409, 'google_identity_already_linked',
              'Danh tính Google đã liên kết với tài khoản khác.');
          }
          const owner = await client.query<{ account_uid: string }>(
            'SELECT account_uid FROM account_email_claims WHERE email_key=$1', [emailKey]);
          if (owner.rows[0] && owner.rows[0].account_uid !== source.uid) {
            throw new ApiFailure(409, 'google_email_conflict', 'Email Google thuộc tài khoản khác.');
          }
          if (!existing.rows[0]) {
            await client.query(`INSERT INTO account_credentials(account_uid,provider,provider_subject)
              VALUES ($1,'google',$2)`, [source.uid, verified.subject]);
          }
          await client.query('UPDATE oidc_login_challenges SET consumed_at=now() WHERE id=$1',
            [challengeId]);
          return { status: 'linked' };
        });
        return reply.header('Cache-Control', 'no-store').send(result);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ApiFailure(409, 'google_identity_already_linked',
            'Danh tính Google đã liên kết với tài khoản khác.');
        }
        throw error;
      }
    });

  app.post('/v1/auth/google/complete', { schema: { body: googleCompleteSchema } },
    async (request, reply) => {
      const source = await actorFor(request, db);
      if (source.kind !== 'guest') throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách.');
      if (!googleTrust || googleTrust.keys.length === 0) throw new ApiFailure(503, 'google_trust_unavailable', 'Chưa thể xác minh Google.');
      if (!await checkRateLimit(db, 'google-complete', `${source.uid}:${request.ip}`, 20)) {
        throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
      }
      const input = request.body as { idToken: string; state: string; nonce: string };
      if (!/^[A-Za-z0-9_-]{40,100}$/.test(input.state) ||
          !/^[A-Za-z0-9_-]{40,100}$/.test(input.nonce)) {
        throw new ApiFailure(401, 'oidc_challenge_invalid', 'Yêu cầu xác minh không hợp lệ.');
      }
      let verified: ReturnType<typeof verifyGoogleIdToken>;
      try {
        verified = verifyGoogleIdToken(input.idToken, { ...googleTrust, expectedNonce: input.nonce });
      } catch {
        throw new ApiFailure(401, 'google_token_invalid', 'Không thể xác minh tài khoản Google.');
      }
      if (!verified.emailVerified || !verified.email) {
        throw new ApiFailure(409, 'google_email_unverified', 'Email Google chưa được xác minh.');
      }
      const { email, emailKey } = emailFields(verified.email);
      try {
        const result = await transaction(db, async (client) => {
          await assertSessionAlive(client, source);
          const challengeId = await activeGoogleLoginChallenge(
            client, source.sessionId, input.state, input.nonce);
          const sourceAccount = await client.query<{ kind: string }>(
            'SELECT kind FROM accounts WHERE uid=$1 FOR UPDATE', [source.uid]);
          if (sourceAccount.rows[0]?.kind !== 'guest') {
            throw new ApiFailure(409, 'guest_session_required', 'Cần phiên Khách.');
          }
          // The signed subject, not email, serializes concurrent first logins.
          const subjectLock = hashToken(`google-sub:${verified.subject}`).readBigInt64BE(0).toString();
          await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [subjectLock]);
          const mapping = await client.query<{ uid: string; kind: string; email: string | null;
            profile_name: string | null; migration_state: string }>(
            `SELECT a.uid,a.kind,a.email,a.profile_name,a.migration_state
             FROM account_credentials c JOIN accounts a ON a.uid=c.account_uid
             WHERE c.provider='google' AND c.provider_subject=$1`, [verified.subject]);
          let target = mapping.rows[0];
          if (target && (target.kind !== 'registered' || target.migration_state !== 'active')) {
            throw new ApiFailure(409, 'google_identity_unavailable', 'Danh tính Google chưa sẵn sàng.');
          }
          if ((await identityGroups(client, source.uid)).length !== 0) {
            throw new ApiFailure(409, 'guest_transfer_required',
              'Dữ liệu Khách cần được chuyển bằng quy trình xác thực an toàn.');
          }
          if (!target) {
            const occupied = await client.query('SELECT 1 FROM account_email_claims WHERE email_key=$1', [emailKey]);
            const legacyOccupied = await client.query('SELECT 1 FROM accounts WHERE email_key=$1', [emailKey]);
            if (occupied.rowCount || legacyOccupied.rowCount) {
              throw new ApiFailure(409, 'google_account_link_required',
                'Email này đã thuộc tài khoản Tripi. Hãy xác minh tài khoản trước khi liên kết Google.');
            }
            const uid = makeUid();
            await client.query(`INSERT INTO accounts(uid,kind,email,email_key)
              VALUES ($1,'registered',$2,$3)`, [uid, email, emailKey]);
            await client.query(`INSERT INTO account_email_claims(email_key,account_uid,status,verified_at)
              VALUES ($1,$2,'verified',now())`, [emailKey, uid]);
            await client.query(`INSERT INTO account_credentials(account_uid,provider,provider_subject)
              VALUES ($1,'google',$2)`, [uid, verified.subject]);
            target = { uid, kind: 'registered', email, profile_name: null, migration_state: 'active' };
          }
          await client.query('UPDATE oidc_login_challenges SET consumed_at=now() WHERE id=$1',
            [challengeId]);
          const session = await createSession(client, target.uid);
          await client.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [source.sessionId]);
          return { account: await publicAccount(client, target), session };
        });
        return reply.header('Cache-Control', 'no-store').send(result);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ApiFailure(409, 'google_account_link_required',
            'Email này đã thuộc tài khoản Tripi. Hãy xác minh tài khoản trước khi liên kết Google.');
        }
        throw error;
      }
    });

  app.post('/v1/auth/refresh', { schema: { body: refreshSchema } }, async (request) => {
    const { refreshToken } = request.body as { refreshToken: string };
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(refreshToken)) {
      throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.');
    }
    return transaction(db, async (client) => {
      const existing = await client.query<{ id: string }>(
        `SELECT s.id FROM sessions s JOIN accounts a ON a.uid=s.account_uid
         WHERE s.refresh_hash=$1 AND s.revoked_at IS NULL
         AND s.refresh_expires_at>now() AND a.migration_state='active' FOR UPDATE OF s`,
        [hashToken(refreshToken)],
      );
      const row = existing.rows[0];
      if (!row) throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.');
      const accessToken = makeToken();
      const newRefreshToken = makeToken();
      const updated = await client.query<{ expires_at: Date }>(
        `UPDATE sessions SET access_hash=$2,refresh_hash=$3,expires_at=now()+interval '15 minutes',
         refresh_expires_at=now()+interval '30 days',rotation=rotation+1 WHERE id=$1
         RETURNING expires_at`,
        [row.id, hashToken(accessToken), hashToken(newRefreshToken)],
      );
      return { accessToken, refreshToken: newRefreshToken,
        expiresAt: updated.rows[0]!.expires_at.toISOString() };
    });
  });

  app.post('/v1/auth/logout', async (request, reply) => {
    const actor = await actorFor(request, db);
    await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL', [actor.sessionId]);
    return reply.code(204).send();
  });

  app.put('/v1/auth/password', { schema: { body: passwordSchema } }, async (request, reply) => {
    const actor = await actorFor(request, db);
    if (actor.kind !== 'registered') throw new ApiFailure(403, 'password_provider_required', 'Tài khoản chưa có mật khẩu.');
    const body = request.body as { currentPassword: string; newPassword: string };
    passwordInput(body.newPassword);
    if (!await checkRateLimit(db, 'password', actor.uid, 5)) {
      throw new ApiFailure(429, 'rate_limited', 'Vui lòng thử lại sau.');
    }
    await transaction(db, async (client) => {
      await assertSessionAlive(client, actor);
      const credential = await client.query<{ password_hash: string }>(
        `SELECT password_hash FROM account_credentials WHERE account_uid=$1 AND provider='password' FOR UPDATE`,
        [actor.uid],
      );
      if (!await verifyPassword(credential.rows[0]?.password_hash ?? null, body.currentPassword)) {
        throw new ApiFailure(401, 'invalid_credentials', 'Mật khẩu hiện tại không đúng.');
      }
      const newHash = await hashPassword(body.newPassword);
      await client.query(
        `UPDATE account_credentials SET password_hash=$2 WHERE account_uid=$1 AND provider='password'`,
        [actor.uid, newHash],
      );
      await client.query(
        'UPDATE sessions SET revoked_at=now() WHERE account_uid=$1 AND id<>$2 AND revoked_at IS NULL',
        [actor.uid, actor.sessionId],
      );
    });
    return reply.code(204).send();
  });

  app.get('/v1/me', async (request) => {
    const actor = await actorFor(request, db);
    const result = await db.query<{ uid: string; kind: string; email: string | null; profile_name: string | null }>(
      'SELECT uid,kind,email,profile_name FROM accounts WHERE uid=$1', [actor.uid],
    );
    const account = result.rows[0];
    if (!account) throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.');
    return publicAccount(db, account);
  });
  app.patch('/v1/me', { schema: { body: {
    type: 'object', required: ['myName'], additionalProperties: false,
    properties: { myName: { type: 'string' } },
  } } }, async (request) => {
    const actor = await actorFor(request, db);
    const name = profileName((request.body as { myName: string }).myName);
    return transaction(db, async (client) => {
      await assertSessionAlive(client, actor);
      const result = await client.query<{ uid: string; kind: string; email: string | null; profile_name: string | null }>(
        'UPDATE accounts SET profile_name=$2,updated_at=now() WHERE uid=$1 RETURNING uid,kind,email,profile_name',
        [actor.uid, name],
      );
      const account = result.rows[0];
      if (!account) throw new ApiFailure(401, 'unauthorized', 'Phiên đăng nhập không hợp lệ.');
      return publicAccount(client, account);
    });
  });

  registerBusinessRoutes(app, db);
  const eventStats = registerEventRoutes(app, db);
  app.get('/health/metrics', async () => ({
    uptimeSeconds: Math.floor(process.uptime()),
    requests: statusCounts,
    pool: { total: db.totalCount, idle: db.idleCount, waiting: db.waitingCount },
    sse: eventStats(),
  }));
  return app;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

function isDatabaseUnavailable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    ['ECONNREFUSED', 'ETIMEDOUT', '57P01', '57P03'].includes(String(error.code));
}
