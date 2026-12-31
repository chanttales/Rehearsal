// Operator backed by any chat-completions endpoint with tool calling
// (Gemini's compatibility endpoint, a local Ollama, and so on).
import { TOOLS } from '../core/tools.js';
import { SYSTEM, openCase, retry } from './prompt.js';

const tools = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function compatibleAgent({ baseUrl, apiKey, model, maxTurns = 12, onUsage, fetch = globalThis.fetch.bind(globalThis), backoff = 1500 }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let openAt = 0; // shared by all cases: one 429 pauses everyone, not just the case that hit it

  async function complete(messages, signal, note) {
    for (let i = 0; ; i++) {
      while (Date.now() < openAt) { await sleep(Math.min(openAt - Date.now(), 1000)); signal.throwIfAborted(); }
      const res = await fetch(url, {
        method: 'POST', signal, body: JSON.stringify({ model, messages, tools }),
        headers: { 'content-type': 'application/json', ...(apiKey && { authorization: `Bearer ${apiKey}` }) },
      });
      if (res.ok) return res.json();
      const text = await res.text();
      if (i >= 5 || !(res.status === 429 || res.status >= 500)) throw new Error(`Model endpoint answered ${res.status}: ${text.match(/"message":\s*"([^"]{1,200})/)?.[1] ?? text.slice(0, 200)}`);
      const asked = Number(res.headers.get('retry-after') ?? text.match(/retry(?:Delay"?:\s*"| in )([\d.]+)s/i)?.[1]) * 1000;
      const pause = Math.min(asked || backoff * 2 ** i, 65_000);
      if (pause > 3000) note(`The model endpoint asked for a ${Math.ceil(pause / 1000)} second pause.`);
      openAt = Math.max(openAt, Date.now() + pause);
    }
  }
  return (theCase) => {
    const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: openCase(theCase) }];
    return {
      async run({ call, feedback, signal, note }) {
        if (feedback) messages.push({ role: 'user', content: retry(feedback) });
        for (let turn = 0; turn < maxTurns; turn++) {
          const data = await complete(messages, signal, note);
          const msg = data.choices?.[0]?.message;
          if (!msg) throw new Error('Model endpoint returned no message');
          onUsage?.(data.usage?.prompt_tokens ?? 0, data.usage?.completion_tokens ?? 0);
          messages.push(msg);
          if (msg.content?.trim?.()) note(msg.content.trim());
          if (!msg.tool_calls?.length) return;
          for (const t of msg.tool_calls) {
            let out;
            try { out = call(t.function.name, JSON.parse(t.function.arguments || '{}')); } catch (e) {
              if (!(e instanceof SyntaxError)) throw e;
              out = { error: 'Arguments were not valid JSON' };
            }
            messages.push({ role: 'tool', tool_call_id: t.id, content: JSON.stringify(out) });
          }
        }
        throw new Error(`No result after ${maxTurns} turns`);
      },
    };
  };
}
