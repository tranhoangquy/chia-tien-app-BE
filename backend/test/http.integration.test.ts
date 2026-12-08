import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { currentMemberId, guestOwnedGroupCount, mayDeleteGroup, mayReadGroup,
  validInviteGroupId, type Actor } from '../src/authorization.js';
import { readConfig } from '../src/config.js';
import { createPool, isReady, transaction } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { hashToken } from '../src/security.js';
import { registerGuestFixture, registrationTestMailKey } from './support/register_fixture.js';

type Account = { uid: string; kind: string; email: string | null; myName: string | null;
  hasPassword: boolean };
type Tokens = { accessToken: string; refreshToken: string; expiresAt: string };
type AuthResult = { account: Account; session: Tokens };
const config = readConfig();
const db = createPool(config);
const app: FastifyInstance = buildApp(config, db, registrationTestMailKey);
const unique = randomUUID();
const defaultGuestIp = `2001:db8:${unique.slice(0, 4)}:${unique.slice(5, 9)}::1`;
const alternateGuestIp = `2001:db8:${unique.slice(0, 4)}:${unique.slice(5, 9)}::2`;
const email = `n01-${unique}@example.test`;
const password = 'N01 password correct 123!';
const replacementPassword = 'N01 replacement correct 456!';
const createdAccounts = new Set<string>();
const createdGroups = new Set<string>();

async function guest(remoteAddress = defaultGuestIp): Promise<AuthResult> {
  const response = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
    remoteAddress });
  assert.equal(response.statusCode, 201, response.body);
  const result = response.json<AuthResult>();
  createdAccounts.add(result.account.uid);
  assert.equal(result.account.kind, 'guest');
  assert.equal(result.account.hasPassword, false);
  assert.equal(result.session.accessToken.length >= 40, true);
  return result;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function expectError(response: { statusCode: number; json: <T>() => T }, status: number, code: string): void {
  assert.equal(response.statusCode, status);
  const body = response.json<{ code: string; message: string; requestId: string }>();
  assert.equal(body.code, code);
  assert.equal(typeof body.message, 'string');
  assert.equal(typeof body.requestId, 'string');
  assert.equal('stack' in body, false);
}

