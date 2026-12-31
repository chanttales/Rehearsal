// Headless run of the sample inbox. Set ANTHROPIC_API_KEY or GEMINI_API_KEY
// (with an optional MODEL) to put a language model in charge.
import { Store } from '../src/core/store.js';
import { Runtime } from '../src/core/runtime.js';
import { seedBooks, seedCases } from '../src/core/seed.js';
import { reflexAgent } from '../src/agents/reflex.js';
import { claudeAgent } from '../src/agents/claude.js';
import { compatibleAgent } from '../src/agents/compatible.js';
import { audit } from './audit.mjs';

const { ANTHROPIC_API_KEY: claude, GEMINI_API_KEY: gemini, MODEL } = process.env;
const [name, makeAgent] = claude ? ['Claude', claudeAgent({ apiKey: claude, ...(MODEL && { model: MODEL }) })]
  : gemini ? ['Gemini', compatibleAgent({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: gemini, model: MODEL ?? 'gemini-3.5-flash-lite' })]
    : ['reflex (rule-based, no model)', reflexAgent()];
const store = new Store(seedBooks());
const rt = new Runtime({ store, makeAgent, onEvent: (e) => {
  if (e.type === 'verdict') for (const b of e.blocks) console.log(`${e.caseId} try ${e.attempt}  stopped   ${b.problems.join('; ')}`);
  if (e.type === 'conflict') console.log(`${e.caseId} try ${e.attempt}  conflict  ${e.keys.join(', ')}`);
  if (e.type === 'done') console.log(`${e.caseId} try ${e.attempt ?? '-'}  ${e.status}  ${e.reason ?? ''}`);
} });
console.log(`Operator: ${name}\n`);
const cases = seedCases();
await rt.runAll(cases);
console.log('\nJournal', await store.verify());
console.log('Audit', audit(seedBooks(), store.snapshot(), store.journal, cases).length, 'problems');
