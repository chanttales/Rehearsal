// Orchestrator: rehearse, check, repair, commit. One operator agent per case,
// several cases at once, all against the same books.
import { bindTools } from './tools.js';
import { verify } from './rules.js';

export const DEFAULTS = { maxAttempts: 4, maxConflicts: 3, maxCalls: 16, timeoutMs: 300_000, workers: 3 };

export class Runtime {
  constructor({ store, makeAgent, onEvent = () => {}, ...opts }) {
    Object.assign(this, { store, makeAgent, onEvent, opts: { ...DEFAULTS, ...opts } });
    this.pending = new Map(); // caseId -> rehearsal waiting for a person
  }

  async runAll(cases) {
    const queue = [...cases];
    const results = [];
    await Promise.all(Array.from({ length: this.opts.workers }, async () => {
      while (queue.length) results.push(await this.run(queue.shift()));
    }));
    return results;
  }

  async run(theCase) {
    const emit = (type, data = {}) => this.onEvent({ type, caseId: theCase.id, ...data });
    const finish = (status, data = {}) => { emit('done', { status, ...data }); return { caseId: theCase.id, status, ...data }; };
    const { maxAttempts, maxConflicts, maxCalls, timeoutMs } = this.opts;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error('Case timed out')), timeoutMs);
    let feedback = null; let blocked = 0; let conflicts = 0;

    try {
      const agent = this.makeAgent(theCase);
      for (let attempt = 1; ; attempt++) {
        emit('attempt', { attempt });
        const branch = this.store.branch();
        const { call, ctx } = bindTools({ branch, caseId: theCase.id, attempt, maxCalls, onCall: (c) => emit('call', { attempt, ...c }) });
        await agent.run({ call, feedback, signal: abort.signal, note: (text) => emit('note', { attempt, text }) });
        abort.signal.throwIfAborted();
        if (ctx.handoff) return finish('handed_over', { attempt, reason: ctx.handoff });

        const verdict = verify(branch, theCase, this.store);
        emit('verdict', { attempt, ...verdict });

        if (verdict.blocks.length) {
          if (++blocked >= maxAttempts) return finish('handed_over', { attempt, reason: `Rules still broken after ${blocked} rehearsals` });
          feedback = { kind: 'rules', items: verdict.blocks.map((b) => ({ rule: b.id, problems: b.problems })) };
          continue;
        }
        if (verdict.approvals.length) {
          this.pending.set(theCase.id, { theCase, branch, attempt });
          return finish('needs_approval', { attempt, reason: verdict.approvals.flatMap((a) => a.problems).join('. ') });
        }
        const res = await this.store.commit(branch, { caseId: theCase.id, attempt, approvedBy: null });
        if (res.ok) return finish('committed', { attempt, seq: res.entry.seq });

        emit('conflict', { attempt, keys: res.conflicts });
        if (++conflicts > maxConflicts) return finish('handed_over', { attempt, reason: 'The same records kept changing underneath' });
        feedback = { kind: 'conflict', items: res.conflicts };
      }
    } catch (e) {
      return finish('failed', { reason: e?.message ?? String(e) });
    } finally {
      clearTimeout(timer);
    }
  }

  /** A person says yes. The rehearsal is checked again: the books may have moved. */
  async approve(caseId, who = 'owner') {
    const held = this.pending.get(caseId);
    if (!held) return null;
    this.pending.delete(caseId);
    const verdict = verify(held.branch, held.theCase, this.store);
    if (!verdict.blocks.length) {
      const res = await this.store.commit(held.branch, { caseId, attempt: held.attempt, approvedBy: who });
      if (res.ok) {
        const out = { status: 'committed', attempt: held.attempt, seq: res.entry.seq, approvedBy: who };
        this.onEvent({ type: 'done', caseId, ...out });
        return { caseId, ...out };
      }
    }
    return this.run(held.theCase); // stale, so rehearse again from the current books
  }

  reject(caseId) {
    if (!this.pending.delete(caseId)) return null;
    this.onEvent({ type: 'done', caseId, status: 'rejected', reason: 'You turned this down. Nothing was changed.' });
    return { caseId, status: 'rejected' };
  }
}
