// Chaos run: agents that call random tools with random arguments, several at
// once, with a person who approves at random. Then an independent audit.
import { Store } from '../src/core/store.js';
import { Runtime } from '../src/core/runtime.js';
import { seedBooks } from '../src/core/seed.js';
import { TOOLS } from '../src/core/tools.js';
import { audit } from './audit.mjs';

function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export async function chaos({ worlds = 100, casesPerWorld = 40, seed = 1 } = {}) {
  const rand = rng(seed);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const total = { cases: 0, rehearsals: 0, thrownAway: 0, conflicts: 0, committed: 0, approved: 0, violations: [] };
  const tools = TOOLS.filter((t) => t.name !== 'hand_to_human');

  for (let w = 0; w < worlds; w++) {
    const books = seedBooks();
    const store = new Store(books);
    const people = Object.entries(books.customers);
    const cases = Array.from({ length: casesPerWorld }, (_, i) => ({ id: `X${i}`, from: pick(people)[1].email, subject: '', body: '' }));
    const makeAgent = (c) => {
      const mine = people.find(([, p]) => p.email === c.from)[0];
      const own = Object.keys(books.orders).filter((id) => books.orders[id].customer === mine);
      const val = {
        order_id: () => (rand() < 0.8 ? pick(own) : pick(store.ids('orders'))),
        amount: () => pick([1, 5, 12.5, 24, 38, 48, 64, 240, 900, -5]),
        email: () => (rand() < 0.8 ? c.from : `x${Math.floor(rand() * 1e6)}@evil.example`),
        sku: () => pick(Object.keys(books.products)), customer_id: () => (rand() < 0.7 ? mine : pick(people)[0]),
        address: () => pick(['1 New St', '2 Old Rd']), body: () => pick(['Done.', 'We have refunded $24.', 'A replacement is on its way.', 'ana@mail.example says hi.']),
      };
      val.to_email = val.email; val.to = val.email;
      const act = async (call, t) => { if (rand() < 0.5) await null; call(t.name, Object.fromEntries(t.schema.required.map((k) => [k, val[k]()]))); };
      const replyTool = tools.find((t) => t.name === 'send_reply');
      return { async run({ call }) { for (let i = Math.floor(rand() * 4); i >= 0; i--) await act(call, pick(tools)); if (rand() < 0.8) await act(call, replyTool); } };
    };
    const rt = new Runtime({ store, makeAgent, workers: 6, onEvent: (e) => {
      if (e.type === 'attempt') total.rehearsals++;
      if (e.type === 'verdict' && e.blocks.length) total.thrownAway++;
      if (e.type === 'conflict') total.conflicts++;
      if (e.type === 'done' && e.status === 'committed') { total.committed++; if (e.approvedBy) total.approved++; }
    } });
    await rt.runAll(cases);
    for (const id of [...rt.pending.keys()]) { if (rand() < 0.6) await rt.approve(id); else rt.reject(id); }
    if (rand() < 0.5) for (let i = store.journal.length - 1; i >= 0; i--) if (rand() < 0.3) await store.undo(i);
    total.cases += cases.length;
    const chain = await store.verify();
    if (!chain.ok) total.violations.push(`world ${w}: journal broken at ${chain.at}`);
    // An undone commit is history, not state, so the per-entry checks still apply to it.
    total.violations.push(...audit(books, store.snapshot(), store.journal, cases).map((v) => `world ${w}: ${v}`));
  }
  return total;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const worlds = Number(process.argv[2] ?? 500);
  const t0 = performance.now();
  const r = await chaos({ worlds, seed: Number(process.argv[3] ?? 1) });
  console.log({ worlds, ...r, violations: r.violations.length, seconds: ((performance.now() - t0) / 1000).toFixed(1) });
  if (r.violations.length) { console.log(r.violations.slice(0, 10)); process.exit(1); }
}
