import test from "node:test";
import assert from "node:assert/strict";
import { pgAuditStore } from "../src/auditstore-pg.mjs";
import { createService } from "../src/service.mjs";
import { createAuthz } from "../src/authz.mjs";
import { stubAgent } from "../src/agent.mjs";
import { fakes } from "./fakes.mjs";

// A small stand-in for a pg Pool: records rows, can be switched off, and can be tampered with.
function fakePool() {
  const rows = []; const p = { rows, down: false };
  const run = async (sql, args) => {
    if (p.down) throw new Error("connection refused");
    if (/^INSERT/.test(sql)) { rows.push({ writer: args[0], seq: args[1], entry: args[2], hash: args[3] }); return { rows: [] }; }
    if (/^SELECT/.test(sql)) return { rows: rows.map((r) => ({ writer: r.writer, entry: r.entry })) };
    return { rows: [] };
  };
  p.query = run;
  p.connect = async () => ({ query: async (sql, args) => (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) ? (p.down ? Promise.reject(new Error("connection refused")) : { rows: [] }) : run(sql, args)), release() {} });
  p.end = async () => {};
  return p;
}
const withStore = (pool, writer = "pod-a-1") => {
  const f = fakes();
  const store = pgAuditStore({ pool, writer });
  return { ...f, store, service: createService({ agent: stubAgent(f.mcp), erp: f.erp, authz: createAuthz({ mode: "enforce" }), auditStore: store }) };
};
const approve = (s, id = "H-1") => s.service.decide(id, { decision: "approve", by: "kb", groups: "approver" });

test("entries reach the table before the answer returns, one chain per writer", async () => {
  const pool = fakePool(); const a = withStore(pool, "pod-a-1"); const b = withStore(pool, "pod-b-1");
  await a.service.recommend("H-1"); await b.service.recommend("H-2");
  await approve(a);
  assert.deepEqual([...new Set(pool.rows.map((r) => r.writer))].sort(), ["pod-a-1", "pod-b-1"]);
  const v = await a.store.verifyStored();
  assert.equal(v.ok, true); assert.equal(v.writers.length, 2);
  assert.ok(pool.rows.some((r) => JSON.parse(r.entry).event === "release_requested"), "release is recorded before it happens");
});
test("fail closed: with the database down an approval is refused and the hold stays held", async () => {
  const pool = fakePool(); const a = withStore(pool);
  await a.service.recommend("H-1");
  pool.down = true;
  await assert.rejects(approve(a), (e) => e.status === 503 && /audit store unavailable/.test(e.message));
  assert.equal(a.holds["H-1"].status, "open", "nothing was released without a stored record");
  pool.down = false;                                   // the queued entries are still there and are written on recovery
  await approve(a);
  assert.equal(a.holds["H-1"].status, "released");
  assert.equal((await a.store.verifyStored()).ok, true);
});
test("tampering with a stored row is detected", async () => {
  const pool = fakePool(); const a = withStore(pool);
  await a.service.recommend("H-1"); await approve(a);
  pool.rows[1].entry = pool.rows[1].entry.replace('"holdId":"H-1"', '"holdId":"H-9"');
  const v = await a.store.verifyStored();
  assert.equal(v.ok, false);
  assert.equal(v.writers[0].ok, false);
});
test("a writer id is required", () => assert.throws(() => pgAuditStore({ pool: fakePool() }), /writer id/));

// Against a real Postgres when PG_TEST_URL is set (CI service container).
test("real Postgres: two processes write and verify, a forged row breaks only its chain", { skip: !process.env.PG_TEST_URL }, async () => {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.PG_TEST_URL });
  try {
    await pool.query("DROP TABLE IF EXISTS audit_entries");
    const mk = async (w) => { const f = fakes(); const store = await pgAuditStore({ pool, writer: w }).init(); return { f, store, service: createService({ agent: stubAgent(f.mcp), erp: f.erp, authz: createAuthz({ mode: "enforce" }), auditStore: store }) }; };
    const a = await mk("pod-a-1"); const b = await mk("pod-b-1");
    await a.service.recommend("H-1"); await b.service.recommend("H-2");
    await a.service.decide("H-1", { decision: "approve", by: "kb", groups: "approver" });
    const ok = await a.store.verifyStored();
    assert.equal(ok.ok, true); assert.equal(ok.writers.length, 2);
    await assert.rejects(pool.query("INSERT INTO audit_entries (writer, seq, entry, hash) VALUES ('pod-a-1', 0, '{}', 'x')"), /duplicate key/);   // a writer cannot rewrite a sequence number
    await pool.query("UPDATE audit_entries SET entry = jsonb_set(entry, '{holdId}', '\"H-9\"') WHERE writer = 'pod-a-1' AND seq = 1");
    const bad = await a.store.verifyStored();
    assert.equal(bad.ok, false);
    assert.equal(bad.writers.find((w) => w.writer === "pod-b-1").ok, true);
    assert.equal(bad.writers.find((w) => w.writer === "pod-a-1").ok, false);
  } finally { await pool.query("DROP TABLE IF EXISTS audit_entries").catch(() => {}); await pool.end(); }
});

test("real Postgres: export returns every chain and retention deletes only old finished chains", { skip: !process.env.PG_TEST_URL }, async () => {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.PG_TEST_URL });
  try {
    await pool.query("DROP TABLE IF EXISTS audit_entries");
    const mk = async (w, at) => { const f = fakes(); const store = await pgAuditStore({ pool, writer: w }).init(); return { store, service: createService({ agent: stubAgent(f.mcp), erp: f.erp, authz: createAuthz({ mode: "enforce" }), auditStore: store, now: at ? () => at : undefined }) }; };
    const old = await mk("pod-old-1", "2020-01-01T00:00:00.000Z"); const fresh = await mk("pod-new-1"); const mine = await mk("pod-me-1", "2020-01-01T00:00:00.000Z");
    await old.service.recommend("H-1"); await fresh.service.recommend("H-2"); await mine.service.recommend("H-1");
    assert.deepEqual([...new Set((await mine.store.exportAll()).map((r) => r.writer))].sort(), ["pod-me-1", "pod-new-1", "pod-old-1"]);
    const r = await mine.store.pruneExpired(365);
    assert.equal(r.deletedChains, 1);
    assert.deepEqual([...new Set((await mine.store.exportAll()).map((x) => x.writer))].sort(), ["pod-me-1", "pod-new-1"]);
    assert.equal((await mine.store.verifyStored()).ok, true);
  } finally { await pool.query("DROP TABLE IF EXISTS audit_entries").catch(() => {}); await pool.end(); }
});
