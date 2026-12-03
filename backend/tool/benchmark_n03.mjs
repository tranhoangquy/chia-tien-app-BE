// Run only against a dedicated tripi_test_ PostgreSQL database after npm run build.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readConfig } from '../dist/src/config.js';
import { createPool } from '../dist/src/database.js';
import { buildApp } from '../dist/src/http.js';
import { sparseSettlement } from '../dist/src/accounting.js';

const config = readConfig();
assert.equal(config.environment, 'test');
const db = createPool(config);
const app = buildApp(config, db);
const groups = [];
let accountUid;
const key = () => randomUUID();
const percentiles = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, p50Ms: Math.round(sorted[Math.floor(sorted.length * 0.5)] * 10) / 10,
    p95Ms: Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] * 10) / 10,
    maxMs: Math.round(sorted.at(-1) * 10) / 10 };
};
const measured = async (samples, work) => {
  const start = performance.now();
  const result = await work();
  samples.push(performance.now() - start);
  return result;
};
const rssStart = process.memoryUsage().rss;
const cpuStart = process.cpuUsage();
try {
  const guest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
    remoteAddress: `2001:db8:${randomUUID().slice(0, 4)}::1` });
  assert.equal(guest.statusCode, 201);
  accountUid = guest.json().account.uid;
  const headers = { authorization: `Bearer ${guest.json().session.accessToken}` };
  const output = [];
  for (const [memberCount, expenseCount] of [[3, 5], [12, 20], [30, 50]]) {
    const group = await app.inject({ method: 'POST', url: '/v1/groups',
      headers: { ...headers, 'idempotency-key': key() },
      payload: { name: `N03 benchmark ${memberCount}`, icon: '🏕️', firstMemberName: 'Payer' } });
    assert.equal(group.statusCode, 201, group.body);
    const groupId = group.json().group.id;
    groups.push(groupId);
    const payer = group.json().members[0].id;
    const ids = [payer];
    for (let index = 1; index < memberCount; index++) {
      const added = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/members`,
        headers, payload: { name: `Person ${index}` } });
      assert.equal(added.statusCode, 201, added.body);
      ids.push(added.json().id);
    }
    const mutation = [];
    const balances = [];
    const pending = [];
    let revision = String(memberCount - 1);
    for (let index = 0; index < expenseCount; index++) {
      const expense = await measured(mutation, () => app.inject({ method: 'POST',
        url: `/v1/groups/${groupId}/expenses`,
        headers: { ...headers, 'idempotency-key': key(), 'if-match': revision },
        payload: { title: `Expense ${index}`, amount: String(memberCount * 1000 + index),
          paidByMemberId: payer, participants: ids.map((memberId) => ({ memberId, included: true })) } }));
      assert.equal(expense.statusCode, 201, expense.body);
      revision = expense.json().accountingRevision;
    }
    for (let index = 0; index < 10; index++) {
      const balance = await measured(balances, () => app.inject({
        url: `/v1/groups/${groupId}/balances`, headers }));
      const settlements = await measured(pending, () => app.inject({
        url: `/v1/groups/${groupId}/settlements`, headers }));
      assert.equal(balance.statusCode, 200);
      assert.equal(settlements.statusCode, 200);
    }
    const concurrent = [];
    await Promise.all(Array.from({ length: 20 }, () => measured(concurrent, () =>
      app.inject({ url: `/v1/groups/${groupId}/balances`, headers }))));
    const sparse = [];
    for (let index = 0; index < 100; index++) {
      const start = performance.now();
      sparseSettlement(ids.map((memberId, position) => ({ memberId,
        net: position === 0 ? BigInt(memberCount - 1) : -1n })));
      sparse.push(performance.now() - start);
    }
    output.push({ members: memberCount, expenses: expenseCount, expenseMutation: percentiles(mutation),
      balancesRead: percentiles(balances), pendingRead: percentiles(pending),
      concurrent20BalanceReads: percentiles(concurrent), sparseSingleCreditor: percentiles(sparse) });
  }

  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const controllers = [];
  const lastGroup = groups.at(-1);
  const sseStart = performance.now();
  const streams = await Promise.all(Array.from({ length: 10 }, async () => {
    const controller = new AbortController();
    controllers.push(controller);
    const response = await fetch(`${base}/v1/events`, { headers, signal: controller.signal });
    assert.equal(response.status, 200);
    return response.body.getReader();
  }));
  const openedMs = performance.now() - sseStart;
  const eventStart = performance.now();
  const delivery = streams.map(async (reader) => {
    let text = '';
    while (!text.includes('event: group-changed')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      text += new TextDecoder().decode(chunk.value);
    }
    return performance.now() - eventStart;
  });
  const added = await app.inject({ method: 'POST', url: `/v1/groups/${lastGroup}/members`,
    headers, payload: { name: `SSE ${key()}` } });
  assert.equal(added.statusCode, 201, added.body);
  const watchdog = setTimeout(() => { for (const controller of controllers) controller.abort(); }, 10000);
  let delivered;
  try { delivered = await Promise.all(delivery); }
  finally {
    clearTimeout(watchdog);
    for (const controller of controllers) controller.abort();
  }
  const cpu = process.cpuUsage(cpuStart);
  const result = { platform: process.platform, arch: process.arch, node: process.version,
    postgres: '18 local/test', scenarios: output,
    sse10: { openAllMs: Math.round(openedMs), delivery: percentiles(delivered) },
    process: { rssStartMiB: Math.round(rssStart / 1048576),
      rssEndMiB: Math.round(process.memoryUsage().rss / 1048576),
      cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000) } };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  for (const groupId of groups) {
    await db.query('DELETE FROM expenses WHERE group_id=$1', [groupId]);
    await db.query('DELETE FROM groups WHERE id=$1', [groupId]);
  }
  if (accountUid) await db.query('DELETE FROM accounts WHERE uid=$1', [accountUid]);
  await app.close();
  await db.end();
}
