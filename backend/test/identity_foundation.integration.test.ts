import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createPool, transaction } from '../src/database.js';
import { buildApp } from '../src/http.js';

const config = readConfig();
const db = createPool(config);
const app = buildApp(config, db);
after(async () => { await app.close(); await db.end(); });

test('N-07 PostgreSQL identity foundation reserves normalized email atomically', async () => {
  const firstUid = randomUUID();
  const secondUid = randomUUID();
  const emailKey = `n07-${randomUUID()}@example.test`;
  try {
    await db.query("INSERT INTO accounts(uid,kind) VALUES ($1,'guest'),($2,'guest')",
      [firstUid, secondUid]);
    const attempts = await Promise.allSettled([firstUid, secondUid].map((uid) =>
      transaction(db, async (client) => {
        await client.query(`INSERT INTO account_email_claims(email_key,account_uid,status)
          VALUES ($1,$2,'pending')`, [emailKey, uid]);
      })));
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(attempts.filter((result) => result.status === 'rejected').length, 1);
    const claims = await db.query<{ account_uid: string; status: string }>(
      'SELECT account_uid,status FROM account_email_claims WHERE email_key=$1', [emailKey]);
    assert.equal(claims.rowCount, 1);
    assert.equal(claims.rows[0]?.status, 'pending');
    const winner = claims.rows[0]!.account_uid;
    const loser = winner === firstUid ? secondUid : firstUid;
    await assert.rejects(db.query(`INSERT INTO pending_email_registrations
      (account_uid,email,email_key,profile_name,password_hash)
      VALUES ($1,$2,$3,'Test','argon2id-fixture')`, [loser, emailKey, emailKey]),
    (error: unknown) => (error as { code?: string }).code === '23503');
    await db.query(`INSERT INTO pending_email_registrations
      (account_uid,email,email_key,profile_name,password_hash)
      VALUES ($1,$2,$3,'Test','argon2id-fixture')`, [winner, emailKey, emailKey]);
    const verificationId = randomUUID();
    await db.query(`INSERT INTO registration_verifications
      (id,account_uid,token_hash,expires_at)
      VALUES ($1,$2,$3,now()+interval '15 minutes')`,
    [verificationId, winner, randomBytes(32)]);
    await assert.rejects(db.query(`INSERT INTO registration_verifications
      (id,account_uid,token_hash,expires_at)
      VALUES ($1,$2,$3,now()+interval '15 minutes')`,
    [randomUUID(), winner, Buffer.alloc(16)]),
    (error: unknown) => (error as { code?: string }).code === '23514');
  } finally {
    await db.query('DELETE FROM accounts WHERE uid=ANY($1::text[])', [[firstUid, secondUid]]);
  }
});

test('N-07 OIDC challenge is session-bound, hash-only and one-use shaped', async () => {
  const guest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
    remoteAddress: `2001:db8:${randomUUID().slice(0, 4)}::7` });
  assert.equal(guest.statusCode, 201, guest.body);
  const uid = guest.json<{ account: { uid: string } }>().account.uid;
  try {
    const sessions = await db.query<{ id: string }>('SELECT id FROM sessions WHERE account_uid=$1', [uid]);
    const sessionId = sessions.rows[0]!.id;
    const stateHash = randomBytes(32);
    const nonceHash = randomBytes(32);
    await db.query(`INSERT INTO oidc_login_challenges
      (id,source_session_id,state_hash,nonce_hash,expires_at)
      VALUES ($1,$2,$3,$4,now()+interval '5 minutes')`,
    [randomUUID(), sessionId, stateHash, nonceHash]);
    await assert.rejects(db.query(`INSERT INTO oidc_login_challenges
      (id,source_session_id,state_hash,nonce_hash,expires_at)
      VALUES ($1,$2,$3,$4,now()+interval '5 minutes')`,
    [randomUUID(), sessionId, stateHash, randomBytes(32)]),
    (error: unknown) => (error as { code?: string }).code === '23505');
    const row = await db.query<{ state_hash: Buffer; nonce_hash: Buffer }>(
      'SELECT state_hash,nonce_hash FROM oidc_login_challenges WHERE source_session_id=$1', [sessionId]);
    assert.equal(row.rowCount, 1);
    assert.equal(row.rows[0]!.state_hash.length, 32);
    assert.equal(row.rows[0]!.nonce_hash.length, 32);
  } finally {
    await db.query('DELETE FROM accounts WHERE uid=$1', [uid]);
  }
});
