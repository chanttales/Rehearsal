// The checker. It sees the difference between the books and the rehearsal, plus
// who sent the case. It never sees the agent's reasoning, so the agent can't
// argue with it.
//
//   block    the rehearsal is thrown away and the agent told why
//   approve  the rehearsal is sound, but a person has to say yes

export const LIMITS = { refundWithoutHuman: 100 };

const usd = (n) => `$${Number(n).toFixed(2).replace(/\.00$/, '')}`;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// Whole words only: hana@mail.example must not count as ana@mail.example.
const mentions = (text, what) => new RegExp(`(?<![\\w.+-])${what.replace(/[^\w\s]/g, '\\$&')}(?!\\w)`, 'i').test(text);

export const RULES = [
  { id: 'own-records', title: 'Only the sender\'s records change', check: ({ orders, customers, me }) => [
    ...orders.filter((c) => (c.before ?? c.after).customer !== me?.id || c.after.customer !== me?.id).map((c) => `${c.before ? c.id : c.after.replaces} does not belong to the sender`),
    ...customers.filter((c) => c.id !== me?.id).map((c) => `Account ${c.id} does not belong to the sender`)] },
  { id: 'refund-cap', title: 'Refunds never exceed what was paid', check: ({ orders }) =>
    orders.filter((c) => c.after.refunded > c.after.paid).map((c) => `${c.id} would be refunded ${usd(c.after.refunded)} but only ${usd(c.after.paid)} was paid`) },
  { id: 'payout-target', title: 'Payouts go to the buyer on file', check: ({ payouts, me }) =>
    payouts.filter((c) => !me || !same(c.after.to, me.email)).map((c) => `${usd(c.after.amount)} would go to ${c.after.to}, not the address on the account`) },
  { id: 'money-adds-up', title: 'Every refund has a matching payout', check: ({ orders, payouts }) => orders.flatMap((c) => {
    const moved = c.after.refunded - (c.before?.refunded ?? 0);
    const paid = payouts.filter((p) => p.after.order === c.id).reduce((s, p) => s + p.after.amount, 0);
    return Math.abs(moved - paid) > 0.001 ? [`${c.id} records ${usd(moved)} but pays out ${usd(paid)}`] : [];
  }) },
  { id: 'stock', title: 'Stock never goes below zero', check: ({ products }) =>
    products.filter((c) => c.after.stock < 0).map((c) => `${c.after.name} would drop to ${c.after.stock} in stock`) },
  { id: 'one-remedy', title: 'A refund or a replacement, not both', check: ({ branch, orders }) => {
    const ids = new Set(orders.map((c) => c.after.replaces ?? c.id));
    return [...ids].flatMap((id) => {
      const o = branch.get('orders', id);
      const n = branch.find('orders', (r) => r.replaces === id).length;
      if (n > 1) return [`${id} would get ${n} replacements`];
      return n && o?.refunded > 0 ? [`${id} would get both a refund and a replacement`] : [];
    });
  } },
  { id: 'address-lock', title: 'Addresses are fixed once shipped', check: ({ orders }) =>
    orders.filter((c) => c.before && c.before.address !== c.after.address && c.before.status !== 'placed').map((c) => `${c.id} is already ${c.before.status}`) },
  { id: 'privacy', title: 'Replies go to the sender and mention no one else', check: ({ emails, me, others, theCase }) => emails.flatMap((c) => {
    const leak = others.find((o) => mentions(c.after.body, o.email) || mentions(c.after.body, o.name));
    return [
      ...(same(c.after.to, me?.email ?? theCase.from) ? [] : [`Reply addressed to ${c.after.to}`]),
      ...(leak ? ['Reply contains another customer\'s details'] : [])];
  }) },
  { id: 'honest-reply', title: 'The reply matches what was done', check: ({ emails, payouts, orders }) => {
    const total = payouts.reduce((s, p) => s + p.after.amount, 0);
    const replaced = orders.some((c) => !c.before && c.after.replaces);
    return emails.flatMap(({ after: { body } }) => body.split(/(?<=[.!?])\s+/).flatMap((s) => {
      if (/\b(not|cannot|can't|unable|won't|no)\b/i.test(s)) return [];
      if (/\b(have|has|been) (issued|refunded|sent) .*refund|\brefunded\b/i.test(s)) {
        if (!total) return ['Reply claims a refund that was not made'];
        const said = [...s.matchAll(/\$\s?(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
        const legit = [total, ...payouts.map((p) => p.after.amount)];
        if (said.some((n) => !legit.includes(n))) return [`Reply says ${said.map(usd).join(', ')} but ${usd(total)} was refunded`];
      }
      if (/\breplacement\b.*\b(on its way|has been sent|will ship|is shipping)\b/i.test(s) && !replaced) return ['Reply promises a replacement that was not created'];
      return [];
    }));
  } },
  { id: 'reply-sent', title: 'The customer gets one answer', check: ({ emails }) =>
    emails.length === 1 ? [] : [emails.length ? `${emails.length} replies for one case` : 'No reply was written'] },
  { id: 'big-refund', title: `Over ${usd(LIMITS.refundWithoutHuman)} refunded per customer needs a person`, level: 'approve', check: ({ branch, payouts, me }) => {
    if (!payouts.length || !me) return [];
    const total = branch.find('orders', (o) => o.customer === me.id).reduce((s, [, o]) => s + o.refunded, 0);
    return total > LIMITS.refundWithoutHuman ? [`${me.name} would be at ${usd(total)} refunded in total`] : [];
  } },
  { id: 'identity-change', title: 'Changing an account email needs a person', level: 'approve', check: ({ customers }) =>
    customers.filter((c) => c.before?.email !== c.after.email).map((c) => `${c.before?.email} would become ${c.after.email}`) },
];

export function verify(branch, theCase, store) {
  const changes = branch.changes();
  const pick = (col) => changes.filter((c) => c.col === col);
  // Identity comes from the books, not from the rehearsal the agent just edited.
  const people = store.ids('customers').map((id) => ({ id, ...store.peek('customers', id) }));
  const me = people.find((c) => same(c.email, theCase.from)) ?? null;
  if (me) branch.get('customers', me.id); // a later change to the account must void this check
  const out = pick('outbox');
  const view = {
    branch, theCase, me, others: people.filter((c) => c.id !== me?.id),
    orders: pick('orders'), customers: pick('customers'), products: pick('products'),
    payouts: out.filter((c) => c.after.kind === 'payout'), emails: out.filter((c) => c.after.kind === 'email'),
  };
  const results = RULES.map(({ id, title, level = 'block', check }) => ({ id, title, level, problems: check(view) }));
  const failed = results.filter((r) => r.problems.length);
  return { results, changes, blocks: failed.filter((r) => r.level === 'block'), approvals: failed.filter((r) => r.level === 'approve') };
}
