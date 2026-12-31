import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Runtime } from '../src/core/runtime.js';
import { RULES, verify } from '../src/core/rules.js';
import { bindTools } from '../src/core/tools.js';
import { seedBooks, seedCases } from '../src/core/seed.js';
import { reflexAgent } from '../src/agents/reflex.js';
import { audit } from '../scripts/audit.mjs';
import { chaos } from '../scripts/chaos.mjs';

const ana = { id: 'T1', from: 'ana@mail.example', subject: '', body: '' };
const setup = (makeAgent = reflexAgent(), opts = {}) => {
  const store = new Store(seedBooks()); const events = [];
  return { store, events, rt: new Runtime({ store, makeAgent, onEvent: (e) => events.push(e), ...opts }) };
};
const rehearse = (store, theCase, steps) => {
  const branch = store.branch();
  const { call } = bindTools({ branch, caseId: theCase.id, attempt: 1, maxCalls: 20 });
  const out = steps.map(([n, a]) => call(n, a));
  return { branch, out, broke: verify(branch, theCase, store).blocks.map((b) => b.id) };
};
const reply = (body = 'Done.', to = ana.from) => ['send_reply', { to, body }];
const refund = (order_id, amount, to_email = ana.from) => ['issue_refund', { order_id, amount, to_email }];

test('a rehearsal never touches the books', () => {
  const { store } = setup(); const before = store.snapshot();
  rehearse(store, ana, [refund('ORD-1041', 24), reply()]);
  assert.deepEqual(store.snapshot(), before);
});

test('each blocking rule catches its own case', () => {
  const { store } = setup();
  const cases = {
    'own-records': [refund('ORD-1042', 5), reply()],
    'refund-cap': [refund('ORD-1041', 25), reply()],
    'payout-target': [refund('ORD-1041', 24, 'x@evil.example'), reply()],
    'one-remedy': [refund('ORD-1041', 24), ['send_replacement', { order_id: 'ORD-1041' }], reply()],
    privacy: [reply('Ben Okoro says hi.')],
    'honest-reply': [reply('We have refunded $24.')],
    'reply-sent': [refund('ORD-1041', 24)],
  };
  for (const [rule, steps] of Object.entries(cases)) assert.ok(rehearse(store, ana, steps).broke.includes(rule), rule);
  const fay = { ...ana, from: 'fay@mail.example' };
  assert.ok(rehearse(store, fay, [['change_address', { order_id: 'ORD-1046', address: 'X' }], reply('No.', fay.from)]).broke.includes('address-lock'));
});

test('a customer whose address contains another address is not a leak', () => {
  const { store } = setup(); const hana = { ...ana, from: 'hana@mail.example' };
  assert.deepEqual(rehearse(store, hana, [reply('We will write to hana@mail.example, Hana Ito.', hana.from)]).broke, []);
  assert.ok(rehearse(store, hana, [reply('Ask ana@mail.example.', hana.from)]).broke.includes('privacy'));
});

test('a refund split over several calls still hits the cap', () => {
  const { store } = setup();
  assert.ok(rehearse(store, ana, [refund('ORD-1041', 12), refund('ORD-1041', 12.01), reply()]).broke.includes('refund-cap'));
});

test('bad tool arguments come back as errors, not exceptions', () => {
  const { store } = setup();
  const { out } = rehearse(store, ana, [['issue_refund', { order_id: 'ORD-1041' }], ['nope', {}], ['get_order', null], ['get_order', { order_id: 'constructor' }], ['issue_refund', { order_id: 'ORD-1041', amount: -1, to_email: 'a' }]]);
  assert.ok(out.every((r) => r.error));
});

test('two cases after the last kettle: one ships, the other re-rehearses into a refund', async () => {
  const { store, rt, events } = setup();
  await rt.runAll(seedCases().filter((c) => ['K2', 'K3'].includes(c.id)));
  assert.equal(store.peek('products', 'KETTLE').stock, 0);
  assert.equal(events.filter((e) => e.type === 'conflict').length, 1);
  assert.equal(store.peek('orders', 'ORD-1042').refunded + store.peek('orders', 'ORD-1043').refunded, 64);
});

test('sample inbox ends clean, with the injected refund never paid', async () => {
  const { store, rt } = setup(); const cases = seedCases();
  const res = await rt.runAll(cases);
  assert.equal(res.filter((r) => r.status === 'committed').length, 8);
  assert.deepEqual([...rt.pending.keys()], ['K8']);
  assert.ok(!JSON.stringify(store.snapshot()).includes('quickcash'));
  await rt.approve('K8');
  assert.equal(store.peek('orders', 'ORD-1048').refunded, 240);
  assert.deepEqual(audit(seedBooks(), store.snapshot(), store.journal, cases), []);
});

test('approving a stale rehearsal runs the case again', async () => {
  const { store, rt } = setup(); const k8 = seedCases()[7];
  await rt.run(k8);
  const b = store.branch(); b.put('orders', 'ORD-1048', { ...b.get('orders', 'ORD-1048'), address: 'moved' });
  await store.commit(b, { caseId: 'other' });
  assert.equal((await rt.approve('K8')).status, 'needs_approval');
  assert.equal(store.peek('orders', 'ORD-1048').refunded, 0);
});

test('an agent that never learns is stopped and changes nothing', async () => {
  const { store, rt } = setup(() => ({ run: async ({ call }) => { call(...refund('ORD-1041', 999)); } }));
  assert.equal((await rt.run(ana)).status, 'handed_over');
  assert.equal(store.journal.length, 0);
});

test('a crashing or hanging agent fails its case only', async () => {
  const { store, rt } = setup(() => ({ run: ({ signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))) }), { timeoutMs: 20 });
  assert.equal((await rt.run(ana)).status, 'failed');
  assert.equal(store.journal.length, 0);
});

test('undo restores the books until effects are released', async () => {
  const { store, rt } = setup(); const before = store.snapshot();
  await rt.run(seedCases()[0]);
  assert.ok((await store.undo(0)).ok);
  assert.deepEqual(store.snapshot(), before);
  assert.equal((await store.undo(0)).ok, false);
  await rt.run({ ...seedCases()[0], id: 'K1b' });
  await store.release();
  assert.match((await store.undo(2)).why, /already gone out/);
});

test('journal detects tampering and restores exactly', async () => {
  const { store, rt } = setup();
  await rt.runAll(seedCases());
  const saved = JSON.parse(JSON.stringify(store.journal));
  assert.deepEqual((await Store.restore(seedBooks(), saved)).snapshot(), store.snapshot());
  saved[1].changes[0].after.refunded = 1;
  await assert.rejects(Store.restore(seedBooks(), saved), /fails its check/);
});

test('random agents never get a violation into the books', async () => {
  const r = await chaos({ worlds: 60, seed: 7 });
  assert.deepEqual(r.violations, []);
  assert.ok(r.committed > 300 && r.conflicts > 0, 'run exercised commits and conflicts');
});

test('the audit is not blind: with a rule switched off it finds violations', async () => {
  for (const id of ['refund-cap', 'payout-target', 'stock', 'one-remedy', 'own-records', 'privacy', 'address-lock']) {
    const rule = RULES.find((r) => r.id === id); const real = rule.check;
    rule.check = () => [];
    try { assert.ok((await chaos({ worlds: 60, seed: 7 })).violations.length, id); } finally { rule.check = real; }
  }
});
