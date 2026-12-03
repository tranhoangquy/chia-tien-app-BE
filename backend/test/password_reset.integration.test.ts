import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { deliverPasswordResetMailOnce } from '../src/legacy_mail.js';
import { hashToken } from '../src/security.js';
import { registerGuestFixture } from './support/register_fixture.js';

const config = readConfig();
const db = createPool(config);
const key = randomBytes(32);
const app = buildApp(config, db, key);
const ipPrefix = `2001:db8:${randomBytes(2).toString('hex')}`;
const created: string[] = [];
const mailbox: Array<{ to: string; token: string; expiresAt: string }> = [];
const initialPassword = 'Registered initial password 123!';
const nextPassword = 'Registered replacement password 456!';

async function registered() {
  const guest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
    remoteAddress: `${ipPrefix}::1` });
  assert.equal(guest.statusCode, 201, guest.body);
  const uid = guest.json<{ account: { uid: string } }>().account.uid;
  created.push(uid);
  const email = `reset-${randomUUID()}@example.test`;
  const account = await registerGuestFixture(app, db, key,
    guest.json<any>().session.accessToken,
    { email, password: initialPassword, myName: 'Reset account' }, `${ipPrefix}::1`);
  assert.equal(account.statusCode, 200, account.body);
  // Registration and reset intentionally share the 60-second email cooldown.
  // Move only this fake account's test clock to the exact allowed boundary.
  await db.query(`UPDATE legacy_email_cooldowns
    SET last_issued_at=now()-interval '60 seconds' WHERE email_key_hash=$1`, [hashToken(email)]);
  return { uid, email, access: account.json<any>().session.accessToken as string,
    refresh: account.json<any>().session.refreshToken as string };
}

function requestReset(email: string, ip = `${ipPrefix}::2`) {
  return app.inject({ method: 'POST', url: '/v1/auth/password-reset/request',
    payload: { email }, remoteAddress: ip });
}
function completeReset(token: string, password = nextPassword, ip = `${ipPrefix}::3`) {
  return app.inject({ method: 'POST', url: '/v1/auth/password-reset/complete',
    payload: { token, newPassword: password }, remoteAddress: ip });
}
async function deliver() {
  assert.equal(await deliverPasswordResetMailOnce(db, key, async (message) => { mailbox.push(message); }), true);
  return mailbox.at(-1)!.token;
}
async function ageCooldown(email: string) {
  await db.query(`UPDATE legacy_email_cooldowns SET last_issued_at=now()-interval '60 seconds'
    WHERE email_key_hash=$1`, [hashToken(email.toLowerCase())]);
}

