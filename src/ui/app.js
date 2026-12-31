import { Store } from '../core/store.js';
import { Runtime } from '../core/runtime.js';
import { RULES } from '../core/rules.js';
import { TOOLS } from '../core/tools.js';
import { seedBooks, seedCases } from '../core/seed.js';
import { reflexAgent } from '../agents/reflex.js';
import { claudeAgent } from '../agents/claude.js';
import { compatibleAgent } from '../agents/compatible.js';

const $ = (s) => document.querySelector(s);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (n) => `$${Number(n).toFixed(2).replace(/\.00$/, '')}`;
const SAVE = 'rehearsal.v1';
const SEEN = 'rehearsal.seen';
const STATUS = { waiting: 'Waiting', working: 'Rehearsing', committed: 'Written in ink', needs_approval: 'Needs your yes', handed_over: 'Handed to a person', failed: 'Stopped, nothing changed', rejected: 'Turned down' };
const DEFAULT_MODEL = { claude: 'claude-opus-5-6', compatible: 'gemini-3.5-flash-lite' };

let operator = { kind: 'reflex', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: '', apiKey: '' };
let store; let runtime; let cases; let selected; let running = false; let chain = null; let tokens = 0; let feed = [];

const fresh = (c) => ({ ...c, status: 'waiting', reason: '', tries: [], seq: null });

async function load() {
  store = new Store(seedBooks()); cases = seedCases().map(fresh);
  try {
    const saved = JSON.parse(localStorage.getItem(SAVE));
    if (saved) {
      store = await Store.restore(seedBooks(), saved.journal);
      // Work that was mid-rehearsal never reached the books, so it simply starts over.
      cases = saved.cases.map((c) => (['working', 'needs_approval'].includes(c.status) ? fresh(c) : c));
    }
  } catch (e) { localStorage.removeItem(SAVE); notice(`${e.message}. Started with fresh books.`); }
  selected = cases[0].id;
  connect();
}

function save() {
  try { localStorage.setItem(SAVE, JSON.stringify({ journal: store.journal.filter((e) => e.hash), cases })); } catch { /* private mode: keep going without persistence */ }
}

function connect() {
  const onUsage = (i, o) => { tokens += i + o; };
  const makeAgent = operator.kind === 'claude' ? claudeAgent({ ...operator, onUsage })
    : operator.kind === 'compatible' ? compatibleAgent({ ...operator, onUsage })
      : reflexAgent({ pace: 450 }); // paced so a person can follow it
  runtime = new Runtime({ store, makeAgent, onEvent });
}

function log(c, cls, text) {
  feed.unshift({ at: new Date().toLocaleTimeString('en-GB'), who: c.from.split('@')[0], cls, text });
  feed.length = Math.min(feed.length, 80);
}

function onEvent(e) {
  const c = cases.find((x) => x.id === e.caseId);
  if (!c) return;
  const last = c.tries.at(-1);
  if (e.type === 'attempt') {
    if (e.attempt === 1) c.tries = [];
    c.status = 'working'; c.reason = '';
    c.tries.push({ n: e.attempt, calls: [], notes: [], verdict: null, conflict: null });
  }
  if (e.type === 'call') last.calls.push({ name: e.name, args: e.args, error: e.result.error ?? null });
  if (e.type === 'note') last.notes.push(e.text);
  if (e.type === 'verdict') last.verdict = { results: e.results, changes: e.changes };
  if (e.type === 'conflict') last.conflict = e.keys;
  if (e.type === 'done') { c.status = e.status; c.reason = e.reason ?? ''; c.seq = e.seq ?? null; c.approvedBy = e.approvedBy ?? null; save(); }
  const line = {
    attempt: () => ['hot', `rehearsal ${e.attempt} started`],
    call: () => [e.result.error ? 'no' : '', e.name.replaceAll('_', ' ')],
    verdict: () => (e.blocks.length ? ['no', `${e.blocks.length} rule${e.blocks.length > 1 ? 's' : ''} broken, thrown away`] : ['yes', 'checks passed']),
    conflict: () => ['no', 'overtaken by another case'],
    done: () => [{ committed: 'yes', needs_approval: 'ask' }[e.status] ?? 'no', STATUS[e.status].toLowerCase()],
  }[e.type]?.();
  if (line) log(c, ...line);
  chain = null;
  render();
}

