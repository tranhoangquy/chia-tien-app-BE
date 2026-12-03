import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { deliverRegistrationMailOnce, registrationToken } from '../src/legacy_mail.js';
import { hashToken } from '../src/security.js';

const config = readConfig();
const db = createPool(config);
const key = Buffer.alloc(32, 73); // Local fixture key, never a deployed mail secret.
const app = buildApp(config, db, key);
after(async () => { await app.close(); await db.end(); });

test('N-07 registration verifies email before activating the same Guest UID', async () => {
  const id = randomUUID();
  const email = `n07-register-${id}@example.test`;
  const password = 'Registration fixture password 123!';
  const ip = `2001:db8:${id.slice(0, 4)}:${id.slice(5, 9)}::4`;
  const guest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {}, remoteAddress: ip });
  assert.equal(guest.statusCode, 201, guest.body);
  const source = guest.json<{ account: { uid: string }; session: { accessToken: string } }>();
  const headers = { authorization: `Bearer ${source.session.accessToken}` };
  try {
    const requested = await app.inject({ method: 'POST', url: '/v1/auth/register', headers,
      payload: { email, password, myName: '  Người dùng test  ' }, remoteAddress: ip });
    assert.equal(requested.statusCode, 202, requested.body);
    assert.deepEqual(requested.json(), { status: 'accepted' });
    const before = await app.inject({ method: 'GET', url: '/v1/me', headers });
    assert.equal(before.statusCode, 200, before.body);
    assert.equal(before.json<{ kind: string }>().kind, 'guest');
    const credentials = await db.query('SELECT 1 FROM account_credentials WHERE account_uid=$1',
      [source.account.uid]);
    assert.equal(credentials.rowCount, 0);
    const wrong = await app.inject({ method: 'POST', url: '/v1/auth/register/complete', headers,
      payload: { token: 'wrong' }, remoteAddress: ip });
    assert.equal(wrong.statusCode, 409, wrong.body);
    let delivered: { to: string; token: string } | undefined;
    assert.equal(await deliverRegistrationMailOnce(db, key, async (mail) => {
      delivered = { to: mail.to, token: mail.token };
    }), true);
    assert.equal(delivered?.to, email);
    assert.ok(delivered?.token);
    const completed = await app.inject({ method: 'POST', url: '/v1/auth/register/complete', headers,
      payload: { token: delivered!.token }, remoteAddress: ip });
    assert.equal(completed.statusCode, 200, completed.body);
    const result = completed.json<{ account: { uid: string; kind: string; myName: string };
      session: { accessToken: string } }>();
    assert.equal(result.account.uid, source.account.uid);
    assert.equal(result.account.kind, 'registered');
    assert.equal(result.account.myName, 'Người dùng test');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers })).statusCode, 401);
    const claim = await db.query<{ status: string; verified_at: Date | null }>(
      'SELECT status,verified_at FROM account_email_claims WHERE email_key=$1', [email]);
    assert.equal(claim.rows[0]?.status, 'verified');
    assert.ok(claim.rows[0]?.verified_at);
    const loginGuest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
      remoteAddress: `${ip}1` });
    assert.equal(loginGuest.statusCode, 201);
    const other = loginGuest.json<{ account: { uid: string }; session: { accessToken: string } }>();
    try {
      const duplicate = await app.inject({ method: 'POST', url: '/v1/auth/register',
        headers: { authorization: `Bearer ${other.session.accessToken}` },
        payload: { email: email.toUpperCase(), password, myName: 'Other' },
        remoteAddress: `${ip}1` });
      assert.equal(duplicate.statusCode, 202, duplicate.body);
      assert.deepEqual(duplicate.json(), { status: 'accepted' });
      const pending = await db.query('SELECT 1 FROM pending_email_registrations WHERE account_uid=$1',
        [other.account.uid]);
      assert.equal(pending.rowCount, 0);
    } finally {
      await db.query('DELETE FROM accounts WHERE uid=$1', [other.account.uid]);
    }
  } finally {
    await db.query('DELETE FROM accounts WHERE uid=$1', [source.account.uid]);
  }
});

