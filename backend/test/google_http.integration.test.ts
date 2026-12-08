import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, type JsonWebKey } from 'node:crypto';
import { after, test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { createSession, hashPassword, hashToken, makeToken } from '../src/security.js';

const config = readConfig();
const db = createPool(config);
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'local-test-key' } as
  JsonWebKey & { kid: string };
const app = buildApp(config, db, undefined, {
  audiences: new Set(['tripi-local-test']), keys: [key],
});
after(async () => { await app.close(); await db.end(); });

test('removed legacy account migration endpoints are not registered', async () => {
  for (const url of ['/v1/auth/legacy-email/request',
    '/v1/auth/legacy-email/complete', '/v1/auth/legacy-google/complete']) {
    const response = await app.inject({ method: 'POST', url, payload: {} });
    assert.equal(response.statusCode, 404, url);
  }
});

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function idToken(nonce: string, subject: string, email: string, overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT', kid: key.kid })}.${encode({
    iss: 'https://accounts.google.com', aud: 'tripi-local-test', sub: subject,
    email, email_verified: true, nonce, iat: now - 1, exp: now + 300, ...overrides,
  })}`;
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), pair.privateKey).toString('base64url')}`;
}
async function guest() {
  const response = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {} });
  assert.equal(response.statusCode, 201, response.body);
  const data = response.json<{ account: { uid: string }; session: { accessToken: string } }>();
  return { uid: data.account.uid, headers: { authorization: `Bearer ${data.session.accessToken}` } };
}
async function challenge(headers: { authorization: string }) {
  const response = await app.inject({ method: 'POST', url: '/v1/auth/google/challenge', headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  return response.json<{ state: string; nonce: string }>();
}

test('Google challenge fails closed when signing keys are unavailable', async () => {
  const unavailable = buildApp(config, db, undefined, {
    audiences: new Set(['tripi-local-test']), keys: [],
  });
  const source = await guest();
  try {
    const response = await unavailable.inject({ method: 'POST',
      url: '/v1/auth/google/challenge', headers: source.headers });
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(response.json<{ code: string }>().code, 'google_trust_unavailable');
  } finally {
    await unavailable.close();
    await db.query('DELETE FROM accounts WHERE uid=$1', [source.uid]);
  }
});

test('Google challenge allows human 2-step verification time but rejects expiry without switching session', async () => {
  const source = await guest();
  const issued = await challenge(source.headers);
  try {
    const lifetime = await db.query<{ seconds: number }>(
      `SELECT extract(epoch FROM expires_at-created_at)::int AS seconds
       FROM oidc_login_challenges WHERE state_hash=$1`, [hashToken(issued.state)]);
    assert.equal(lifetime.rows[0]?.seconds, 15 * 60);
    await db.query(`UPDATE oidc_login_challenges
      SET created_at=now()-interval '16 minutes', expires_at=now()-interval '1 second'
      WHERE state_hash=$1`, [hashToken(issued.state)]);
    const response = await app.inject({ method: 'POST', url: '/v1/auth/google/complete',
      headers: source.headers, payload: { ...issued,
        idToken: idToken(issued.nonce, `expired-${randomUUID()}`, `expired-${randomUUID()}@example.test`) } });
    assert.equal(response.statusCode, 401, response.body);
    assert.equal(response.json<{ code: string }>().code, 'oidc_challenge_expired');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
      headers: source.headers })).statusCode, 200);
  } finally {
    await db.query('DELETE FROM accounts WHERE uid=$1', [source.uid]);
  }
});

