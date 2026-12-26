import { openPool } from "./pgpool.mjs";
// Where pending recommendations live. A recommendation must be visible to every replica: the person's approval can reach a
// different pod than the one that asked the agent, and a restart must not lose what is waiting. memoryRecStore is for one process
// (tests, local); pgRecStore keeps them in the shared Postgres next to the audit trail.
// Interface (all async): get(holdId), put(rec), settle(holdId, decision) -> the settled rec, or null if it was not pending,
// listPending() -> recs, plus init()/close() for the database one.

export function memoryRecStore() {
  const m = new Map();
  return {
    kind: "memory",
    async get(holdId) { const r = m.get(holdId); return r ? structuredClone(r) : null; },
    async put(rec) { m.set(rec.holdId, structuredClone(rec)); },
    async settle(holdId, decision) {
      const r = m.get(holdId);
      if (!r || r.decision) return null;
      r.decision = decision;
      return structuredClone(r);
    },
    async listPending() { return [...m.values()].filter((r) => !r.decision).map((r) => structuredClone(r)); },
  };
}

const DDL = `CREATE TABLE IF NOT EXISTS recommendations (
  hold_id text PRIMARY KEY,
  rec jsonb NOT NULL,
  pending boolean NOT NULL
)`;
const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v);

export function pgRecStore({ pool }) {
  return {
    kind: "postgres",
    async init() { await pool.query(DDL); return this; },
    async ping() { await pool.query("SELECT 1"); },
    async get(holdId) { const { rows } = await pool.query("SELECT rec FROM recommendations WHERE hold_id = $1", [holdId]); return rows[0] ? parse(rows[0].rec) : null; },
    // A new recommendation replaces an earlier one for the same hold only if that one is already decided (or absent).
    // The service never calls put on a pending one unless it was asked to refresh, which settles it first.
    async put(rec) {
      await pool.query("INSERT INTO recommendations (hold_id, rec, pending) VALUES ($1, $2, $3) ON CONFLICT (hold_id) DO UPDATE SET rec = EXCLUDED.rec, pending = EXCLUDED.pending", [rec.holdId, JSON.stringify(rec), !rec.decision]);
    },
    // Atomic: only one replica can settle a pending recommendation, whoever asks first wins.
    async settle(holdId, decision) {
      const { rows } = await pool.query("UPDATE recommendations SET rec = jsonb_set(rec, '{decision}', $2::jsonb), pending = false WHERE hold_id = $1 AND pending RETURNING rec", [holdId, JSON.stringify(decision)]);
      return rows[0] ? parse(rows[0].rec) : null;
    },
    async listPending() { const { rows } = await pool.query("SELECT rec FROM recommendations WHERE pending"); return rows.map((r) => parse(r.rec)); },
    async close() { await pool.end(); },
  };
}

export async function pgRecStoreFromUrl(url) {
  return pgRecStore({ pool: await openPool(url) }).init();
}