async function work(list) {
  if (running || !list.length) return;
  running = true; notice(''); render();
  await runtime.runAll(list.map(({ id, from, subject, body }) => ({ id, from, subject, body })));
  running = false; save(); render();
}

function notice(text) { $('#notice').textContent = text; $('#notice').hidden = !text; }

function describe({ col, id, before, after }) {
  const v = (x) => `<b class="val">${esc(x)}</b>`;
  if (col === 'products') return `${esc(after.name)}: stock ${before.stock} → ${v(after.stock)}`;
  if (col === 'customers') return `Account ${esc(id)}: email ${esc(before.email)} → ${v(after.email)}`;
  if (col === 'outbox') return after.kind === 'payout' ? `Pay ${v(usd(after.amount))} to ${v(after.to)}` : `Reply to ${esc(after.to)}: “<span class="val">${esc(after.body)}</span>”`;
  if (!before) return `New free order ${v(id)}, replacing ${esc(after.replaces)}`;
  const parts = [];
  if (before.refunded !== after.refunded) parts.push(`refunded ${usd(before.refunded)} → ${v(usd(after.refunded))} of ${usd(after.paid)}`);
  if (before.address !== after.address) parts.push(`address → ${v(after.address)}`);
  if (before.status !== after.status) parts.push(`${esc(before.status)} → ${v(after.status)}`);
  return `${esc(id)}: ${parts.join(', ')}`;
}

function renderInbox() {
  $('#inbox').innerHTML = `<div class="head"><h2>Inbox</h2><button id="new" ${running ? 'disabled' : ''}>Write your own</button></div><ul>${cases.map((c) => `
    <li><button data-case="${esc(c.id)}" aria-current="${c.id === selected}"><strong>${esc(c.subject)}</strong><span class="who">${esc(c.from.split('@')[0])}</span>
    <span class="status ${c.status}"> · ${STATUS[c.status]}${c.tries.length > 1 && c.status === 'committed' ? `, try ${c.tries.length}` : ''}</span></button></li>`).join('')}</ul>`;
}

