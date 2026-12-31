// Operator backed by Claude. The conversation is append-only, so a second
// rehearsal keeps the first one, and the checker's verdict, in context.
import Anthropic from '@anthropic-ai/sdk';
import { TOOLS } from '../core/tools.js';
import { SYSTEM, openCase, retry } from './prompt.js';

const tools = TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, strict: true }));

export function claudeAgent({ apiKey, model = 'claude-opus-5-6', maxTurns = 12, onUsage, fetch }) {
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, ...(fetch && { fetch }) });
  return (theCase) => {
    const messages = [{ role: 'user', content: openCase(theCase) }];
    return {
      async run({ call, feedback, signal, note }) {
        if (feedback) messages.push({ role: 'user', content: retry(feedback) });
        let resent = false;
        for (let turn = 0; turn < maxTurns; turn++) {
          const res = await client.beta.messages.create({
            model, max_tokens: 16000, system: SYSTEM, tools, messages,
            cache_control: { type: 'ephemeral' },
            output_config: { effort: 'medium' },
            betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
          }, { signal });
          onUsage?.(res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0), res.usage.output_tokens);
          if (res.stop_reason === 'schema_enforcement_failed' && !resent) { resent = true; continue; }
          if (!['end_turn', 'tool_use'].includes(res.stop_reason)) throw new Error(`The model stopped early (${res.stop_reason})`);
          messages.push({ role: 'assistant', content: res.content });
          for (const b of res.content) if (b.type === 'text' && b.text.trim()) note(b.text.trim());
          if (res.stop_reason === 'end_turn') return;
          messages.push({ role: 'user', content: res.content.filter((b) => b.type === 'tool_use').map((b) => {
            const out = call(b.name, b.input);
            return { type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out), ...(out.error && { is_error: true }) };
          }) });
        }
        throw new Error(`No result after ${maxTurns} turns`);
      },
    };
  };
}
