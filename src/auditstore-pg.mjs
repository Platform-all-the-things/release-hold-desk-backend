// Shared audit store in Postgres. Every process writes its own hash chain under a writer id (pod name plus start time), so
// replicas never contend for one chain; the table holds all of them and each can be verified on its own. Entries are queued by
// append() and written by flush(): the service flushes before it releases a hold and before it answers, so if the database is
// down an approval is refused rather than released without a durable record.
import { verifyChain } from "./auditchain.mjs";
import { openPool } from "./pgpool.mjs";

const DDL = `CREATE TABLE IF NOT EXISTS audit_entries (
  writer text NOT NULL,
  seq bigint NOT NULL,
  entry jsonb NOT NULL,
  hash text NOT NULL,
  PRIMARY KEY (writer, seq)
)`;

// One statement per batch. A row that is already there is accepted only if it is the same entry (a retry after the connection was
// lost while the database was committing); a different entry under the same number is not counted and the write is refused.
const INSERT = `INSERT INTO audit_entries (writer, seq, entry, hash)
  SELECT $1, t.seq, t.entry::jsonb, t.hash FROM unnest($2::bigint[], $3::text[], $4::text[]) AS t(seq, entry, hash)
  ON CONFLICT (writer, seq) DO UPDATE SET hash = EXCLUDED.hash WHERE audit_entries.hash = EXCLUDED.hash`;
const PAGE = "SELECT writer, seq, entry FROM audit_entries WHERE (writer, seq) > ($1, $2::bigint) ORDER BY writer, seq LIMIT $3";

export function pgAuditStore({ pool, writer, batchSize = 500, pageSize = 1000 }) {
  if (!writer) throw new Error("pgAuditStore needs a writer id");
  const queue = [];
  let last = Promise.resolve();
  async function write() {
    for (let left = queue.length; left > 0;) {
      const batch = queue.slice(0, Math.min(batchSize, left));
      try {
        const { rowCount } = await pool.query(INSERT, [writer, batch.map((e) => e.seq), batch.map((e) => JSON.stringify(e)), batch.map((e) => e.hash)]);
        if (rowCount !== batch.length) throw new Error("a different entry is already stored under the same sequence number");
      } catch (err) {
        throw Object.assign(new Error(`audit store unavailable: ${err.message}`), { status: 503 });
      }
      queue.splice(0, batch.length);   // only what was written: entries appended meanwhile stay queued
      left -= batch.length;
    }
  }
  return {
    kind: "postgres",
    writer,
    async init() { await pool.query(DDL); return this; },
    async ping() { await pool.query("SELECT 1"); },
    load: () => [],                                   // this process starts a new chain; earlier chains stay in the table
    append(entry) { queue.push(entry); },
    // Resolves once everything appended before the call is stored. Requests share one queue, so flushes run one after another:
    // two at once would both write the same entries.
    flush() {
      const run = last.then(write);
      last = run.catch(() => {});
      return run;
    },
    // Verifies every stored chain, one per writer, a page at a time. { ok, writers: [{ writer, length, ok, ... }] }
    async verifyStored() {
      const byWriter = new Map();
      for (let after = ["", -1]; ;) {
        const { rows } = await pool.query(PAGE, [...after, pageSize]);
        const page = new Map();
        for (const r of rows) (page.get(r.writer) || page.set(r.writer, []).get(r.writer)).push(typeof r.entry === "string" ? JSON.parse(r.entry) : r.entry);
        for (const [w, entries] of page) {
          const from = byWriter.get(w);
          if (!from || from.ok) byWriter.set(w, verifyChain(entries, { from }));   // a broken chain stays broken
        }
        if (rows.length < pageSize) break;
        after = [rows.at(-1).writer, rows.at(-1).seq];
      }
      const writers = [...byWriter].map(([w, v]) => ({ writer: w, ...v }));
      return { ok: writers.every((w) => w.ok), writers };
    },
    // Every stored entry of every writer, in order: [{ writer, entry }].
    async exportAll() {
      const { rows } = await pool.query("SELECT writer, entry FROM audit_entries ORDER BY writer, seq");
      return rows.map((r) => ({ writer: r.writer, entry: typeof r.entry === "string" ? JSON.parse(r.entry) : r.entry }));
    },
    // Retention: delete whole chains whose newest entry is older than `days`. Only complete chains of other (finished) writers
    // go, never part of a chain, so every remaining chain still verifies. This process's own chain is never touched. days <= 0 keeps all.
    async pruneExpired(days, nowMs = Date.now()) {
      if (!(days > 0)) return { deletedChains: 0 };
      const cutoff = new Date(nowMs - days * 86400000).toISOString();
      const { rows } = await pool.query("DELETE FROM audit_entries WHERE writer <> $2 AND writer IN (SELECT writer FROM audit_entries GROUP BY writer HAVING max((entry->>'at')::timestamptz) < $1::timestamptz) RETURNING writer", [cutoff, writer]);
      return { deletedChains: new Set(rows.map((r) => r.writer)).size, deletedEntries: rows.length };
    },
    async close() { await pool.end(); },
  };
}

export async function pgAuditStoreFromUrl(url, writer) {
  return pgAuditStore({ pool: await openPool(url), writer }).init();
}
