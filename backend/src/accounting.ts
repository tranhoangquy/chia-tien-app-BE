/** Pure accounting implementation. Money is always integer VND (bigint). */
export type Member = { id: string; name: string; userId: string | null };
export type Participant = { memberId: string; included: boolean; owed: bigint };
export type Expense = { id: string; amount: bigint; payer: string; participants: Participant[] };
export type Payment = {
  id: string; from: string; to: string; amount: bigint;
  createdAt: string; paidAt: string; fromName: string | null; toName: string | null;
};
export type Balance = { memberId: string; totalPaid: bigint; totalOwed: bigint; net: bigint };
export type Transfer = { from: string; to: string; amount: bigint };
export class AccountingError extends Error {
  constructor(readonly code: string) { super(code); }
}

export function splitEqual(amount: bigint, parts: number): bigint[] {
  if (parts <= 0) return [];
  const base = amount / BigInt(parts);
  const remainder = amount % BigInt(parts);
  return Array.from({ length: parts }, (_, index) => index === parts - 1 ? base + remainder : base);
}

export function validateExpense(input: {
  title: string; amount: bigint; payer: string;
  participants: { memberId: string; included: boolean }[];
}, validMemberIds: Set<string>): Participant[] {
  if (!input.title.trim()) throw new AccountingError('empty_title');
  if (input.amount <= 0n) throw new AccountingError('invalid_amount');
  if (!validMemberIds.has(input.payer)) throw new AccountingError('payer_not_in_group');
  const included = input.participants.filter((participant) => participant.included);
  if (included.length === 0) throw new AccountingError('no_participants');
  if (!included.some((participant) => participant.memberId === input.payer)) {
    throw new AccountingError('payer_not_in_split');
  }
  if (new Set(input.participants.map((participant) => participant.memberId)).size !== input.participants.length) {
    throw new AccountingError('duplicate_participant');
  }
  if (input.participants.some((participant) => !validMemberIds.has(participant.memberId))) {
    throw new AccountingError('participant_not_in_group');
  }
  const shares = splitEqual(input.amount, included.length);
  return input.participants.map((participant) => {
    const index = included.findIndex((candidate) => candidate.memberId === participant.memberId);
    return { ...participant, owed: index < 0 ? 0n : shares[index]! };
  });
}

/** Mirrors Flutter's final persisted-shape defense before recomputation. */
export function validatePersistedExpense(expense: Expense): void {
  if (expense.participants.length === 0) throw new AccountingError('no_participants');
  const ids = expense.participants.map((row) => row.memberId);
  if (new Set(ids).size !== ids.length) throw new AccountingError('duplicate_participant');
  if (expense.participants.some((row) => row.owed < 0n || (!row.included && row.owed !== 0n))) {
    throw new AccountingError('invalid_owed_amount');
  }
  if (expense.participants.filter((row) => row.memberId === expense.payer && row.included).length !== 1) {
    throw new AccountingError('payer_not_in_split');
  }
  if (expense.participants.reduce((sum, row) => sum + row.owed, 0n) !== expense.amount) {
    throw new AccountingError('owed_total_mismatch');
  }
}

export function calculateBalances(members: Member[], expenses: Expense[]): Balance[] {
  return members.map((member) => {
    const totalPaid = expenses.reduce((sum, expense) => sum + (expense.payer === member.id ? expense.amount : 0n), 0n);
    const totalOwed = expenses.reduce((sum, expense) => sum + expense.participants.reduce(
      (owed, participant) => owed + (participant.memberId === member.id ? participant.owed : 0n), 0n), 0n);
    return { memberId: member.id, totalPaid, totalOwed, net: totalPaid - totalOwed };
  });
}

/** Exact sparse flow, including Flutter's first-minimum tie-break and equal-amount pruning. */
export function sparseSettlement(balances: { memberId: string; net: bigint }[]): Transfer[] {
  const debtors = balances.filter((item) => item.net < 0n).map((item) => ({ id: item.memberId, amount: -item.net }));
  const creditors = balances.filter((item) => item.net > 0n).map((item) => ({ id: item.memberId, amount: item.net }));
  const debts = debtors.map((item) => item.amount);
  const credits = creditors.map((item) => item.amount);
  const memo = new Map<string, Transfer[]>();
  function search(): Transfer[] {
    const debtorIndex = debts.findIndex((amount) => amount > 0n);
    if (debtorIndex < 0) return [];
    const key = `${debts.join(',')}|${credits.join(',')}`;
    const cached = memo.get(key);
    if (cached) return cached;
    let best: Transfer[] | undefined;
    const seen = new Set<bigint>();
    for (let creditorIndex = 0; creditorIndex < credits.length; creditorIndex++) {
      const available = credits[creditorIndex]!;
      if (available === 0n || seen.has(available)) continue;
      seen.add(available);
      const amount = debts[debtorIndex]! < available ? debts[debtorIndex]! : available;
      debts[debtorIndex] = debts[debtorIndex]! - amount;
      credits[creditorIndex] = available - amount;
      const candidate = [{ from: debtors[debtorIndex]!.id, to: creditors[creditorIndex]!.id, amount }, ...search()];
      if (!best || candidate.length < best.length) best = candidate;
      debts[debtorIndex] = debts[debtorIndex]! + amount;
      credits[creditorIndex] = available;
    }
    const result = best ?? [];
    memo.set(key, result);
    return result;
  }
  return search();
}

export function recompute(members: Member[], expenses: Expense[], paid: Payment[]): {
  balances: Balance[]; pending: Transfer[]; paid: Payment[];
} {
  const balances = calculateBalances(members, expenses);
  const current = new Map(balances.map((balance) => [balance.memberId, balance.net]));
  for (const payment of paid) {
    current.set(payment.from, (current.get(payment.from) ?? 0n) + payment.amount);
    current.set(payment.to, (current.get(payment.to) ?? 0n) - payment.amount);
  }
  return { balances, pending: sparseSettlement([...current].map(([memberId, net]) => ({ memberId, net }))), paid };
}

export function removeMember(members: Member[], expenses: Expense[], paid: Payment[], memberId: string): {
  members: Member[]; expenses: Expense[]; balances: Balance[]; pending: Transfer[]; paid: Payment[];
} {
  if (!members.some((member) => member.id === memberId)) throw new AccountingError('member_not_found');
  if (members.length <= 1) throw new AccountingError('group_needs_member');
  if (expenses.some((expense) => expense.payer === memberId)) throw new AccountingError('member_is_payer');
  const remainingMembers = members.filter((member) => member.id !== memberId);
  const updatedExpenses = expenses.map((expense) => {
    const remaining = expense.participants.filter((participant) => participant.memberId !== memberId);
    if (remaining.length === expense.participants.length) return expense;
    const shares = splitEqual(expense.amount, remaining.filter((participant) => participant.included).length);
    let includedIndex = 0;
    return { ...expense, participants: remaining.map((participant) => ({
      ...participant, owed: participant.included ? shares[includedIndex++]! : 0n,
    })) };
  });
  return { members: remainingMembers, expenses: updatedExpenses, ...recompute(remainingMembers, updatedExpenses, paid) };
}
