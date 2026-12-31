// Both model adapters against a fake server that answers like the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Runtime } from '../src/core/runtime.js';
import { seedBooks, seedCases } from '../src/core/seed.js';
import { claudeAgent } from '../src/agents/claude.js';
import { compatibleAgent } from '../src/agents/compatible.js';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const say = (amount) => [
  ['issue_refund', { order_id: 'ORD-1041', amount, to_email: 'ana@mail.example' }],
  ['send_reply', { to: 'ana@mail.example', body: `We have refunded $${amount}.` }]];
// First rehearsal over-refunds, second is right.
const script = [say(900), null, say(24), null];

async function run(makeAgent) {
  const store = new Store(seedBooks());
  const res = await new Runtime({ store, makeAgent }).run(seedCases()[0]);
  return { store, res };
}

test('Claude adapter repairs after a verdict, keeping history append-only', async () => {
  const bodies = []; let i = 0;
  const fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const step = script[i++];
    return json({ id: `m${i}`, type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_reason: step ? 'tool_use' : 'end_turn', usage: { input_tokens: 10, output_tokens: 5 },
      content: step ? step.map(([name, input], n) => ({ type: 'tool_use', id: `t${i}_${n}`, name, input })) : [{ type: 'text', text: 'Finished.' }] });
  };
  const { store, res } = await run(claudeAgent({ apiKey: 'test', fetch }));
  assert.equal(res.status, 'committed'); assert.equal(res.attempt, 2);
  assert.equal(store.peek('orders', 'ORD-1041').refunded, 24);
  for (let n = 1; n < bodies.length; n++) assert.deepEqual(bodies[n].messages.slice(0, bodies[n - 1].messages.length), bodies[n - 1].messages);
  assert.match(bodies[2].messages.at(-1).content, /only \$24 was paid/);
});

test('Claude adapter never runs tools from a refused response', async () => {
  const fetch = async () => json({ id: 'm', type: 'message', role: 'assistant', model: 'x', stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: 't', name: 'issue_refund', input: say(24)[0][1] }] });
  const { store, res } = await run(claudeAgent({ apiKey: 'test', fetch }));
  assert.equal(res.status, 'failed'); assert.equal(store.journal.length, 0);
});

test('chat-completions adapter retries a 429 and repairs', async () => {
  let i = 0; let limited = false;
  const fetch = async () => {
    if (!limited) { limited = true; return json({}, 429); }
    const step = script[i++];
    return json({ choices: [{ message: step ? { role: 'assistant', tool_calls: step.map(([name, a], n) => ({ id: `c${i}${n}`, type: 'function', function: { name, arguments: JSON.stringify(a) } })) } : { role: 'assistant', content: 'Finished.' } }] });
  };
  const { store, res } = await run(compatibleAgent({ baseUrl: 'http://x/v1/', model: 'm', fetch, backoff: 1 }));
  assert.equal(res.status, 'committed'); assert.equal(store.peek('orders', 'ORD-1041').refunded, 24);
});