test('N-07 registration cooldown, token rotation and concurrent consume are safe', async () => {
  const id = randomUUID();
  const email = `n07-rotate-${id}@example.test`;
  const ip = `2001:db8:${id.slice(0, 4)}:${id.slice(5, 9)}::5`;
  const guest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {}, remoteAddress: ip });
  assert.equal(guest.statusCode, 201);
  const source = guest.json<{ account: { uid: string }; session: { accessToken: string } }>();
  const headers = { authorization: `Bearer ${source.session.accessToken}` };
  const request = () => app.inject({ method: 'POST', url: '/v1/auth/register', headers,
    payload: { email, password: 'Rotation password 123!', myName: 'Rotating' }, remoteAddress: ip });
  try {
    assert.equal((await request()).statusCode, 202);
    const first = await db.query<{ id: string }>(
      'SELECT id FROM registration_verifications WHERE account_uid=$1', [source.account.uid]);
    assert.equal(first.rowCount, 1);
    const oldToken = registrationToken(key, first.rows[0]!.id);
    assert.equal((await request()).statusCode, 202, 'cooldown returns the same generic response');
    assert.equal((await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM registration_verifications WHERE account_uid=$1',
      [source.account.uid])).rows[0]!.count, 1);
    await db.query(`UPDATE legacy_email_cooldowns
      SET last_issued_at=now()-interval '60 seconds' WHERE email_key_hash=$1`, [hashToken(email)]);
    assert.equal((await request()).statusCode, 202);
    const current = await db.query<{ id: string }>(
      `SELECT id FROM registration_verifications WHERE account_uid=$1 AND consumed_at IS NULL`,
      [source.account.uid]);
    assert.equal(current.rowCount, 1);
    assert.notEqual(current.rows[0]!.id, first.rows[0]!.id);
    const complete = (token: string) => app.inject({ method: 'POST',
      url: '/v1/auth/register/complete', headers, payload: { token }, remoteAddress: ip });
    assert.equal((await complete(oldToken)).statusCode, 409);
    const newToken = registrationToken(key, current.rows[0]!.id);
    const results = await Promise.all([complete(newToken), complete(newToken)]);
    assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 401]);
    const account = await db.query<{ kind: string }>('SELECT kind FROM accounts WHERE uid=$1',
      [source.account.uid]);
    assert.equal(account.rows[0]!.kind, 'registered');
    const credentials = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM account_credentials WHERE account_uid=$1 AND provider='password'`,
      [source.account.uid]);
    assert.equal(credentials.rows[0]!.count, 1);
  } finally {
    await db.query('DELETE FROM accounts WHERE uid=$1', [source.account.uid]);
  }
});

test('N-07 expired registration token cannot activate or revoke Guest', async () => {
  const id = randomUUID();
  const email = `n07-expired-${id}@example.test`;
  const ip = `2001:db8:${id.slice(0, 4)}:${id.slice(5, 9)}::6`;
  const guest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {}, remoteAddress: ip });
  assert.equal(guest.statusCode, 201);
  const source = guest.json<{ account: { uid: string }; session: { accessToken: string } }>();
  const headers = { authorization: `Bearer ${source.session.accessToken}` };
  try {
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/register', headers,
      payload: { email, password: 'Expired password 123!', myName: 'Waiting' },
      remoteAddress: ip })).statusCode, 202);
    const verification = await db.query<{ id: string }>(
      'SELECT id FROM registration_verifications WHERE account_uid=$1', [source.account.uid]);
    await db.query(`UPDATE registration_verifications SET expires_at=now()-interval '1 second',
      created_at=now()-interval '16 minutes' WHERE id=$1`, [verification.rows[0]!.id]);
    const expired = await app.inject({ method: 'POST', url: '/v1/auth/register/complete', headers,
      payload: { token: registrationToken(key, verification.rows[0]!.id) }, remoteAddress: ip });
    assert.equal(expired.statusCode, 409, expired.body);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers }))
      .json<{ kind: string }>().kind, 'guest');
  } finally {
    await db.query('DELETE FROM accounts WHERE uid=$1', [source.account.uid]);
  }
});
