// The books. State is a fold over an append-only, hash-chained journal.
// Agents never touch it directly: they get a Branch and may only ask for a commit.

const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const keyOf = (col, id) => `${col}/${id}`;

export const GENESIS = '0'.repeat(64);

/** JSON with sorted keys, so a hash does not depend on property order. */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const hashEntry = ({ hash, ...rest }) => sha256(canonical(rest));

/** Copy-on-write view of the books, recording everything it read and wrote. */
export class Branch {
  #store;
  constructor(store) {
    this.#store = store;
    this.seen = new Map(); // key -> version at first touch
    this.base = new Map(); // key -> value at first touch
    this.writes = new Map(); // key -> new value
  }

  #touch(col, id) {
    const key = keyOf(col, id);
    if (!this.seen.has(key)) {
      this.seen.set(key, this.#store.version(key));
      this.base.set(key, clone(this.#store.peek(col, id)));
    }
    return key;
  }

  get(col, id) {
    const key = this.#touch(col, id);
    return clone(this.writes.has(key) ? this.writes.get(key) : this.base.get(key));
  }

  put(col, id, value) {
    this.writes.set(this.#touch(col, id), clone(value));
  }

  /** Records matching a predicate. Only the matches join the read set. */
  find(col, pred) {
    const ids = new Set(this.#store.ids(col));
    for (const k of this.writes.keys()) if (k.startsWith(`${col}/`)) ids.add(k.slice(col.length + 1));
    const out = [];
    for (const id of ids) {
      const key = keyOf(col, id);
      const v = this.writes.has(key) ? this.writes.get(key)
        : this.base.has(key) ? this.base.get(key) : this.#store.peek(col, id);
      if (v && pred(v, id)) out.push([id, this.get(col, id)]);
    }
    return out;
  }

  changes() {
    const out = [];
    for (const [key, after] of this.writes) {
      const before = this.base.get(key);
      if (canonical(before) === canonical(after)) continue;
      const cut = key.indexOf('/');
      out.push({ col: key.slice(0, cut), id: key.slice(cut + 1), before: clone(before), after: clone(after) });
    }
    return out;
  }
}

export class Store {
  #seed;
  #state;
  #versions = new Map();
  #tail = Promise.resolve();
  journal = [];

  constructor(seed) {
    this.#seed = clone(seed);
    this.#state = clone(seed);
  }

  // Ids come from agents, so never look past own properties ("constructor").
  peek(col, id) { return this.#state[col] && Object.hasOwn(this.#state[col], id) ? this.#state[col][id] : undefined; }
  ids(col) { return Object.keys(this.#state[col] ?? {}); }
  version(key) { return this.#versions.get(key) ?? 0; }
  snapshot() { return clone(this.#state); }
  branch() { return new Branch(this); }

  /** Keys that moved since the branch first touched them. */
  conflicts(branch) {
    return [...branch.seen].filter(([k, v]) => this.version(k) !== v).map(([k]) => k);
  }

  /** First committer wins. The check and the apply happen in one synchronous step. */
  async commit(branch, meta) {
    const conflicts = this.conflicts(branch);
    if (conflicts.length) return { ok: false, conflicts };
    return { ok: true, entry: await this.#append({ kind: 'commit', ...meta, changes: branch.changes() }) };
  }

  /** Why an entry can't be undone, or null when it can. */
  undoBlocker(seq) {
    const entry = this.journal[seq];
    if (!entry || entry.kind !== 'commit') return 'Only a commit can be undone.';
    if (this.journal.some((e) => e.kind === 'undo' && e.undoes === seq)) return 'Already undone.';
    for (const c of entry.changes) {
      if (c.col === 'outbox' && this.peek('outbox', c.id)?.status === 'sent') return 'Its emails or payouts have already gone out.';
    }
    for (const c of entry.changes) {
      if (canonical(this.peek(c.col, c.id)) !== canonical(c.after)) return `Later work changed ${c.id}. Undo that first.`;
    }
    return null;
  }

  async undo(seq) {
    const why = this.undoBlocker(seq);
    if (why) return { ok: false, why };
    const { changes, caseId } = this.journal[seq];
    const reversed = changes.map(({ col, id, before, after }) => ({ col, id, before: after, after: before }));
    return { ok: true, entry: await this.#append({ kind: 'undo', undoes: seq, caseId, changes: reversed }) };
  }

  /** Let queued emails and payouts leave the building. After this, undo is off. */
  async release() {
    const changes = this.ids('outbox').filter((id) => this.peek('outbox', id).status === 'queued')
      .map((id) => ({ col: 'outbox', id, before: clone(this.peek('outbox', id)), after: { ...clone(this.peek('outbox', id)), status: 'sent' } }));
    if (!changes.length) return null;
    return this.#append({ kind: 'release', changes });
  }

  #apply(changes) {
    for (const { col, id, after } of changes) {
      this.#state[col] ??= {};
      if (after === undefined) delete this.#state[col][id];
      else this.#state[col][id] = clone(after);
      const key = keyOf(col, id);
      this.#versions.set(key, this.version(key) + 1);
    }
  }

  #append(body) {
    this.#apply(body.changes); // synchronous, before anyone else can run
    const entry = { seq: this.journal.length, at: new Date().toISOString(), ...clone(body) };
    this.journal.push(entry);
    this.#tail = this.#tail.then(async () => {
      entry.prev = entry.seq ? this.journal[entry.seq - 1].hash : GENESIS;
      entry.hash = await hashEntry(entry);
      return entry;
    });
    return this.#tail;
  }

  /** Recompute every hash and replay from the seed. */
  async verify() {
    await this.#tail;
    let prev = GENESIS;
    const replay = clone(this.#seed);
    for (const e of this.journal) {
      if (e.prev !== prev || e.hash !== await hashEntry(e)) return { ok: false, at: e.seq };
      for (const { col, id, after } of e.changes) {
        replay[col] ??= {};
        if (after === undefined) delete replay[col][id]; else replay[col][id] = after;
      }
      prev = e.hash;
    }
    const same = canonical(replay) === canonical(this.#state);
    return same ? { ok: true, entries: this.journal.length } : { ok: false, at: 'state' };
  }

  /** Rebuild from a saved journal. Throws if the journal was altered. */
  static async restore(seed, journal) {
    const s = new Store(seed);
    for (const e of clone(journal)) { s.#apply(e.changes); s.journal.push(e); }
    const check = await s.verify();
    if (!check.ok) throw new Error(`Saved journal fails its check at entry ${check.at}`);
    return s;
  }
}