test('N-01 HTTP auth, PostgreSQL and security integration', async (suite) => {
  await app.ready();
  try {
    await suite.test('health readiness, role and missing schema', async () => {
      const live = await app.inject('/health/live');
      assert.equal(live.statusCode, 200);
      const ready = await app.inject('/health/ready');
      assert.equal(ready.statusCode, 200);
      assert.equal(ready.json().migrationVersion, 11);
      assert.equal(await isReady(db), true);
      const role = await db.query<{ rolsuper: boolean }>(
        'SELECT rolsuper FROM pg_roles WHERE rolname=current_user',
      );
      assert.equal(role.rows[0]?.rolsuper, false);
      const adminUser = process.env.TRIPI_MIGRATION_ADMIN_USER;
      if (adminUser) {
        const adminRole = await db.query<{ rolsuper: boolean }>(
          'SELECT rolsuper FROM pg_roles WHERE rolname=$1', [adminUser],
        );
        if (adminRole.rows[0]?.rolsuper) {
          const privileged = createPool({ ...config, pgUser: adminUser,
            pgPassword: process.env.TRIPI_MIGRATION_PASSWORD });
          try {
            const privilegedApp = buildApp(config, privileged);
            assert.equal((await privilegedApp.inject('/health/live')).statusCode, 200);
            assert.equal((await privilegedApp.inject('/health/ready')).statusCode, 503);
            expectError(await privilegedApp.inject({ method: 'POST', url: '/v1/auth/guest' }),
              503, 'backend_not_ready');
            await privilegedApp.close();
          } finally { await privileged.end(); }
        }
      }
      const unavailable = createPool({ ...config, pgPort: 1 });
      try {
        const offlineApp = buildApp(config, unavailable);
        const offlineLive = await offlineApp.inject('/health/live');
        const offlineReady = await offlineApp.inject('/health/ready');
        assert.equal(offlineLive.statusCode, 200);
        assert.equal(offlineReady.statusCode, 503);
        const offlineAuth = await offlineApp.inject({ method: 'POST', url: '/v1/auth/guest', payload: {} });
        expectError(offlineAuth, 503, 'backend_not_ready');
        await offlineApp.close();
      } finally { await unavailable.end(); }
    });

    await suite.test('concurrent guest bootstrap creates distinct accounts and sessions', async () => {
      const [a, b] = await Promise.all([guest(alternateGuestIp), guest(alternateGuestIp)]);
      assert.notEqual(a.account.uid, b.account.uid);
      assert.notEqual(a.session.accessToken, b.session.accessToken);
      assert.notEqual(a.session.refreshToken, b.session.refreshToken);
      const emptyBody = await app.inject({ method: 'POST', url: '/v1/auth/guest',
        remoteAddress: alternateGuestIp });
      assert.equal(emptyBody.statusCode, 201, emptyBody.body);
      assert.equal(emptyBody.headers['cache-control'], 'no-store');
      assert.equal(emptyBody.headers['x-content-type-options'], 'nosniff');
      assert.equal(emptyBody.headers['referrer-policy'], 'no-referrer');
      assert.equal(emptyBody.headers['x-frame-options'], 'DENY');
      createdAccounts.add(emptyBody.json<AuthResult>().account.uid);
      const forged = await app.inject({ method: 'POST', url: '/v1/auth/guest',
        payload: { uid: 'forged' }, remoteAddress: alternateGuestIp });
      expectError(forged, 422, 'invalid_request');
    });

    await suite.test('guest registration preserves UID; profile, duplicate email, old session', async () => {
      const first = await guest();
      const patch = await app.inject({ method: 'PATCH', url: '/v1/me', headers: bearer(first.session.accessToken),
        payload: { myName: '  Guest Test  ' } });
      assert.equal(patch.statusCode, 200);
      assert.equal(patch.json<Account>().myName, 'Guest Test');
      assert.equal(patch.json<Account>().hasPassword, false);
      const register = await registerGuestFixture(app, db, registrationTestMailKey,
        first.session.accessToken, { email, password, myName: 'Registered Test' });
      assert.equal(register.statusCode, 200, register.body);
      const registered = register.json<AuthResult>();
      assert.equal(registered.account.uid, first.account.uid);
      assert.equal(registered.account.kind, 'registered');
      assert.equal(registered.account.hasPassword, true);
      assert.equal('passwordHash' in registered.account, false);
      assert.equal('password' in registered.account, false);
      const credential = await db.query<{ password_hash: string }>(
        `SELECT password_hash FROM account_credentials WHERE account_uid=$1 AND provider='password'`,
        [first.account.uid],
      );
      assert.match(credential.rows[0]?.password_hash ?? '', /^\$argon2id\$v=19\$m=19456,p=1,t=2\$/);
      assert.notEqual(credential.rows[0]?.password_hash, password);
      expectError(await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(first.session.accessToken) }),
        401, 'unauthorized');
      const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(registered.session.accessToken) });
      assert.equal(me.json<Account>().myName, 'Registered Test');
      assert.equal(me.json<Account>().hasPassword, true);
      const registeredPatch = await app.inject({ method: 'PATCH', url: '/v1/me',
        headers: bearer(registered.session.accessToken), payload: { myName: 'Registered Test' } });
      assert.equal(registeredPatch.statusCode, 200, registeredPatch.body);
      assert.equal(registeredPatch.json<Account>().hasPassword, true);
      const second = await guest();
      const duplicate = await app.inject({ method: 'POST', url: '/v1/auth/register',
        headers: bearer(second.session.accessToken), payload: { email: email.toUpperCase(), password, myName: 'Second' } });
      assert.equal(duplicate.statusCode, 202, duplicate.body);
      assert.deepEqual(duplicate.json(), { status: 'accepted' });
      assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
        headers: bearer(second.session.accessToken) })).json<Account>().kind, 'guest');
    });

    await suite.test('wrong password before business-data guard; no-data login', async () => {
      const source = await guest();
      const wrong = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: bearer(source.session.accessToken), payload: { email, password: 'wrong password' } });
      expectError(wrong, 401, 'invalid_credentials');
      assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
        headers: bearer(source.session.accessToken) })).json<Account>().uid, source.account.uid);
      const login = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: bearer(source.session.accessToken), payload: { email, password } });
      assert.equal(login.statusCode, 200, login.body);
      assert.notEqual(login.json<AuthResult>().account.uid, source.account.uid);
      assert.equal(login.json<AuthResult>().account.hasPassword, true);
      expectError(await app.inject({ method: 'GET', url: '/v1/me',
        headers: bearer(source.session.accessToken) }), 401, 'unauthorized');
    });

    await suite.test('guest with owned group remains intact after wrong and valid target credentials', async () => {
      const source = await guest();
      const groupId = `n01-group-${randomUUID()}`;
      createdGroups.add(groupId);
      await transaction(db, async (client) => {
        await client.query('INSERT INTO groups (id,name,creator_uid) VALUES ($1,$2,$3)',
          [groupId, 'N01 test', source.account.uid]);
        await client.query('INSERT INTO member_identities (group_id,member_id) VALUES ($1,$2)', [groupId, 'creator']);
        await client.query(`INSERT INTO active_members (group_id,member_id,name,normalized_name,account_uid)
          VALUES ($1,'creator','Creator','creator',$2)`, [groupId, source.account.uid]);
        await client.query(`INSERT INTO group_memberships (account_uid,group_id,source,member_id)
          VALUES ($1,$2,'creator','creator')`, [source.account.uid, groupId]);
        await client.query('INSERT INTO guest_group_slots (account_uid,slot_no,group_id) VALUES ($1,0,$2)',
          [source.account.uid, groupId]);
      });
      const wrong = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: bearer(source.session.accessToken), payload: { email, password: 'invalid' } });
      expectError(wrong, 401, 'invalid_credentials');
      const blocked = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: bearer(source.session.accessToken), payload: { email, password } });
      expectError(blocked, 503, 'guest-transfer-unavailable');
      assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
        headers: bearer(source.session.accessToken) })).json<Account>().uid, source.account.uid);
      const actor: Actor = { uid: source.account.uid, kind: 'guest', sessionId: 'not-used' };
      assert.equal(await mayReadGroup(db, actor, groupId), true);
      assert.equal(await mayDeleteGroup(db, actor, groupId), true);
      assert.equal(await currentMemberId(db, actor, groupId), 'creator');
      assert.equal(await guestOwnedGroupCount(db, actor), 1);
      const membership = await db.query('SELECT member_id FROM group_memberships WHERE account_uid=$1 AND group_id=$2',
        [source.account.uid, groupId]);
      assert.equal(membership.rows[0]?.member_id, 'creator');

      const other = await guest();
      await db.query(`INSERT INTO group_memberships (account_uid,group_id,source,member_id)
        VALUES ($1,$2,'invite',NULL)`, [other.account.uid, groupId]);
      const otherActor: Actor = { uid: other.account.uid, kind: 'guest', sessionId: 'not-used' };
      assert.equal(await mayReadGroup(db, otherActor, groupId), true);
      assert.equal(await mayDeleteGroup(db, otherActor, groupId), false);
      assert.equal(await currentMemberId(db, otherActor, groupId), null);
      assert.equal(await guestOwnedGroupCount(db, otherActor), 0);
      assert.equal(await validInviteGroupId(db, 'INVALID!'), null);
      assert.equal(await validInviteGroupId(db, '12345678'), null);
      // Removing a linked active Member must not remove access or rewrite PAID history.
      await transaction(db, async (client) => {
        await client.query(`INSERT INTO member_identities (group_id,member_id) VALUES ($1,'other')`, [groupId]);
        await client.query(`INSERT INTO settlements (group_id,id,from_member_id,to_member_id,amount,status,paid_at)
          VALUES ($1,'paid-history','creator','other',100,'paid',now())`, [groupId]);
        await client.query(`UPDATE group_memberships SET member_id=NULL WHERE account_uid=$1 AND group_id=$2`,
          [source.account.uid, groupId]);
        await client.query(`DELETE FROM active_members WHERE group_id=$1 AND member_id='creator'`, [groupId]);
      });
      assert.equal(await mayReadGroup(db, actor, groupId), true);
      assert.equal(await currentMemberId(db, actor, groupId), null);
      const paid = await db.query('SELECT amount,status FROM settlements WHERE group_id=$1 AND id=$2',
        [groupId, 'paid-history']);
      assert.equal(paid.rows[0]?.amount, '100');
      assert.equal(paid.rows[0]?.status, 'paid');
    });

    await suite.test('refresh single-use under concurrency; logout revokes access and refresh', async () => {
      const source = await guest();
      const refresh = () => app.inject({ method: 'POST', url: '/v1/auth/refresh',
        payload: { refreshToken: source.session.refreshToken } });
      const results = await Promise.all([refresh(), refresh()]);
      assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 401]);
      const rotated = results.find((result) => result.statusCode === 200)?.json<Tokens>();
      assert.ok(rotated);
      expectError(await refresh(), 401, 'unauthorized');
      expectError(await app.inject({ method: 'GET', url: '/v1/me',
        headers: bearer(source.session.accessToken) }), 401, 'unauthorized');
      const stored = await db.query<{ access_hash: Buffer; rotation: string }>(
        'SELECT access_hash,rotation FROM sessions WHERE account_uid=$1', [source.account.uid]);
      assert.equal(stored.rows[0]?.rotation, '1');
      assert.deepEqual(stored.rows[0]?.access_hash, hashToken(rotated.accessToken));
      const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout',
        headers: bearer(rotated.accessToken) });
      assert.equal(logout.statusCode, 204);
      expectError(await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(rotated.accessToken) }),
        401, 'unauthorized');
      expectError(await app.inject({ method: 'POST', url: '/v1/auth/refresh',
        payload: { refreshToken: rotated.refreshToken } }), 401, 'unauthorized');
    });

    await suite.test('expired access token is rejected without losing refresh state', async () => {
      const source = await guest();
      await db.query(`UPDATE sessions SET issued_at=now()-interval '2 hours',
        expires_at=now()-interval '1 hour' WHERE account_uid=$1`, [source.account.uid]);
      expectError(await app.inject({ method: 'GET', url: '/v1/me',
        headers: bearer(source.session.accessToken) }), 401, 'unauthorized');
      const refreshed = await app.inject({ method: 'POST', url: '/v1/auth/refresh',
        payload: { refreshToken: source.session.refreshToken } });
      assert.equal(refreshed.statusCode, 200, refreshed.body);
    });

    await suite.test('password change requires current secret and revokes other sessions', async () => {
      const sourceA = await guest();
      const sourceB = await guest();
      const loginA = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: bearer(sourceA.session.accessToken), payload: { email, password }, remoteAddress: '192.0.2.31' });
      const loginB = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: bearer(sourceB.session.accessToken), payload: { email, password }, remoteAddress: '192.0.2.31' });
      assert.equal(loginA.statusCode, 200);
      assert.equal(loginB.statusCode, 200);
      const tokenA = loginA.json<AuthResult>().session.accessToken;
      const tokenB = loginB.json<AuthResult>().session.accessToken;
      const wrong = await app.inject({ method: 'PUT', url: '/v1/auth/password', headers: bearer(tokenA),
        payload: { currentPassword: 'wrong', newPassword: replacementPassword } });
      expectError(wrong, 401, 'invalid_credentials');
      const changed = await app.inject({ method: 'PUT', url: '/v1/auth/password', headers: bearer(tokenA),
        payload: { currentPassword: password, newPassword: replacementPassword } });
      assert.equal(changed.statusCode, 204, changed.body);
      assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(tokenA) })).statusCode, 200);
      expectError(await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(tokenB) }), 401, 'unauthorized');
      const newGuest = await guest();
      const oldLogin = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: bearer(newGuest.session.accessToken), payload: { email, password }, remoteAddress: '192.0.2.31' });
      expectError(oldLogin, 401, 'invalid_credentials');
      const newLogin = await app.inject({ method: 'POST', url: '/v1/auth/login',
        headers: bearer(newGuest.session.accessToken), payload: { email, password: replacementPassword }, remoteAddress: '192.0.2.31' });
      assert.equal(newLogin.statusCode, 200, newLogin.body);
    });

    await suite.test('rate limit, validation, redaction and body limit', async () => {
      const source = await guest();
      const badBody = await app.inject({ method: 'POST', url: '/v1/auth/register',
        headers: bearer(source.session.accessToken), payload: { email: 'x@example.test', password, myName: 'X', uid: 'forged' } });
      expectError(badBody, 422, 'invalid_request');
      const large = await app.inject({ method: 'POST', url: '/v1/auth/guest',
        payload: { padding: 'x'.repeat(17000) } });
      expectError(large, 413, 'body_too_large');
      const unsupportedMedia = await app.inject({ method: 'POST', url: '/v1/auth/register',
        headers: { ...bearer(source.session.accessToken), 'content-type': 'application/xml' },
        payload: '<account />' });
      expectError(unsupportedMedia, 415, 'unsupported_media_type');
      const notFound = await app.inject('/v1/auth/secret-token');
      expectError(notFound, 404, 'not_found');
      expectError(await app.inject('/__fixture/identity'), 404, 'not_found');
      expectError(await app.inject({ method: 'POST', url: '/__fixture/password-reset-mailbox',
        payload: {} }), 404, 'not_found');
      expectError(await app.inject({ method: 'POST', url: '/__fixture/email-clock',
        payload: { action: 'reopen-cooldown' } }), 404, 'not_found');
      const sourceIp = `192.0.2.${Math.floor(Math.random() * 200 + 1)}`;
      const rateKey = hashToken(`guest:${sourceIp}`);
      await db.query(`INSERT INTO auth_rate_limits (key_hash,window_started_at,attempts)
        VALUES ($1,now(),30) ON CONFLICT (key_hash) DO UPDATE SET attempts=30,window_started_at=now()`, [rateKey]);
      const limited = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {}, remoteAddress: sourceIp });
      expectError(limited, 429, 'rate_limited');
      assert.equal(limited.body.includes(password), false);

      const blockedEmail = `blocked-${unique}@example.test`;
      const registerRateKey = hashToken(`email-recovery-address:${blockedEmail}`);
      await db.query(`INSERT INTO auth_rate_limits (key_hash,window_started_at,attempts)
        VALUES ($1,now(),5) ON CONFLICT (key_hash) DO UPDATE SET attempts=5,window_started_at=now()`, [registerRateKey]);
      expectError(await app.inject({ method: 'POST', url: '/v1/auth/register',
        headers: bearer(source.session.accessToken),
        payload: { email: blockedEmail, password, myName: 'Blocked' } }), 429, 'rate_limited');
      assert.equal((await app.inject({ method: 'GET', url: '/v1/me',
        headers: bearer(source.session.accessToken) })).json<Account>().kind, 'guest');

      const loginIp = '192.0.2.88';
      const loginRateKey = hashToken(`login:${loginIp}:${email.toLowerCase()}`);
      await db.query(`INSERT INTO auth_rate_limits (key_hash,window_started_at,attempts)
        VALUES ($1,now(),5) ON CONFLICT (key_hash) DO UPDATE SET attempts=5,window_started_at=now()`, [loginRateKey]);
      expectError(await app.inject({ method: 'POST', url: '/v1/auth/login', remoteAddress: loginIp,
        headers: bearer(source.session.accessToken),
        payload: { email, password: replacementPassword } }), 429, 'rate_limited');

      const passwordActor = await guest();
      const passwordLogin = await app.inject({ method: 'POST', url: '/v1/auth/login',
        remoteAddress: '192.0.2.89', headers: bearer(passwordActor.session.accessToken),
        payload: { email, password: replacementPassword } });
      assert.equal(passwordLogin.statusCode, 200, passwordLogin.body);
      const accountUid = passwordLogin.json<AuthResult>().account.uid;
      const passwordRateKey = hashToken(`password:${accountUid}`);
      await db.query(`INSERT INTO auth_rate_limits (key_hash,window_started_at,attempts)
        VALUES ($1,now(),5) ON CONFLICT (key_hash) DO UPDATE SET attempts=5,window_started_at=now()`, [passwordRateKey]);
      expectError(await app.inject({ method: 'PUT', url: '/v1/auth/password',
        headers: bearer(passwordLogin.json<AuthResult>().session.accessToken),
        payload: { currentPassword: replacementPassword, newPassword: 'Another valid password 987!' } }),
      429, 'rate_limited');
    });

    await suite.test('malformed JSON, malformed bearer and SQL-like IDs fail closed', async () => {
      const source = await guest();
      const malformed = await app.inject({ method: 'POST', url: '/v1/auth/register',
        headers: { ...bearer(source.session.accessToken), 'content-type': 'application/json' },
        payload: '{"email":' });
      expectError(malformed, 400, 'invalid_request');
      assert.doesNotMatch(malformed.body, /SyntaxError|JSON\.parse|stack|SELECT|INSERT/i);

      expectError(await app.inject({ method: 'GET', url: '/v1/me',
        headers: { authorization: 'Bearer malformed token with spaces' } }), 401, 'unauthorized');

      const injectedId = encodeURIComponent("' OR 1=1 --");
      const injected = await app.inject({ method: 'GET', url: `/v1/groups/${injectedId}`,
        headers: bearer(source.session.accessToken) });
      assert.ok(injected.statusCode === 403 || injected.statusCode === 404, injected.body);
      assert.doesNotMatch(injected.body, /SELECT|INSERT|syntax error|stack/i);
      const groups = await app.inject({ method: 'GET', url: '/v1/groups',
        headers: bearer(source.session.accessToken) });
      assert.equal(groups.statusCode, 200, groups.body);
      assert.deepEqual(groups.json(), []);
    });
  } finally {
    // This is a dedicated disposable tripi_test_* database. Delete only rows created by this suite.
    for (const groupId of createdGroups) await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    for (const uid of createdAccounts) await db.query('DELETE FROM accounts WHERE uid=$1', [uid]);
    await app.close();
    await db.end();
  }
});