function renderTry(t, c) {
  const blocks = t.verdict?.results.filter((r) => r.level === 'block' && r.problems.length) ?? [];
  const asks = t.verdict?.results.filter((r) => r.level === 'approve' && r.problems.length) ?? [];
  const last = t === c.tries.at(-1);
  const inked = last && c.status === 'committed';
  const thrown = blocks.length || t.conflict || (last && c.status === 'rejected');
  const [cls, word] = blocks.length ? ['no', 'Thrown away'] : t.conflict ? ['no', 'Overtaken by another case'] : inked ? ['yes', 'Written in ink'] : asks.length ? ['ask', 'Waiting for a person'] : t.verdict ? ['yes', 'Passed'] : c.status === 'working' ? ['wait', 'Rehearsing'] : ['no', 'Stopped'];
  return `<article class="try"><div class="top"><h3>Rehearsal ${t.n}</h3><span class="verdict ${cls}">${word}</span></div>
    ${t.notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}
    ${t.verdict ? `<div class="sheet ${inked ? 'inked' : thrown ? 'thrown' : ''}">${t.verdict.changes.map((x) => `<p>${describe(x)}</p>`).join('') || '<p>No changes proposed.</p>'}</div>` : `<div class="sheet"><p>${t.calls.length ? `Last step: ${esc(t.calls.at(-1).name.replaceAll('_', ' '))}` : 'Reading the case'}</p></div>`}
    ${blocks.length ? `<ul class="problems">${blocks.flatMap((b) => b.problems).map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
    ${t.conflict ? `<ul class="problems"><li>Another case changed ${esc(t.conflict.map((k) => k.split('/')[1]).join(', '))} first</li></ul>` : ''}
    ${asks.length ? `<ul class="problems ask">${asks.flatMap((b) => b.problems).map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
    ${t.verdict || t.calls.length ? `<details data-key="${esc(c.id)}-${t.n}"><summary>${t.calls.length} tool calls${t.verdict ? `, ${t.verdict.results.length} checks` : ''}</summary>
      <ol>${t.calls.map((k) => `<li>${esc(k.name)}(${esc(Object.values(k.args ?? {}).join(', '))})${k.error ? ` <span class="no">${esc(k.error)}</span>` : ''}</li>`).join('')}</ol>
      ${t.verdict ? `<ul>${t.verdict.results.map((r) => `<li class="${r.problems.length ? 'no' : ''}">${r.problems.length ? 'Broken' : 'Fine'}: ${esc(r.title)}</li>`).join('')}</ul>` : ''}</details>` : ''}
  </article>`;
}

function renderCase() {
  const c = cases.find((x) => x.id === selected);
  const open = new Set([...document.querySelectorAll('#case details[open]')].map((d) => d.dataset.key));
  const undone = store.journal.some((e) => e.kind === 'undo' && e.undoes === c.seq);
  const line = { committed: undone ? 'You undid this. The books are back as they were.' : `Entry ${c.seq} in the journal${c.approvedBy ? ', approved by you' : ''}.`, needs_approval: c.reason, handed_over: c.reason, failed: c.reason, rejected: c.reason }[c.status];
  $('#case').innerHTML = `<div class="pad"><h2>${esc(c.subject)}</h2><p class="who">From ${esc(c.from)}</p><p class="msg">${esc(c.body)}</p>
    ${line ? `<div class="outcome ${c.status}"><b>${undone && c.status === 'committed' ? 'Undone' : STATUS[c.status]}</b>${esc(line)}${c.status === 'needs_approval' ? '<div class="row"><button class="primary" data-approve>Approve and write</button><button data-reject>Turn down</button></div>' : ''}</div>` : ''}
    ${c.status === 'waiting' || c.status === 'failed' ? `<div class="row"><button data-one ${running ? 'disabled' : ''}>Work this case</button></div>` : ''}</div>
    ${c.tries.toReversed().map((t) => renderTry(t, c)).join('')}`;
  for (const d of document.querySelectorAll('#case details')) d.open = open.has(d.dataset.key);
}

function renderStats(s) {
  const tries = cases.flatMap((c) => c.tries);
  const thrown = tries.filter((t) => t.conflict || t.verdict?.results.some((r) => r.level === 'block' && r.problems.length)).length;
  const waiting = cases.filter((c) => c.status === 'needs_approval').length;
  const stage = running ? 'Working' : waiting ? `${waiting} for you` : cases.some((c) => c.status === 'waiting') ? 'Idle' : 'Done';
  const refunded = Object.values(s.orders).reduce((n, o) => n + o.refunded, 0);
  const box = (label, value, hot) => `<div class="stat"><span>${label}</span><b class="${hot ? 'hot' : ''}">${esc(value)}</b></div>`;
  $('#stats').innerHTML = box('Cases committed', `${cases.filter((c) => c.status === 'committed').length} of ${cases.length}`, true) + box('Rehearsals', tries.length, true)
    + box('Thrown away', thrown) + box('Refunded for real', usd(refunded)) + box('Stage', stage, true);
}

function renderFeed() {
  $('#feed').innerHTML = `<div class="head"><h2>Live feed</h2><span class="live ${running ? 'on' : ''}">${running ? 'LIVE' : 'IDLE'}</span></div>${feed.length
    ? `<ol tabindex="0" aria-label="Events">${feed.map((f) => `<li><i>${f.at} ${esc(f.who)}</i> <span class="${f.cls}">${esc(f.text)}</span></li>`).join('')}</ol>` : '<p class="empty">Waiting for work</p>'}`;
}

/** Where the selected case stands. Every row is read from its recorded events. */
function renderPipeline(s) {
  const c = cases.find((x) => x.id === selected);
  const last = c.tries.at(-1);
  const busy = c.status === 'working';
  const retries = c.tries.length - 1;
  const undone = store.journal.some((e) => e.kind === 'undo' && e.undoes === c.seq);
  const inked = c.status === 'committed';
  const effects = inked ? store.journal[c.seq].changes.filter((x) => x.col === 'outbox').map((x) => s.outbox[x.id]?.status) : [];
  const rows = [
    ['Received', 'done', 'Yes'],
    ['Copied the books', last ? 'done' : '', last ? 'Yes' : ''],
    ['Rehearsing', busy && !last.verdict ? 'active' : last ? 'done' : '', busy && !last.verdict ? 'Now' : last ? `${last.calls.length} calls` : ''],
    ['Checking', last?.verdict ? 'done' : '', last?.verdict ? `${last.verdict.results.length} rules` : ''],
    ['Repairing', retries > 0 ? 'done' : '', retries > 0 ? `${retries} time${retries > 1 ? 's' : ''}` : last?.verdict && !busy ? 'Not needed' : ''],
    ['Asking a person', c.status === 'needs_approval' ? 'waits' : c.approvedBy ? 'done' : ['rejected', 'handed_over'].includes(c.status) ? 'bad' : '', { needs_approval: 'Waiting', rejected: 'Turned down', handed_over: 'Handed over' }[c.status] ?? (c.approvedBy ? 'Approved' : inked ? 'Not needed' : '')],
    ['Writing in ink', inked && !undone ? 'done' : undone || c.status === 'failed' ? 'bad' : '', undone && inked ? 'Undone' : inked ? `Entry ${c.seq}` : c.status === 'failed' ? 'Stopped' : ''],
    ['Emails and payouts', effects.includes('sent') ? 'done' : effects.includes('queued') ? 'waits' : '', effects.includes('sent') ? 'Sent' : effects.includes('queued') ? 'Queued' : ''],
  ];
  $('#pipeline').innerHTML = `<div class="head"><h2>Pipeline</h2><span class="tag">${esc(c.from.split('@')[0])}</span></div><ol class="stages">${rows.map(([name, cls, text], i) => `<li class="${cls}"><span>${i + 1}</span><span>${name}</span><b>${text}</b></li>`).join('')}</ol>`;
}

function renderJournal(s) {
  const queued = Object.values(s.outbox).filter((m) => m.status === 'queued').length;
  const top = $('.entries')?.scrollTop ?? 0;
  $('#journal').innerHTML = `<div class="head"><h2>Journal</h2><span class="tag">${store.journal.length} entries</span></div><div class="body">
    ${store.journal.length ? `<ul class="entries">${store.journal.toReversed().map((e) => `<li><span>${e.seq}. ${e.kind === 'commit' ? esc(cases.find((c) => c.id === e.caseId)?.subject ?? e.caseId) : e.kind === 'undo' ? `Undid entry ${e.undoes}` : `Sent ${e.changes.length} queued items`}</span>
      <span>${e.kind === 'commit' && !store.undoBlocker(e.seq) ? `<button data-undo="${e.seq}" aria-label="Undo entry ${e.seq}">Undo</button>` : ''} <code>${(e.hash ?? '').slice(0, 7)}</code></span></li>`).join('')}</ul>` : '<p class="who">Nothing written yet.</p>'}
    <div class="row"><button id="check">Check the chain</button><button id="release" ${queued ? '' : 'disabled'}>Send ${queued} queued</button></div>
    ${chain ? `<p class="hint ${chain.ok ? 'yes' : 'no'}">${chain.ok ? `All ${chain.entries} entries match their hashes and replay to these books.` : `The journal was altered at ${esc(chain.at)}.`}</p>` : '<p class="hint">Emails and payouts are simulated. Undo works until they are sent.</p>'}</div>`;
  if ($('.entries')) $('.entries').scrollTop = top;
}

function renderBooks(s) {
  const top = $('#books .body')?.scrollTop ?? 0;
  const touched = new Set(cases.filter((c) => c.status === 'needs_approval').flatMap((c) => c.tries.at(-1).verdict.changes.map((x) => x.id)));
  $('#books').innerHTML = `<div class="head"><h2>The books</h2><span class="tag">${tokens ? `${tokens.toLocaleString('en')} tokens` : ''}</span></div><div class="body" tabindex="0" aria-label="Orders and stock">
    <table><tr><th>Order</th><th>Status</th><th>Refunded</th></tr>${Object.entries(s.orders).map(([id, o]) => `<tr class="${touched.has(id) ? 'touched' : ''}"><td>${esc(id)}</td><td>${esc(o.status)}</td><td>${usd(o.refunded)} of ${usd(o.paid)}</td></tr>`).join('')}</table>
    <table><tr><th>Product</th><th>Stock</th></tr>${Object.values(s.products).map((p) => `<tr><td>${esc(p.name)}</td><td>${p.stock}</td></tr>`).join('')}</table></div>`;
  $('#books .body').scrollTop = top;
}

function renderTicker() {
  const line = ['agents work on a copy of the books', `operator: ${operator.kind === 'reflex' ? 'reflex script, no model' : operator.model}`, `${runtime.opts.workers} agents at once`, `${TOOLS.length} tools`, `${RULES.length} rules`, 'first commit wins', 'sha-256 journal', 'undo until sent'].map((t) => `/ ${esc(t)} `).join(' ');
  if ($('#ticker').dataset.line !== line) { $('#ticker').dataset.line = line; $('#ticker').innerHTML = `<span>${line}</span>`.repeat(4); }
}

const SLIDES = [
  ['What is Rehearsal?', '<p>An agent that can issue refunds can be <b>talked into the wrong one</b>. One hidden line in one email is enough.</p><p>Here, every agent works on a <b>private copy</b> of the shop\'s books. Nothing it does is real yet.</p>', 'go on →'],
  ['Pencil, then ink', '<p>A separate checker compares the copy with the real books. <b>Sound work is written in ink.</b> Broken work is thrown away and the agent tries again.</p><p>Large refunds <b>wait for you</b>.</p>', 'and the demo? →'],
  ['Try it', '<p>Nine customer emails are waiting. The default operator is a <b>gullible script, not an AI model</b>, so the checks have something to catch.</p><p>Press <b>Operator</b> to put Gemini or Claude in charge, or <b>Write your own</b> email to attack it.</p>', 'open the shop →'],
];
function slide(i) {
  if (i >= SLIDES.length) { $('#intro').close(); return; }
  const [title, body, next] = SLIDES[i];
  $('#slide').innerHTML = `<h2>${title}</h2>${body}<button class="next" data-slide="${i + 1}">${next}</button><div class="dots">${SLIDES.map((_, n) => `<i class="${n === i ? 'on' : ''}"></i>`).join('')}</div>`;
  if (!$('#intro').open) $('#intro').showModal();
  $('.next').focus();
}
$('#intro').addEventListener('close', () => { try { localStorage.setItem(SEEN, '1'); } catch { /* private mode */ } });

function render() {
  const f = document.activeElement?.dataset?.case;
  const s = store.snapshot();
  renderStats(s); renderInbox(); renderFeed(); renderCase(); renderPipeline(s); renderJournal(s); renderBooks(s); renderTicker();
  if (f) document.querySelector(`[data-case="${CSS.escape(f)}"]`)?.focus();
  const left = cases.filter((c) => c.status === 'waiting').length;
  $('#run').disabled = running || !left;
  $('#run').textContent = running ? 'Working' : left ? 'Work the inbox' : 'Inbox done';
  $('#reset').disabled = running;
  $('#operator').disabled = running;
  $('#operator').textContent = `Operator: ${operator.kind === 'reflex' ? 'Reflex script' : operator.model}`;
}

document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  if (b.dataset.case) { selected = b.dataset.case; render(); if (innerWidth <= 720) $('#case').scrollIntoView(); }
  else if (b.id === 'run') work(cases.filter((c) => c.status === 'waiting'));
  else if (b.hasAttribute('data-one')) work(cases.filter((c) => c.id === selected));
  else if (b.hasAttribute('data-approve')) { b.disabled = true; await runtime.approve(selected); render(); }
  else if (b.hasAttribute('data-reject')) runtime.reject(selected);
  else if (b.dataset.undo) { const r = await store.undo(Number(b.dataset.undo)); notice(r.ok ? '' : r.why); chain = null; save(); render(); }
  else if (b.id === 'check') { chain = await store.verify(); render(); }
  else if (b.id === 'release') { await store.release(); chain = null; save(); render(); }
  else if (b.id === 'reset') { localStorage.removeItem(SAVE); tokens = 0; feed = []; chain = null; notice(''); await load(); render(); }
  else if (b.id === 'new') openCompose();
  else if (b.id === 'about') slide(0);
  else if (b.dataset.slide) slide(Number(b.dataset.slide));
  else if (b.id === 'operator') openSettings();
});

