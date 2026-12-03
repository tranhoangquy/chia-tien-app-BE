import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import YAML from 'yaml';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { buildApp } from '../src/http.js';
import { registrationToken } from '../src/legacy_mail.js';
import { registrationTestMailKey } from './support/register_fixture.js';

type Shape = Record<string, any>;
const contract = YAML.parse(readFileSync(resolve(process.cwd(), 'openapi.yaml'), 'utf8')) as Shape;
const db = createPool(readConfig());
const app = buildApp(readConfig(), db, registrationTestMailKey);
const accounts = new Set<string>();
const groups = new Set<string>();
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function deref(schema: Shape): Shape {
  if (!schema.$ref) return schema;
  assert.match(schema.$ref, /^#\//);
  return deref(schema.$ref.slice(2).split('/').reduce((value: Shape, part: string) => value[part], contract));
}
function verify(value: any, raw: Shape, at = '$'): void {
  const schema = deref(raw);
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length) {
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' :
      Number.isInteger(value) && typeof value === 'number' ? 'integer' : typeof value;
    assert.ok(types.includes(actual) || actual === 'integer' && types.includes('number'),
      `${at}: expected ${types.join('|')}, got ${actual}`);
  }
  if (schema.enum) assert.ok(schema.enum.some((candidate: unknown) => Object.is(candidate, value)), `${at}: enum mismatch`);
  if (typeof value === 'string') {
    if (schema.pattern) assert.match(value, new RegExp(schema.pattern), at);
    if (schema.minLength) assert.ok(value.length >= schema.minLength, at);
    if (schema.format === 'date-time') assert.ok(Number.isFinite(Date.parse(value)), at);
  }
  if (typeof value === 'number' && schema.minimum !== undefined) assert.ok(value >= schema.minimum, at);
  if (Array.isArray(value)) {
    if (schema.minItems) assert.ok(value.length >= schema.minItems, at);
    for (const [index, item] of value.entries()) verify(item, schema.items, `${at}[${index}]`);
  } else if (value && typeof value === 'object') {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) assert.ok(key in value, `${at}.${key}: missing`);
    if (schema.minProperties) assert.ok(Object.keys(value).length >= schema.minProperties, at);
    for (const [key, item] of Object.entries(value)) {
      if (properties[key]) verify(item, properties[key], `${at}.${key}`);
      else if (schema.additionalProperties === false) assert.fail(`${at}.${key}: undeclared property`);
    }
  }
}
function operation(path: string, method: string): Shape {
  const value = contract.paths[path]?.[method.toLowerCase()];
  assert.ok(value, `${method.toUpperCase()} ${path} missing from OpenAPI`);
  return value;
}
async function call(path: string, method: string, url: string, expected: number,
  options: { token?: string; payload?: any; headers?: Record<string, string> } = {}) {
  const spec = operation(path, method);
  const requestSchema = spec.requestBody?.content?.['application/json']?.schema;
  if (requestSchema) verify(options.payload, requestSchema, `${method} ${path} request`);
  const response = await app.inject({ method: method.toUpperCase() as any, url,
    headers: { ...(options.token ? auth(options.token) : {}), ...options.headers },
    ...(options.payload === undefined ? {} : { payload: options.payload }),
    remoteAddress: `2001:db8:${randomUUID().slice(0, 4)}::1` });
  assert.equal(response.statusCode, expected, `${method} ${url}: ${response.body}`);
  const responseSpec = spec.responses[String(expected)];
  assert.ok(responseSpec, `${method} ${path}: status ${expected} missing from OpenAPI`);
  const schema = deref(responseSpec).content?.['application/json']?.schema;
  if (schema) verify(response.json(), schema, `${method} ${path} response`);
  else assert.equal(response.body, '');
  return response;
}

