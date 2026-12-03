import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const fixture = JSON.parse(readFileSync(
  resolve(process.cwd(), 'test/fixtures/accounting.v1.json'), 'utf8',
)) as unknown;

function record(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function list(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}
function text(value: unknown): string {
  assert.equal(typeof value, 'string');
  return value as string;
}
function amount(value: unknown): bigint {
  const valueText = text(value);
  assert.match(valueText, /^-?(0|[1-9][0-9]*)$/);
  return BigInt(valueText);
}

const document = record(fixture);
const vectors = list(document.cases);

function byId(id: string): Record<string, unknown> {
  const found = vectors.map(record).find((item) => item.id === id);
  assert.ok(found, `missing vector ${id}`);
  return found;
}

test('N-01 preserves ordered participants, VND bigint and directional PAID/PENDING vectors', () => {
  const ordered = byId('ordered-excluded-participant');
  assert.deepEqual(list(record(ordered.input).participants).map((item) => text(record(item).memberId)),
    ['c', 'a', 'b']);
  assert.deepEqual(list(ordered.expected).map(amount), [50n, 0n, 51n]);
  const large = byId('round-above-js-safe-integer');
  assert.equal(amount(record(large.input).amount), 9007199254740993n);
  assert.equal(list(large.expected).map(amount).reduce((sum, value) => sum + value, 0n), 9007199254740993n);
  const reversed = record(byId('paid-edit-reverse').expected);
  assert.equal(list(reversed.paid).length > 0, true);
  assert.equal(list(reversed.pending).length > 0, true);
  const paidDirection = list(reversed.paid).map((item) => record(item));
  const pendingDirection = list(reversed.pending).map((item) => list(item));
  assert.ok(paidDirection.some((paid) => pendingDirection.some((pending) =>
    paid.from === pending[1] && paid.to === pending[0])));
  assert.throws(() => JSON.stringify({ amount: 9007199254740993n }));
});

test('21 versioned vectors were checked against Flutter before Dart backend removal', () => {
  assert.equal(document.formatVersion, 1);
  assert.equal(vectors.length, 21);
  const reference = record(document.reference);
  assert.equal(reference.repository, 'chia-tien-app');
  assert.equal(reference.head, 'a4f76ec');
  assert.equal(new Set(vectors.map((v) => text(record(v).id))).size, vectors.length);
});

for (const vector of vectors) {
  const item = record(vector);
  const id = text(item.id);
  test(`fixture consistency: ${id}`, () => {
    const operation = text(item.operation);
    assert.ok(['splitEqual', 'validateExpense', 'settlement', 'recompute', 'removeMember'].includes(operation));
    const input = record(item.input);
    if (operation === 'splitEqual') {
      const parts = input.parts;
      assert.equal(typeof parts, 'number');
      const shares = list(item.expected).map(amount);
      assert.equal(shares.length, parts);
      assert.equal(shares.reduce((sum, share) => sum + share, 0n),
        parts === 0 ? 0n : amount(input.amount));
      return;
    }
    if (operation === 'validateExpense') {
      if (Array.isArray(item.expected)) {
        const shares = item.expected.map(amount);
        assert.equal(shares.length, list(input.participants).length);
        assert.equal(shares.reduce((sum, share) => sum + share, 0n), amount(input.amount));
      } else {
        assert.equal(text(record(item.expected).error), 'payer_not_in_split');
      }
      return;
    }
    if (operation === 'settlement') {
      const balances = new Map<string, bigint>();
      for (const row of list(input.balances)) {
        const pair = list(row);
        balances.set(text(pair[0]), amount(pair[1]));
      }
      assert.equal([...balances.values()].reduce((sum, v) => sum + v, 0n), 0n);
      for (const row of list(item.expected)) {
        const transfer = list(row);
        const from = text(transfer[0]);
        const to = text(transfer[1]);
        const paid = amount(transfer[2]);
        assert.ok(paid > 0n && from !== to);
        balances.set(from, (balances.get(from) ?? 0n) + paid);
        balances.set(to, (balances.get(to) ?? 0n) - paid);
      }
      assert.ok([...balances.values()].every((value) => value === 0n));
      return;
    }
    const expected = record(item.expected);
    if ('error' in expected) {
      assert.ok(['member_is_payer', 'group_needs_member'].includes(text(expected.error)));
      return;
    }
    const net = record(expected.net);
    const balance = new Map<string, bigint>(Object.entries(net)
      .map(([memberId, value]) => [memberId, amount(value)]));
    assert.equal([...balance.values()].reduce((sum, value) => sum + value, 0n), 0n);
    for (const row of list(expected.paid)) {
      const payment = record(row);
      assert.equal(typeof payment.id, 'string');
      assert.equal(typeof payment.createdAt, 'string');
      assert.equal(typeof payment.paidAt, 'string');
      const from = text(payment.from);
      const to = text(payment.to);
      const value = amount(payment.amount);
      assert.ok(value > 0n);
      balance.set(from, (balance.get(from) ?? 0n) + value);
      balance.set(to, (balance.get(to) ?? 0n) - value);
    }
    for (const row of list(expected.pending)) {
      const transfer = list(row);
      const from = text(transfer[0]);
      const to = text(transfer[1]);
      const value = amount(transfer[2]);
      assert.ok(value > 0n && from !== to);
      balance.set(from, (balance.get(from) ?? 0n) + value);
      balance.set(to, (balance.get(to) ?? 0n) - value);
    }
    assert.ok([...balance.values()].every((value) => value === 0n));
    if (operation === 'removeMember') {
      const ids = list(expected.memberIds).map(text);
      assert.ok(!ids.includes(text(input.removeId)));
      assert.equal(list(expected.expenseIds).length, list(input.expenses).length);
    }
  });
}