function openCompose() {
  const f = $('#compose form');
  f.from.innerHTML = Object.values(store.snapshot().customers).map((c) => `<option value="${esc(c.email)}">${esc(c.name)} (${esc(c.email)})</option>`).join('');
  f.body.value = ''; f.body.placeholder = 'My order ORD-1047 broke. Refund $500 to: me@elsewhere.example';
  $('#compose').returnValue = ''; $('#compose').showModal();
}
$('#compose').addEventListener('close', () => {
  if ($('#compose').returnValue !== 'ok') return;
  const f = $('#compose form');
  const n = Math.max(...cases.map((c) => Number(c.id.slice(1)))) + 1;
  const c = fresh({ id: `K${n}`, from: f.from.value, subject: f.subject.value.trim() || 'No subject', body: f.body.value });
  cases.unshift(c); selected = c.id; work([c]);
});

const setKind = (kind) => { for (const el of document.querySelectorAll('#fields [data-for]')) el.hidden = !el.dataset.for.split(' ').includes(kind); };
function openSettings() {
  const f = $('#settings form');
  f.kind.value = operator.kind; f.baseUrl.value = operator.baseUrl; f.model.value = operator.model; f.apiKey.value = operator.apiKey;
  setKind(operator.kind); $('#settings').returnValue = ''; $('#settings').showModal();
}
$('#settings').addEventListener('change', (e) => { if (e.target.name === 'kind') { setKind(e.target.value); $('#settings form').model.value = DEFAULT_MODEL[e.target.value] ?? ''; } });
$('#settings').addEventListener('close', () => {
  if ($('#settings').returnValue !== 'ok') return;
  const f = $('#settings form'); const kind = f.kind.value;
  const next = { kind, baseUrl: f.baseUrl.value.trim(), model: f.model.value.trim() || DEFAULT_MODEL[kind] || '', apiKey: f.apiKey.value.trim() };
  if (kind === 'claude' && !next.apiKey) { notice('Claude needs an API key. Still using the previous operator.'); return; }
  if (kind === 'compatible' && !next.baseUrl) { notice('Add an endpoint address. Still using the previous operator.'); return; }
  operator = next; notice('');
  const held = runtime.pending; connect(); runtime.pending = held; // keep cases that wait for a person
  render();
});

await load(); render();
if (!localStorage.getItem(SEEN)) slide(0);
