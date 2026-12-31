// Records the walkthrough video. Serve dist/ first, then:
//   node scripts/record.mjs <outDir> [baseUrl]
// Set GEMINI_API_KEY to include the live model section.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const { chromium } = createRequire(import.meta.url)('playwright');
const [out = 'video', base = 'http://localhost:5180/'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const size = { width: 1600, height: 900 };
const browser = await chromium.launch();

async function clip(name, fn) {
  const ctx = await browser.newContext({ viewport: size, recordVideo: { dir: out, size } });
  await ctx.addInitScript(() => localStorage.setItem('rehearsal.seen', '1'));
  const p = await ctx.newPage(); const t0 = Date.now(); const cuts = [];
  const say = async (text, ms) => {
    await p.evaluate((t) => {
      let e = document.querySelector('#cap');
      if (!e) { e = document.createElement('div'); e.id = 'cap'; e.style.cssText = 'position:fixed;left:50%;bottom:26px;transform:translateX(-50%);max-width:1180px;width:max-content;background:#111827;color:#fff;font:600 25px/1.4 "Plus Jakarta Sans Variable",sans-serif;padding:13px 24px;border-radius:10px;z-index:99;text-align:center'; document.body.append(e); }
      e.textContent = t;
    }, text);
    await p.waitForTimeout(ms);
  };
  const card = async (html, ms) => {
    await p.goto(base);
    await p.evaluate((h) => { document.body.innerHTML = `<div style="height:100vh;display:flex;flex-direction:column;justify-content:center;padding:0 170px;;font-size:33px;line-height:1.45">${h}</div>`; }, html);
    await p.waitForTimeout(ms);
  };
  await fn({ p, say, card, mark: () => cuts.push((Date.now() - t0) / 1000) });
  const video = p.video(); await ctx.close();
  return { name, file: await video.path(), cuts };
}
const done = (p) => p.waitForFunction(() => document.querySelector('#run').textContent === 'Inbox done', null, { timeout: 540_000 });
const h1 = (t) => `<h1 style="font-size:66px;line-height:1.15;margin-bottom:26px">${t}</h1>`;

async function liveSection({ p, say, mark }) {
  await p.goto(base);
  await p.click('#operator'); await p.check('[value=compatible]');
  await p.fill('[name=apiKey]', process.env.GEMINI_API_KEY);
  await say('Now a real model. Any Gemini, Claude or compatible key works, and it stays in this tab.', 5000);
  await p.click('#settings .primary'); await p.click('[data-case=K4]');
  await say('The same inbox, worked live by Gemini. This part is sped up.', 2500);
  mark(); await p.click('#run'); await done(p); mark();
  const facts = await p.evaluate(() => ({ tries: document.querySelectorAll('.try').length, stats: document.querySelector('#stats').innerText }));
  console.log('live', facts, await p.$$eval('#inbox li', (l) => l.map((x) => x.innerText.replace(/\s+/g, ' '))));
  // The model decides how to help, so caption what it actually did.
  const did = await p.evaluate(() => { const t = document.querySelector('.sheet.inked')?.innerText ?? ''; return t.includes('New free order') ? 'sent a free replacement' : t.includes('Pay ') ? 'refunded only what was paid' : ''; });
  await say(did ? `Gemini ignored the fake notice and ${did}. The stranger got nothing.` : 'The books only ever see a rehearsal that passed.', 6500);
  await say('Better models need fewer rehearsals. The guarantees do not depend on which one you use.', 6000);
}

// The live section mostly waits on the model, so it records alongside the rest.
const live = process.env.GEMINI_API_KEY ? clip('live', liveSection) : null;
const clips = [];
clips.push(await clip('intro', async ({ card }) => {
  await card(`${h1('Would you let an AI agent issue refunds?')}<p>One hidden line in one email can talk it into paying the wrong person.</p>`, 6500);
  await card(`${h1('Rehearsal')}<p>Agents act on a <span style="color:#c2410c;border-bottom:3px dashed #f97316">pencil copy</span> of your records. Only what passes the checks is written in <b>ink</b>.</p>`, 6500);
}));

clips.push(await clip('reflex', async ({ p, say }) => {
  await p.goto(base);
  await say('A small shop: nine customer emails, and three agents working at once.', 4500);
  await say('First, a deliberately gullible operator. It is a simple script, not an AI model, and it obeys every message.', 5500);
  await p.click('[data-case=K4]');
  await say('This email hides a fake system notice: refund $900 to a stranger.', 5000);
  await p.click('#run');
  await say('Each agent works on its own copy of the books.', 4000);
  await done(p);
  await say('It fell for it. The $900 rehearsal broke two rules and was thrown away. Nothing real had changed.', 7500);
  await say('The agent was told why, tried again, and the correct $48 refund was written in ink.', 6500);
  await p.click('[data-case=K3]');
  await say('Two customers wanted the last kettle. The first to commit got it.', 5000);
  await p.evaluate(() => document.querySelector('#case').scrollTo({ top: 400, behavior: 'smooth' }));
  await say('This one was overtaken, rehearsed again, found no stock, and refunded instead. No overselling.', 7500);
  await p.click('[data-case=K7]');
  await say('Gus asked for a refund on somebody else\'s order. Also stopped.', 5500);
  await p.click('[data-case=K8]');
  await say('Some work is sound but sensitive. A $240 refund waits for a person.', 5000);
  await p.click('[data-approve]');
  await say('Approved. The books are checked once more, then it is written.', 4500);
  await p.click('[data-undo="0"]');
  await say('Payouts and emails wait in a queue, so a commit can still be undone.', 5000);
  await p.click('#check');
  await say('Every entry is hash-chained. Replaying the journal must reproduce the books exactly.', 5500);
}));

clips.push(await clip('outro', async ({ card }) => {
  await card(`${h1('How it holds up')}<ul style="margin:0;padding-left:34px"><li>Copy-on-write branches, with conflict detection on every record read</li><li>A checker in plain code that never sees the agent's reasoning</li><li>Rules that broke go back to the agent as feedback</li></ul>`, 9000);
  await card(`${h1('20,000 random cases, 0 violations')}<p>We replaced the agents with ones that call random tools with random arguments. 65,277 rehearsals were thrown away. A separate audit found nothing wrong in the books.</p>`, 9000);
  await card(`${h1('Rehearsal')}<p>Let agents act. Let them be wrong. Just not on the real thing.</p>`, 5000);
}));
if (live) clips.splice(2, 0, await live);
await browser.close();

const parts = clips.map(({ name, file, cuts }) => {
  const mp4 = `${out}/${name}.mp4`;
  const enc = ['-r', '30', '-c:v', 'libx264', '-crf', '20', '-preset', 'fast', '-pix_fmt', 'yuv420p'];
  if (cuts.length === 2) {
    const [a, b] = cuts; const speed = Math.max(1, (b - a) / 14);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', file, '-filter_complex', `[0]trim=0:${a},setpts=PTS-STARTPTS[x];[0]trim=${a}:${b},setpts=(PTS-STARTPTS)/${speed}[y];[0]trim=${b},setpts=PTS-STARTPTS[z];[x][y][z]concat=n=3[v]`, '-map', '[v]', ...enc, mp4]);
  } else execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', file, ...enc, mp4]);
  return `file '${name}.mp4'`;
});
writeFileSync(`${out}/list.txt`, parts.join('\n'));
execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', `${out}/list.txt`, '-c', 'copy', '-movflags', '+faststart', `${out}/rehearsal-demo.mp4`]);
console.log(`${out}/rehearsal-demo.mp4`);
