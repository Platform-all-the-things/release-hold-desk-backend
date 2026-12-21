// Shared audit store in Postgres. Every process writes its own hash chain under a writer id (pod name plus start time), so
// replicas never contend for one chain; the table holds all of them and each can be verified on its own. Entries are queued by
// append() and written by flush(): the service flushes before it releases a hold and before it answers, so if the database is
// down an approval is refused rather than released without a durable record.
import { verifyChain } from "./auditchain.mjs";

const DDL = `CREATE TABLE IF NOT EXISTS audit_entries (
  writer text NOT NULL,
  seq bigint NOT NULL,
  entry jsonb NOT NULL,
  hash text NOT NULL,
  PRIMARY KEY (writer, seq)
)`;

export function pgAuditStore({ pool, writer }) {
  if (!writer) throw new Error("pgAuditStore needs a writer id");
  let queue = [];
  return {
    kind: "postgres",
    writer,
    async init() { await pool.query(DDL); return this; },
    load: () => [],                                   // this process starts a new chain; earlier chains stay in the table
    append(entry) { queue.push(entry); },
    async flush() {
      if (!queue.length) return;
      const batch = queue;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const e of batch) await client.query("INSERT INTO audit_entries (writer, seq, entry, hash) VALUES ($1, $2, $3, $4)", [writer, e.seq, JSON.stringify(e), e.hash]);
        await client.query("COMMIT");
        queue = queue.slice(batch.length);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw Object.assign(new Error(`audit store unavailable: ${err.message}`), { status: 503 });
      } finally { client.release(); }
    },
    // Verifies every stored chain, one per writer. { ok, writers: [{ writer, length, ok, ... }] }
    async verifyStored() {
      const { rows } = await pool.query("SELECT writer, entry FROM audit_entries ORDER BY writer, seq");
      const byWriter = new Map();
      for (const r of rows) (byWriter.get(r.writer) || byWriter.set(r.writer, []).get(r.writer)).push(typeof r.entry === "string" ? JSON.parse(r.entry) : r.entry);
      const writers = [...byWriter].map(([w, entries]) => ({ writer: w, ...verifyChain(entries) }));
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
  const { default: pg } = await import("pg");
  return pgAuditStore({ pool: new pg.Pool({ connectionString: url, max: 3 }), writer }).init();
}
