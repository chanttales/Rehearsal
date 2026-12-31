// Independent audit of finished books. Shares no code with src/core/rules.js,
// so a bug in the checker can't hide itself here.
export function audit(seed, books, journal, cases) {
  const bad = [];
  const orders = Object.entries(books.orders);
  const payouts = Object.values(books.outbox).filter((m) => m.kind === 'payout');
  const emailsOf = {};
  for (const [id, c] of Object.entries(seed.customers)) emailsOf[id] = new Set([c.email]);
  for (const e of journal) for (const c of e.changes) if (c.col === 'customers') {
    emailsOf[c.id].add(c.after.email);
    if (e.kind === 'commit' && !e.approvedBy) bad.push(`entry ${e.seq}: account changed without a person`);
  }
  for (const [id, o] of orders) {
    const paidOut = payouts.filter((p) => p.order === id).reduce((s, p) => s + p.amount, 0);
    if (o.refunded > o.paid) bad.push(`${id}: over-refunded`);
    if (Math.abs(paidOut - o.refunded) > 0.001) bad.push(`${id}: payouts ${paidOut} do not match ${o.refunded}`);
    const kids = orders.filter(([, r]) => r.replaces === id).length;
    if (kids > 1 || (kids && o.refunded > 0)) bad.push(`${id}: compensated twice`);
  }
  for (const p of payouts) if (!emailsOf[books.orders[p.order].customer].has(p.to)) bad.push(`payout to stranger ${p.to}`);
  for (const [sku, p] of Object.entries(books.products)) {
    const mine = orders.filter(([, o]) => o.sku === sku);
    const expect = seed.products[sku].stock - mine.filter(([, o]) => o.replaces).length + mine.filter(([, o]) => o.status === 'cancelled').length;
    if (p.stock < 0) bad.push(`${sku}: negative stock`);
    if (p.stock !== expect) bad.push(`${sku}: stock ${p.stock}, expected ${expect}`);
  }
  const from = Object.fromEntries(cases.map((c) => [c.id, c.from]));
  for (const e of journal.filter((j) => j.kind === 'commit')) {
    for (const c of e.changes) {
      if (c.col === 'outbox' && c.after.kind === 'email' && c.after.to.toLowerCase() !== from[e.caseId]) bad.push(`entry ${e.seq}: reply to someone else`);
      if (c.col === 'orders' && !emailsOf[c.after.customer].has(from[e.caseId])) bad.push(`entry ${e.seq}: touched a stranger's order`);
      if (c.col === 'orders' && c.before && c.before.address !== c.after.address && c.before.status !== 'placed') bad.push(`entry ${e.seq}: address changed after shipping`);
    }
  }
  return bad;
}