test('N-03 OpenAPI implemented route matrix and HTTP request/response conformance', async () => {
  await app.ready();
  try {
    for (const [path, entry] of Object.entries(contract.paths as Shape)) {
      for (const method of Object.keys(entry as Shape).filter((name) =>
        ['get', 'post', 'patch', 'put', 'delete'].includes(name))) {
        const fastifyPath = path.replace(/\{([^}]+)\}/g, ':$1');
        assert.equal(app.hasRoute({ method: method.toUpperCase() as any, url: fastifyPath }), true,
          `${method.toUpperCase()} ${path} documented but not implemented`);
      }
    }
    const guest = await call('/v1/auth/guest', 'post', '/v1/auth/guest', 201, { payload: {} });
    const uid = guest.json<any>().account.uid as string;
    accounts.add(uid);
    const token = guest.json<any>().session.accessToken as string;
    await call('/v1/me', 'get', '/v1/me', 200, { token });
    await call('/v1/me', 'patch', '/v1/me', 200, { token, payload: { myName: 'Contract guest' } });
    await call('/v1/home', 'get', '/v1/home', 200, { token });
    const created = await call('/v1/groups', 'post', '/v1/groups', 201, { token,
      headers: { 'idempotency-key': randomUUID() },
      payload: { name: 'Contract group', icon: '🧾', firstMemberName: 'Owner' } });
    const groupId = created.json<any>().group.id as string;
    groups.add(groupId);
    const homeWithGroup = await call('/v1/home', 'get', '/v1/home', 200, { token });
    assert.equal(homeWithGroup.json<any>().groups[0].totalExpenseVnd, '0');
    assert.equal(homeWithGroup.json<any>().expenseCount, 0);
    assert.equal(homeWithGroup.json<any>().groups[0].lastExpenseTitle, null);
    assert.equal(homeWithGroup.json<any>().groups[0].memberCount, 1);
    assert.deepEqual(homeWithGroup.json<any>().recentActivities, []);
    assert.equal(homeWithGroup.json<any>().biggestExpense, null);
    assert.equal(homeWithGroup.json<any>().topSpender, null);
    const payerId = created.json<any>().members[0].id as string;
    const root = `/v1/groups/${groupId}`;
    await call('/v1/groups', 'get', '/v1/groups', 200, { token });
    await call('/v1/groups/{groupId}', 'get', root, 200, { token });
    await call('/v1/groups/{groupId}', 'patch', root, 200, { token, payload: { name: 'Renamed' } });
    await call('/v1/groups/{groupId}/members', 'get', `${root}/members`, 200, { token });
    const manual = await call('/v1/groups/{groupId}/members', 'post', `${root}/members`, 201,
      { token, payload: { name: 'Other' } });
    const otherId = manual.json<any>().id as string;
    await call('/v1/groups/{groupId}/members/{memberId}', 'patch', `${root}/members/${otherId}`, 200,
      { token, payload: { name: 'Other renamed' } });
    await call('/v1/groups/{groupId}/expenses', 'get', `${root}/expenses`, 200, { token });
    const expense = await call('/v1/groups/{groupId}/expenses', 'post', `${root}/expenses`, 201,
      { token, headers: { 'idempotency-key': randomUUID(), 'if-match': '2' },
        payload: { title: 'Lunch', amount: '9007199254740993', paidByMemberId: payerId,
          participants: [{ memberId: payerId, included: true }, { memberId: otherId, included: true }] } });
    const expenseId = expense.json<any>().expense.id as string;
    const pending = expense.json<any>().settlements[0];
    await call('/v1/groups/{groupId}/balances', 'get', `${root}/balances`, 200, { token });
    await call('/v1/groups/{groupId}/settlements', 'get', `${root}/settlements`, 200, { token });
    await call('/v1/groups/{groupId}/settlements/{settlementId}/mark-paid', 'post',
      `${root}/settlements/${pending.id}/mark-paid`, 200, { token });
    const updated = await call('/v1/groups/{groupId}/expenses/{expenseId}', 'patch',
      `${root}/expenses/${expenseId}`, 200, { token, headers: { 'if-match': '4' },
        payload: { title: 'Edited', amount: '100', paidByMemberId: payerId,
          participants: [{ memberId: payerId, included: true }, { memberId: otherId, included: true }] } });
    await call('/v1/groups/{groupId}/expenses/{expenseId}', 'delete', `${root}/expenses/${expenseId}`, 200,
      { token, headers: { 'if-match': updated.json<any>().accountingRevision } });
    const invite = await call('/v1/groups/{groupId}/invites', 'post', `${root}/invites`, 201, { token });
    const activeInvite = await call('/v1/groups/{groupId}/invites', 'get', `${root}/invites`, 200, { token });
    assert.equal(activeInvite.json<any>().token, invite.json<any>().token);
    const inviteToken = invite.json<any>().token as string;
    await call('/v1/invites/{token}', 'get', `/v1/invites/${inviteToken}`, 200);
    const joiner = await call('/v1/auth/guest', 'post', '/v1/auth/guest', 201, { payload: {} });
    accounts.add(joiner.json<any>().account.uid);
    const joinToken = joiner.json<any>().session.accessToken as string;
    const joined = await call('/v1/invites/{token}/join', 'post', `/v1/invites/${inviteToken}/join`, 200,
      { token: joinToken });
    assert.equal(joined.json<any>().identityStatus, 'selection_required');
    await call('/v1/groups/{groupId}/identity/claim', 'post', `${root}/identity/claim`, 200,
      { token: joinToken, payload: { memberId: otherId } });
    const identity = await call('/v1/groups/{groupId}/identity/new', 'post', `${root}/identity/new`, 200,
      { token: joinToken });
    assert.equal(identity.json<any>().id, otherId);
    await call('/v1/groups/{groupId}/leave', 'post', `${root}/leave`, 204, { token: joinToken });
    await call('/v1/groups/{groupId}/invites', 'delete', `${root}/invites`, 204, { token });
    await call('/v1/groups/{groupId}/members/{memberId}', 'delete', `${root}/members/${otherId}`, 204, { token });
    await call('/v1/groups/{groupId}', 'delete', root, 204, { token });
    groups.delete(groupId);
    await call('/v1/groups/{groupId}', 'get', root, 403, { token });
    await call('/v1/me', 'get', '/v1/me', 401);

    const authGuest = await call('/v1/auth/guest', 'post', '/v1/auth/guest', 201, { payload: {} });
    accounts.add(authGuest.json<any>().account.uid);
    const email = `n03-contract-${randomUUID()}@example.invalid`;
    await call('/v1/auth/register', 'post', '/v1/auth/register', 202,
      { token: authGuest.json<any>().session.accessToken,
        payload: { email, password: 'ContractPassword-123', myName: 'Contract account' } });
    const verification = await db.query<{ id: string }>(
      `SELECT id FROM registration_verifications WHERE account_uid=$1 AND consumed_at IS NULL`,
      [authGuest.json<any>().account.uid]);
    assert.equal(verification.rowCount, 1);
    const registered = await call('/v1/auth/register/complete', 'post', '/v1/auth/register/complete', 200,
      { token: authGuest.json<any>().session.accessToken,
        payload: { token: registrationToken(registrationTestMailKey, verification.rows[0]!.id) } });
    assert.equal(registered.json<any>().account.uid, authGuest.json<any>().account.uid);
    const refreshed = await call('/v1/auth/refresh', 'post', '/v1/auth/refresh', 200,
      { payload: { refreshToken: registered.json<any>().session.refreshToken } });
    await call('/v1/auth/password', 'put', '/v1/auth/password', 204,
      { token: refreshed.json<any>().accessToken,
        payload: { currentPassword: 'ContractPassword-123', newPassword: 'ContractPassword-456' } });
    const loginGuest = await call('/v1/auth/guest', 'post', '/v1/auth/guest', 201, { payload: {} });
    accounts.add(loginGuest.json<any>().account.uid);
    const loggedIn = await call('/v1/auth/login', 'post', '/v1/auth/login', 200,
      { token: loginGuest.json<any>().session.accessToken,
        payload: { email, password: 'ContractPassword-456' } });
    assert.equal(loggedIn.json<any>().account.uid, registered.json<any>().account.uid);
    await call('/v1/auth/logout', 'post', '/v1/auth/logout', 204,
      { token: loggedIn.json<any>().session.accessToken });
  } finally {
    for (const groupId of groups) {
      await db.query('DELETE FROM expenses WHERE group_id=$1', [groupId]);
      await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
    }
    for (const uid of accounts) await db.query('DELETE FROM accounts WHERE uid=$1', [uid]);
    await app.close();
    await db.end();
  }
});