test('Google OIDC HTTP: new signed sub creates one account; replay and invalid token fail', async () => {
  const source = await guest();
  const subject = `google-${randomUUID()}`;
  const email = `${subject}@example.test`;
  try {
    const issued = await challenge(source.headers);
    const bad = await app.inject({ method: 'POST', url: '/v1/auth/google/complete',
      headers: source.headers, payload: { ...issued, idToken: idToken(issued.nonce, subject, email,
        { aud: 'wrong-audience' }) } });
    assert.equal(bad.statusCode, 401, bad.body);
    assert.equal(bad.json<{ code: string }>().code, 'google_token_invalid');
    const signed = idToken(issued.nonce, subject, email);
    const complete = await app.inject({ method: 'POST', url: '/v1/auth/google/complete',
      headers: source.headers, payload: { ...issued, idToken: signed } });
    assert.equal(complete.statusCode, 200, complete.body);
    const googleAccount = complete.json<{ account: { uid: string; hasPassword: boolean };
      session: { accessToken: string } }>();
    const targetUid = googleAccount.account.uid;
    try {
      assert.notEqual(targetUid, source.uid);
      assert.equal(googleAccount.account.hasPassword, false);
      assert.equal('passwordHash' in googleAccount.account, false);
      assert.equal('password' in googleAccount.account, false);
      const googleMe = await app.inject({ method: 'GET', url: '/v1/me',
        headers: { authorization: `Bearer ${googleAccount.session.accessToken}` } });
      assert.equal(googleMe.statusCode, 200, googleMe.body);
      assert.equal(googleMe.json<{ hasPassword: boolean }>().hasPassword, false);
      const passwordAttempt = await app.inject({ method: 'PUT', url: '/v1/auth/password',
        headers: { authorization: `Bearer ${googleAccount.session.accessToken}` },
        payload: { currentPassword: 'Not a password 123!',
          newPassword: 'New password 456!' } });
      assert.equal(passwordAttempt.statusCode, 401, passwordAttempt.body);
      assert.equal(passwordAttempt.json<{ code: string }>().code, 'invalid_credentials');
      const passwordRows = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM account_credentials
          WHERE account_uid=$1 AND provider='password'`, [targetUid]);
      assert.equal(passwordRows.rows[0]?.count, 0);
      const mapped = await db.query<{ account_uid: string }>(
        "SELECT account_uid FROM account_credentials WHERE provider='google' AND provider_subject=$1",
        [subject]);
      assert.equal(mapped.rows[0]?.account_uid, targetUid);
      assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
        headers: source.headers })).statusCode, 401);
      assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/google/complete',
        headers: source.headers, payload: { ...issued, idToken: signed } })).statusCode, 401);
    } finally {
      await db.query('DELETE FROM accounts WHERE uid=$1', [targetUid]);
    }
  } finally {
    await db.query('DELETE FROM accounts WHERE uid=$1', [source.uid]);
  }
});

test('Google OIDC HTTP: email collision never merges or creates another account', async () => {
  const source = await guest();
  const email = `collision-${randomUUID()}@example.test`;
  const targetUid = `fixture-${randomUUID()}`;
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [targetUid, email]);
  try {
    const issued = await challenge(source.headers);
    const response = await app.inject({ method: 'POST', url: '/v1/auth/google/complete',
      headers: source.headers, payload: { ...issued,
        idToken: idToken(issued.nonce, `unlinked-${randomUUID()}`, email) } });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json<{ code: string }>().code, 'google_account_link_required');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
      headers: source.headers })).statusCode, 200);
    const count = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM accounts WHERE email_key=$1', [email]);
    assert.equal(count.rows[0]?.count, 1);
  } finally {
    await db.query('DELETE FROM accounts WHERE uid IN ($1,$2)', [source.uid, targetUid]);
  }
});

test('Google OIDC HTTP: linking needs target session and never steals another subject', async () => {
  const ownerUid = `owner-${randomUUID()}`;
  const otherUid = `other-${randomUUID()}`;
  const ownerEmail = `${ownerUid}@example.test`;
  const otherEmail = `${otherUid}@example.test`;
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [ownerUid, ownerEmail]);
  await db.query(`INSERT INTO account_credentials(account_uid,provider,password_hash)
    VALUES ($1,'password',$2)`, [ownerUid, await hashPassword('Owner password 123!')]);
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [otherUid, otherEmail]);
  const ownerClient = await db.connect();
  const otherClient = await db.connect();
  let ownerToken = '';
  let otherToken = '';
  try {
    ownerToken = (await createSession(ownerClient, ownerUid)).accessToken;
    otherToken = (await createSession(otherClient, otherUid)).accessToken;
    const ownerHeaders = { authorization: `Bearer ${ownerToken}` };
    const otherHeaders = { authorization: `Bearer ${otherToken}` };
    const subject = `linked-${randomUUID()}`;
    const issued = await challenge(ownerHeaders);
    const linked = await app.inject({ method: 'POST', url: '/v1/auth/google/link/complete',
      headers: ownerHeaders, payload: { ...issued, idToken: idToken(issued.nonce, subject, ownerEmail) } });
    assert.equal(linked.statusCode, 200, linked.body);
    const mapped = await db.query<{ account_uid: string }>(
      "SELECT account_uid FROM account_credentials WHERE provider='google' AND provider_subject=$1",
      [subject]);
    assert.equal(mapped.rows[0]?.account_uid, ownerUid);
    const ownerMe = await app.inject({ method: 'GET', url: '/v1/me', headers: ownerHeaders });
    assert.equal(ownerMe.statusCode, 200, ownerMe.body);
    assert.equal(ownerMe.json<{ hasPassword: boolean }>().hasPassword, true);
    const second = await challenge(otherHeaders);
    const denied = await app.inject({ method: 'POST', url: '/v1/auth/google/link/complete',
      headers: otherHeaders, payload: { ...second, idToken: idToken(second.nonce, subject, otherEmail) } });
    assert.equal(denied.statusCode, 409, denied.body);
    assert.equal(denied.json<{ code: string }>().code, 'google_identity_already_linked');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: otherHeaders })).statusCode, 200);
    const unchanged = await db.query<{ account_uid: string }>(
      "SELECT account_uid FROM account_credentials WHERE provider='google' AND provider_subject=$1",
      [subject]);
    assert.equal(unchanged.rows[0]?.account_uid, ownerUid);
  } finally {
    ownerClient.release();
    otherClient.release();
    await db.query('DELETE FROM accounts WHERE uid IN ($1,$2)', [ownerUid, otherUid]);
  }
});

test('Google OIDC HTTP: linked sub logs into same UID; Guest business data cannot bypass transfer', async () => {
  const ownerUid = `owner-${randomUUID()}`;
  const email = `${ownerUid}@example.test`;
  const subject = `linked-${randomUUID()}`;
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [ownerUid, email]);
  await db.query(`INSERT INTO account_credentials(account_uid,provider,provider_subject)
    VALUES ($1,'google',$2)`, [ownerUid, subject]);
  await db.query(`INSERT INTO account_credentials(account_uid,provider,password_hash)
    VALUES ($1,'password',$2)`, [ownerUid, await hashPassword('Linked password 123!')]);
  const cleanGuest = await guest();
  const dataGuest = await guest();
  let groupId: string | undefined;
  try {
    const cleanChallenge = await challenge(cleanGuest.headers);
    const login = await app.inject({ method: 'POST', url: '/v1/auth/google/complete',
      headers: cleanGuest.headers, payload: { ...cleanChallenge,
        idToken: idToken(cleanChallenge.nonce, subject, email) } });
    assert.equal(login.statusCode, 200, login.body);
    const linkedAccount = login.json<{ account: { uid: string; hasPassword: boolean } }>().account;
    assert.equal(linkedAccount.uid, ownerUid);
    assert.equal(linkedAccount.hasPassword, true);
    const created = await app.inject({ method: 'POST', url: '/v1/groups',
      headers: { ...dataGuest.headers, 'idempotency-key': randomUUID() },
      payload: { name: 'OIDC transfer guard', icon: '', firstMemberName: 'Guest' } });
    assert.equal(created.statusCode, 201, created.body);
    groupId = created.json<{ group: { id: string } }>().group.id;
    const before = await db.query<{ creator_uid: string }>('SELECT creator_uid FROM groups WHERE id=$1', [groupId]);
    const dataChallenge = await challenge(dataGuest.headers);
    const blocked = await app.inject({ method: 'POST', url: '/v1/auth/google/complete',
      headers: dataGuest.headers, payload: { ...dataChallenge,
        idToken: idToken(dataChallenge.nonce, subject, email) } });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json<{ code: string }>().code, 'guest_transfer_required');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
      headers: dataGuest.headers })).statusCode, 200);
    const afterState = await db.query<{ creator_uid: string }>('SELECT creator_uid FROM groups WHERE id=$1', [groupId]);
    assert.equal(afterState.rows[0]?.creator_uid, before.rows[0]?.creator_uid);
  } finally {
    if (groupId) await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    await db.query('DELETE FROM accounts WHERE uid IN ($1,$2,$3)',
      [ownerUid, cleanGuest.uid, dataGuest.uid]);
  }
});

test('Google OIDC HTTP: concurrent first login for one subject creates one account', async () => {
  const first = await guest();
  const second = await guest();
  const subject = `race-${randomUUID()}`;
  const email = `${subject}@example.test`;
  let targetUid: string | undefined;
  try {
    const [one, two] = await Promise.all([challenge(first.headers), challenge(second.headers)]);
    const responses = await Promise.all([
      app.inject({ method: 'POST', url: '/v1/auth/google/complete', headers: first.headers,
        payload: { ...one, idToken: idToken(one.nonce, subject, email) } }),
      app.inject({ method: 'POST', url: '/v1/auth/google/complete', headers: second.headers,
        payload: { ...two, idToken: idToken(two.nonce, subject, email) } }),
    ]);
    assert.deepEqual(responses.map((response) => response.statusCode), [200, 200],
      responses.map((response) => response.body).join('\n'));
    const uids = responses.map((response) => response.json<{ account: { uid: string } }>().account.uid);
    assert.equal(uids[0], uids[1]);
    targetUid = uids[0];
    const mapping = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM account_credentials WHERE provider='google' AND provider_subject=$1",
      [subject]);
    assert.equal(mapping.rows[0]?.count, 1);
    const accounts = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM accounts WHERE email_key=$1', [email]);
    assert.equal(accounts.rows[0]?.count, 1);
  } finally {
    if (targetUid) await db.query('DELETE FROM accounts WHERE uid=$1', [targetUid]);
    await db.query('DELETE FROM accounts WHERE uid IN ($1,$2)', [first.uid, second.uid]);
  }
});

test('Google trusted transfer uses shared mutation and fresh Google recovery proof', async () => {
  const source = await guest();
  const other = await guest();
  const targetUid = `target-${randomUUID()}`;
  const email = `${targetUid}@example.test`;
  const subject = `transfer-${randomUUID()}`;
  const wrongUid = `wrong-${randomUUID()}`;
  const wrongEmail = `${wrongUid}@example.test`;
  const wrongSubject = `wrong-${randomUUID()}`;
  const key = makeToken();
  let groupId: string | undefined;
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [targetUid, email]);
  await db.query(`INSERT INTO account_credentials(account_uid,provider,provider_subject)
    VALUES ($1,'google',$2)`, [targetUid, subject]);
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [wrongUid, wrongEmail]);
  await db.query(`INSERT INTO account_credentials(account_uid,provider,provider_subject)
    VALUES ($1,'google',$2)`, [wrongUid, wrongSubject]);
  try {
    const created = await app.inject({ method: 'POST', url: '/v1/groups',
      headers: { ...source.headers, 'idempotency-key': randomUUID() },
      payload: { name: 'Google transfer fixture', icon: '', firstMemberName: 'Guest' } });
    assert.equal(created.statusCode, 201, created.body);
    groupId = created.json<{ group: { id: string } }>().group.id;
    const before = await db.query<{ accounting_revision: string }>(
      'SELECT accounting_revision FROM groups WHERE id=$1', [groupId]);
    const start = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer/challenge',
      headers: source.headers, payload: { transferKey: key } });
    assert.equal(start.statusCode, 200, start.body);
    const proof = start.json<{ state: string; nonce: string }>();
    const signed = idToken(proof.nonce, subject, email);
    const wrongSession = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer',
      headers: other.headers, payload: { ...proof, transferKey: key, idToken: signed } });
    assert.equal(wrongSession.statusCode, 401, wrongSession.body);
    const moved = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer',
      headers: source.headers, payload: { ...proof, transferKey: key, idToken: signed } });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal(moved.json<{ account: { uid: string; hasPassword: boolean } }>().account
      .hasPassword, false);
    assert.equal(moved.json<{ account: { uid: string } }>().account.uid, targetUid);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: source.headers })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/google/transfer',
      headers: source.headers, payload: { ...proof, transferKey: key, idToken: signed } })).statusCode, 401);
    const owner = await db.query<{ creator_uid: string; accounting_revision: string }>(
      'SELECT creator_uid,accounting_revision FROM groups WHERE id=$1', [groupId]);
    assert.equal(owner.rows[0]?.creator_uid, targetUid);
    assert.equal(owner.rows[0]?.accounting_revision, before.rows[0]?.accounting_revision);
    const recoverStart = await app.inject({ method: 'POST',
      url: '/v1/auth/google/transfer/recover/challenge', payload: { sourceUid: source.uid, transferKey: key } });
    assert.equal(recoverStart.statusCode, 200, recoverStart.body);
    const recovery = recoverStart.json<{ state: string; nonce: string }>();
    const wrongKey = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer/recover',
      payload: { sourceUid: source.uid, transferKey: makeToken(), ...recovery,
        idToken: idToken(recovery.nonce, subject, email) } });
    assert.equal(wrongKey.statusCode, 401, wrongKey.body);
    const wrongIdentity = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer/recover',
      payload: { sourceUid: source.uid, transferKey: key, ...recovery,
        idToken: idToken(recovery.nonce, wrongSubject, wrongEmail) } });
    assert.equal(wrongIdentity.statusCode, 401, wrongIdentity.body);
    assert.equal(wrongIdentity.json<{ code: string }>().code, 'google_target_mismatch');
    const recovered = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer/recover',
      payload: { sourceUid: source.uid, transferKey: key, ...recovery,
        idToken: idToken(recovery.nonce, subject, email) } });
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.equal(recovered.json<{ account: { hasPassword: boolean } }>().account.hasPassword, false);
    assert.equal(recovered.json<{ account: { uid: string } }>().account.uid, targetUid);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/google/transfer/recover',
      payload: { sourceUid: source.uid, transferKey: key, ...recovery,
        idToken: idToken(recovery.nonce, subject, email) } })).statusCode, 401);
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1',
      [source.uid])).rowCount, 1);
  } finally {
    if (groupId) await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    await db.query('DELETE FROM account_transfers WHERE source_uid=$1', [source.uid]);
    await db.query('DELETE FROM accounts WHERE uid IN ($1,$2,$3,$4)',
      [source.uid, other.uid, targetUid, wrongUid]);
  }
});

test('Google trusted transfer overlap and expired proof cause zero mutation', async () => {
  const source = await guest();
  const targetUid = `target-${randomUUID()}`;
  const email = `${targetUid}@example.test`;
  const subject = `overlap-${randomUUID()}`;
  const key = makeToken();
  let groupId: string | undefined;
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [targetUid, email]);
  await db.query(`INSERT INTO account_credentials(account_uid,provider,provider_subject)
    VALUES ($1,'google',$2)`, [targetUid, subject]);
  try {
    const created = await app.inject({ method: 'POST', url: '/v1/groups',
      headers: { ...source.headers, 'idempotency-key': randomUUID() },
      payload: { name: 'Overlap fixture', icon: '', firstMemberName: 'Guest' } });
    assert.equal(created.statusCode, 201, created.body);
    groupId = created.json<{ group: { id: string } }>().group.id;
    await db.query(`INSERT INTO group_memberships(account_uid,group_id,source,member_id)
      VALUES ($1,$2,'invite',NULL)`, [targetUid, groupId]);
    const start = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer/challenge',
      headers: source.headers, payload: { transferKey: key } });
    assert.equal(start.statusCode, 200, start.body);
    const proof = start.json<{ state: string; nonce: string }>();
    const payload = { ...proof, transferKey: key, idToken: idToken(proof.nonce, subject, email) };
    const before = await db.query<{ creator_uid: string; accounting_revision: string }>(
      'SELECT creator_uid,accounting_revision FROM groups WHERE id=$1', [groupId]);
    const denied = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer',
      headers: source.headers, payload });
    assert.equal(denied.statusCode, 409, denied.body);
    assert.equal(denied.json<{ code: string }>().code, 'same-group-accounting-conflict');
    assert.deepEqual((await db.query('SELECT creator_uid,accounting_revision FROM groups WHERE id=$1',
      [groupId])).rows, before.rows);
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1',
      [source.uid])).rowCount, 0);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: source.headers })).statusCode, 200);
    // Expire only this synthetic challenge, retaining the schema's created_at bound.
    await db.query(`UPDATE google_transfer_challenges SET created_at=now()-interval '6 minutes',
      expires_at=now()-interval '1 minute' WHERE source_session_id=
      (SELECT id FROM sessions WHERE account_uid=$1 AND revoked_at IS NULL LIMIT 1)`, [source.uid]);
    const expired = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer',
      headers: source.headers, payload });
    assert.equal(expired.statusCode, 401, expired.body);
  } finally {
    if (groupId) await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    await db.query('DELETE FROM accounts WHERE uid IN ($1,$2)', [source.uid, targetUid]);
  }
});

test('Google trusted transfer concurrent attempts commit exactly once', async () => {
  const source = await guest();
  const targetUid = `target-${randomUUID()}`;
  const email = `${targetUid}@example.test`;
  const subject = `race-transfer-${randomUUID()}`;
  const key = makeToken();
  let groupId: string | undefined;
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [targetUid, email]);
  await db.query(`INSERT INTO account_credentials(account_uid,provider,provider_subject)
    VALUES ($1,'google',$2)`, [targetUid, subject]);
  try {
    const created = await app.inject({ method: 'POST', url: '/v1/groups',
      headers: { ...source.headers, 'idempotency-key': randomUUID() },
      payload: { name: 'Concurrent Google transfer', icon: '', firstMemberName: 'Guest' } });
    assert.equal(created.statusCode, 201, created.body);
    groupId = created.json<{ group: { id: string } }>().group.id;
    const starts = await Promise.all([0, 1].map(() => app.inject({ method: 'POST',
      url: '/v1/auth/google/transfer/challenge', headers: source.headers,
      payload: { transferKey: key } })));
    assert.deepEqual(starts.map((response) => response.statusCode), [200, 200]);
    const requests = starts.map((response) => {
      const proof = response.json<{ state: string; nonce: string }>();
      return app.inject({ method: 'POST', url: '/v1/auth/google/transfer', headers: source.headers,
        payload: { ...proof, transferKey: key, idToken: idToken(proof.nonce, subject, email) } });
    });
    const results = await Promise.all(requests);
    assert.equal(results.filter((result) => result.statusCode === 200).length, 1,
      results.map((result) => result.body).join('\n'));
    assert.equal(results.filter((result) => result.statusCode !== 200).length, 1);
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1',
      [source.uid])).rowCount, 1);
    const owner = await db.query<{ creator_uid: string }>('SELECT creator_uid FROM groups WHERE id=$1', [groupId]);
    assert.equal(owner.rows[0]?.creator_uid, targetUid);
  } finally {
    if (groupId) await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    await db.query('DELETE FROM account_transfers WHERE source_uid=$1', [source.uid]);
    await db.query('DELETE FROM accounts WHERE uid IN ($1,$2)', [source.uid, targetUid]);
  }
});

test('Google trusted transfer cannot resurrect a logged-out Guest session', async () => {
  const source = await guest();
  const targetUid = `target-${randomUUID()}`;
  const email = `${targetUid}@example.test`;
  const subject = `logout-${randomUUID()}`;
  const key = makeToken();
  await db.query("INSERT INTO accounts(uid,kind,email,email_key) VALUES ($1,'registered',$2,$2)",
    [targetUid, email]);
  await db.query(`INSERT INTO account_credentials(account_uid,provider,provider_subject)
    VALUES ($1,'google',$2)`, [targetUid, subject]);
  try {
    const start = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer/challenge',
      headers: source.headers, payload: { transferKey: key } });
    assert.equal(start.statusCode, 200, start.body);
    const proof = start.json<{ state: string; nonce: string }>();
    const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout',
      headers: source.headers });
    assert.equal(logout.statusCode, 204, logout.body);
    const denied = await app.inject({ method: 'POST', url: '/v1/auth/google/transfer',
      headers: source.headers, payload: { ...proof, transferKey: key,
        idToken: idToken(proof.nonce, subject, email) } });
    assert.equal(denied.statusCode, 401, denied.body);
    assert.equal((await db.query('SELECT 1 FROM account_transfers WHERE source_uid=$1',
      [source.uid])).rowCount, 0);
  } finally {
    await db.query('DELETE FROM accounts WHERE uid IN ($1,$2)', [source.uid, targetUid]);
  }
});