test('N-07 active password reset: PostgreSQL, outbox and security', async (suite) => {
  try {
    assert.equal((await app.inject('/health/ready')).statusCode, 200);
    await suite.test('generic request, hash-only token, rotation, expiry, replay, session revocation', async () => {
      const account = await registered();
      const secondLogin = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
        remoteAddress: `${ipPrefix}::4` });
      created.push(secondLogin.json<any>().account.uid);
      const second = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: { authorization: `Bearer ${secondLogin.json<any>().session.accessToken}` },
        payload: { email: account.email, password: initialPassword }, remoteAddress: `${ipPrefix}::4` });
      assert.equal(second.statusCode, 200, second.body);
      const unknown = await requestReset(`unknown-${randomUUID()}@example.test`, `${ipPrefix}::5`);
      const known = await requestReset(account.email, `${ipPrefix}::6`);
      assert.equal(unknown.statusCode, 202);
      assert.deepEqual(unknown.json(), known.json());
      assert.equal(mailbox.length, 0, 'mail worker must run after transaction commit');
      const first = await deliver();
      const stored = await db.query<{ token_hash: Buffer; ttl: string }>(
        `SELECT token_hash,extract(epoch from expires_at-created_at)::text AS ttl
         FROM password_reset_verifications WHERE account_uid=$1`, [account.uid]);
      assert.deepEqual(stored.rows[0]!.token_hash, hashToken(first));
      assert.equal(Number(stored.rows[0]!.ttl), 900);
      const row = await db.query<{ record: string }>(
        `SELECT row_to_json(o)::text AS record FROM password_reset_mail_outbox o
         JOIN password_reset_verifications v ON v.id=o.verification_id WHERE v.account_uid=$1`, [account.uid]);
      assert.equal(row.rows[0]!.record.includes(first), false);
      assert.equal((await requestReset(account.email)).statusCode, 202);
      assert.equal(await deliverPasswordResetMailOnce(db, key, async () => {}), false);
      await ageCooldown(account.email);
      assert.equal((await requestReset(account.email)).statusCode, 202);
      const rotated = await deliver();
      assert.notEqual(rotated, first);
      assert.equal((await completeReset(first)).statusCode, 409);
      await db.query('UPDATE password_reset_verifications SET expires_at=now() WHERE token_hash=$1',
        [hashToken(rotated)]);
      assert.equal((await completeReset(rotated)).statusCode, 409);
      await ageCooldown(account.email);
      assert.equal((await requestReset(account.email)).statusCode, 202);
      const valid = await deliver();
      const outcomes = await Promise.all([
        completeReset(valid, nextPassword, `${ipPrefix}::7`),
        completeReset(valid, nextPassword, `${ipPrefix}::8`),
      ]);
      assert.deepEqual(outcomes.map((item) => item.statusCode).sort(), [204, 409]);
      assert.equal((await completeReset(valid)).statusCode, 409);
      for (const access of [account.access, second.json<any>().session.accessToken]) {
        assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
          headers: { authorization: `Bearer ${access}` } })).statusCode, 401);
      }
      assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/refresh',
        payload: { refreshToken: account.refresh } })).statusCode, 401);
      const oldGuest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
        remoteAddress: `${ipPrefix}::9` });
      created.push(oldGuest.json<any>().account.uid);
      const oldLogin = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: { authorization: `Bearer ${oldGuest.json<any>().session.accessToken}` },
        payload: { email: account.email, password: initialPassword }, remoteAddress: `${ipPrefix}::9` });
      assert.equal(oldLogin.statusCode, 401);
      const freshGuest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
        remoteAddress: `${ipPrefix}::10` });
      created.push(freshGuest.json<any>().account.uid);
      const newLogin = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: { authorization: `Bearer ${freshGuest.json<any>().session.accessToken}` },
        payload: { email: account.email, password: nextPassword }, remoteAddress: `${ipPrefix}::10` });
      assert.equal(newLogin.statusCode, 200, newLogin.body);
      assert.equal(newLogin.json<any>().account.uid, account.uid);
      assert.equal(newLogin.body.includes(nextPassword), false);
    });

    await suite.test('password reset enforces normalized-email and IP limits under concurrency', async () => {
      const email = `shared-${randomUUID()}@example.test`;
      const outcomes = await Promise.all(Array.from({ length: 6 }, (_, i) =>
        app.inject({ method: 'POST',
          url: '/v1/auth/password-reset/request',
          payload: { email: i % 2 ? email.toUpperCase() : email },
          remoteAddress: `${ipPrefix}:11::${i + 1}` })));
      assert.deepEqual(outcomes.map((item) => item.statusCode).sort(), [202, 202, 202, 202, 202, 429]);
      const ip = `${ipPrefix}:12::1`;
      const many = await Promise.all(Array.from({ length: 21 }, (_, i) =>
        app.inject({ method: 'POST',
          url: '/v1/auth/password-reset/request',
          payload: { email: `ip-${i}-${randomUUID()}@example.test` }, remoteAddress: ip })));
      assert.equal(many.filter((item) => item.statusCode === 202).length, 20);
      assert.equal(many.filter((item) => item.statusCode === 429).length, 1);
    });

    await suite.test('unknown/invalid token and rolled-back outbox cannot mutate account', async () => {
      const account = await registered();
      assert.equal((await completeReset('wrong')).statusCode, 409);
      assert.equal((await requestReset(account.email, `${ipPrefix}:13::1`)).statusCode, 202);
      const token = await deliver();
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const id = randomUUID();
        await client.query(`INSERT INTO password_reset_verifications(id,account_uid,token_hash,expires_at)
          VALUES ($1,$2,$3,now()+interval '15 minutes')`, [id, account.uid, hashToken(randomUUID())]);
        await client.query(`INSERT INTO password_reset_mail_outbox(id,verification_id,recipient_email)
          VALUES ($1,$2,$3)`, [randomUUID(), id, account.email]);
        await client.query('ROLLBACK');
      } finally { client.release(); }
      assert.equal(await deliverPasswordResetMailOnce(db, key, async () => {}), false);
      const bad = await completeReset(token, 'short');
      assert.equal(bad.statusCode, 422);
      assert.equal(bad.body.includes(token), false);
      assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
        headers: { authorization: `Bearer ${account.access}` } })).statusCode, 200);
      assert.equal((await completeReset(token)).statusCode, 204);
    });
  } finally {
    for (const uid of created) await db.query('DELETE FROM accounts WHERE uid=$1', [uid]);
    await app.close();
    await db.end();
  }
});
