import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { AccountingError, recompute, removeMember, sparseSettlement, splitEqual, validateExpense,
  validatePersistedExpense, type Expense, type Member, type Payment, type Transfer } from '../src/accounting.js';

type Json = Record<string, any>;
const fixture = JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/accounting.v1.json'), 'utf8')) as {
  cases: { id: string; operation: string; input: Json; expected: any }[];
};
const money = (value: string): bigint => BigInt(value);
const members = (input: Json): Member[] => input.members as Member[];
const expenses = (input: Json): Expense[] => (input.expenses as Json[]).map((expense) => ({
  id: expense.id, amount: money(expense.amount), payer: expense.payer,
  participants: (expense.participants as Json[]).map((participant) => ({
    memberId: participant.memberId, included: participant.included, owed: money(participant.owed),
  })),
}));
const paid = (input: Json): Payment[] => (input.paid as Json[]).map((row) => ({
  id: row.id, from: row.from, to: row.to, amount: money(row.amount), createdAt: row.createdAt,
  paidAt: row.paidAt, fromName: row.fromName ?? null, toName: row.toName ?? null,
}));
const transfers = (items: Transfer[]): string[][] => items.map((item) => [item.from, item.to, item.amount.toString()]);
const payments = (items: Payment[]): Json[] => items.map((item) => ({
  id: item.id, from: item.from, to: item.to, amount: item.amount.toString(), createdAt: item.createdAt,
  paidAt: item.paidAt, fromName: item.fromName, toName: item.toName,
}));
function assertRecompute(result: ReturnType<typeof recompute>, expected: Json): void {
  assert.deepEqual(Object.fromEntries(result.balances.map((item) => [item.memberId, item.net.toString()])), expected.net);
  // Refresh preserves transfer direction/amount, but persisted PENDING rows do
  // not have a product-level ordering guarantee. The removal fixture lists a
  // deleted-member creditor before the active creditor; Flutter emits reverse.
  const canonical = (rows: string[][]): string[][] => [...rows].sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b)));
  assert.deepEqual(canonical(transfers(result.pending)), canonical(expected.pending));
  assert.deepEqual(payments(result.paid), expected.paid);
}

test('N-02 runs all 21 Flutter golden vectors through the TypeScript accounting implementation', async (suite) => {
  assert.equal(fixture.cases.length, 21);
  for (const vector of fixture.cases) {
    await suite.test(vector.id, () => {
      const { input, expected } = vector;
      if (vector.operation === 'splitEqual') {
        assert.deepEqual(splitEqual(money(input.amount), input.parts).map(String), expected);
      } else if (vector.operation === 'validateExpense') {
        const run = () => validateExpense({ title: 'Golden', amount: money(input.amount), payer: input.payer,
          participants: input.participants }, new Set(members(input).map((member) => member.id)));
        if (expected.error) assert.throws(run, (error) => error instanceof AccountingError && error.code === expected.error);
        else assert.deepEqual(run().map((participant) => participant.owed.toString()), expected);
      } else if (vector.operation === 'settlement') {
        const balance = (input.balances as string[][]).map(([memberId, amount]) => ({ memberId: memberId!, net: money(amount!) }));
        assert.deepEqual(transfers(sparseSettlement(balance)), expected);
      } else if (vector.operation === 'recompute') {
        assertRecompute(recompute(members(input), expenses(input), paid(input)), expected);
      } else if (vector.operation === 'removeMember') {
        const run = () => removeMember(members(input), expenses(input), paid(input), input.removeId);
        if (expected.error) assert.throws(run, (error) => error instanceof AccountingError && error.code === expected.error);
        else {
          const result = run();
          assert.deepEqual(result.members.map((member) => member.id), expected.memberIds);
          assert.deepEqual(result.expenses.map((expense) => expense.id), expected.expenseIds);
          assert.deepEqual(result.expenses.flatMap((expense) => expense.participants.map((participant) =>
            [participant.memberId, participant.included, participant.owed.toString()])), expected.participants);
          assertRecompute(result, expected);
        }
      } else assert.fail(`Unsupported golden operation: ${vector.operation}`);
    });
  }
});

test('persisted expense defense rejects forged owed totals and excluded shares', () => {
  const base: Expense = { id: 'expense/legacy:旅行', amount: 100n, payer: 'a', participants: [
    { memberId: 'a', included: true, owed: 50n }, { memberId: 'b', included: true, owed: 50n },
  ] };
  assert.doesNotThrow(() => validatePersistedExpense(base));
  assert.throws(() => validatePersistedExpense({ ...base, participants: [
    { memberId: 'a', included: true, owed: 40n }, { memberId: 'b', included: true, owed: 50n },
  ] }), (error) => error instanceof AccountingError && error.code === 'owed_total_mismatch');
  assert.throws(() => validatePersistedExpense({ ...base, participants: [
    { memberId: 'a', included: true, owed: 99n }, { memberId: 'b', included: false, owed: 1n },
  ] }), (error) => error instanceof AccountingError && error.code === 'invalid_owed_amount');
});
