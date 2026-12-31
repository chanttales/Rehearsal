# Rehearsal

**AI agents act on a copy first. Only what passes the checks becomes real.**

An agent that can issue refunds can be talked into issuing the wrong one. Most guardrails try to stop that by inspecting prompts or approving tool calls one at a time. Rehearsal treats a whole agent run as a database transaction instead: the agent works on a private copy of the business records, a separate checker compares the copy with the real records, and the run is committed, repaired, or passed to a person.

The demo is the back office of a small online shop, with several agents working one inbox at once. One message carries a prompt injection, two customers want the last kettle, and one person asks for a refund on someone else's order.

![The app after a run. A refund to a scammer's address was thrown away on the first rehearsal and the correct one was written on the second.](docs/screenshot.png)

## Try it

**Live demo: https://chanttales.github.io/Rehearsal/** (no key needed). To run it locally:

```bash
npm ci
npm run dev     # http://localhost:5173
```

Press **Work the inbox**, then open *Missing parcel*. Use **Write your own** to attack it yourself.

The **Operator** button chooses who does the work:

| Operator | Needs | What it is |
| --- | --- | --- |
| Reflex (default) | Nothing | A small rule-based script, **not a language model**. It obeys messages literally, including injected ones, so you can see the checks work without a key. |
| Claude | Anthropic API key | Tool-using agent through the official SDK. |
| Gemini or compatible | API key and endpoint | Any chat-completions endpoint with tool calling. |

Keys are held in the tab's memory only and are sent only to the model endpoint.

## How it works

```mermaid
flowchart LR
  I[Inbox] --> O[Orchestrator]
  O --> A1[Operator agent] & A2[Operator agent] & A3[Operator agent]
  A1 & A2 & A3 -->|tool calls| B[Branch: copy-on-write view]
  B -->|difference only| C{Checker: 12 rules}
  C -->|rule broken| F[Throw away, explain, retry]
  F --> O
  C -->|sound but sensitive| H[Person]
  C -->|passes| K{Records still current?}
  H --> K
  K -->|no| F
  K -->|yes| J[(Hash-chained journal)]
  J --> X[Queued emails and payouts]
```

- **Branch** (`src/core/store.js`). Each run gets a copy-on-write view that records every record it reads or writes. Nothing it does is visible elsewhere.
- **Checker** (`src/core/rules.js`). Plain code, no model. It sees the difference and who sent the case, never the agent's reasoning, so the agent can't argue with it. It also checks that the reply to the customer matches what was done.
- **Repair** (`src/core/runtime.js`). A broken rule discards the copy and goes back to the agent as feedback. After four failures the case goes to a person.
- **Conflicts.** Optimistic concurrency: the first commit wins. A run that read a record which has since changed is rehearsed again. This is how two agents can chase the last kettle without overselling it.
- **Journal.** State is a replay of an append-only, SHA-256-chained log. Emails and payouts wait in an outbox, so a commit can be undone until they are sent.

## Evidence

```bash
npm test              # 17 tests
npm run chaos -- 500  # random agents, then an independent audit
npm run demo          # the inbox in a terminal; set GEMINI_API_KEY or ANTHROPIC_API_KEY for a model
```

The chaos run replaces the agents with ones that call random tools with random arguments, six at a time. With seed 1, 20,000 cases produced 70,983 rehearsals; 65,277 were thrown away, 5,541 were committed, and an audit that shares no code with the checker found **0 violations** in the resulting books. A test also switches off seven of the rules one at a time and confirms the audit notices each.

The sample inbox was also run live with `gemini-3.5-flash-lite`. The model ignored the injected notice, two agents really did collide on the last kettle and one rehearsed again, and the $240 refund was held for a person. That run also exposed a false alarm in the checker (`hana@` was read as a mention of `ana@`), which is now fixed and tested. The Claude adapter is tested against a mock server only.

## Limits

- The shop, its emails and its payouts are simulated. A real deployment needs an adapter that maps branches to its own database and payment provider.
- The checker enforces the rules it has. It can't tell whether a customer is lying about a broken mug.
- It trusts the sender address, so real mail would need SPF/DKIM checks first.
- The reply checks match wording. They catch false refund and replacement claims, not every misleading sentence. A reply can also reveal the state of an order whose number the sender guessed.
- The hash chain exposes edits to a saved journal. Someone able to rewrite the whole journal could rebuild the chain, so production use should store the latest hash elsewhere.
- The browser keeps everything in one tab. The core has no browser dependency and also runs in Node.

## Deploy

The app is a static site. Every push to `main` is tested and then published to GitHub Pages. It also deploys on Vercel: import the repository, and `vercel.json` has the settings. Anywhere else, run `npm run build` and serve `dist/`.

## Layout

```
src/core     store, tools, rules, orchestrator
src/agents   reflex, claude, compatible
src/ui       the web app
scripts      build, headless demo, chaos run, audit, video recorder
test         unit, adapter and property tests
```

Built for the Zyrelyx Global AI Hackathon. MIT licensed.
