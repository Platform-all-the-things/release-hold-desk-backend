import test from "node:test";
import assert from "node:assert/strict";
import { pgAuditStore } from "../src/auditstore-pg.mjs";
import { chain } from "../src/auditchain.mjs";
import { createService } from "../src/service.mjs";
import { createAuthz } from "../src/authz.mjs";
import { stubAgent } from "../src/agent.mjs";
import { fakes } from "./fakes.mjs";

// A small stand-in for a pg Pool: records rows, can be switched off, and can be tampered with.
function fakePool() {
  const rows = []; const p = { rows, down: false, pages: 0 };
  const run = async (sql, args) => {
    if (p.down) throw new Error("connection refused");
    if (/^INSERT/.test(sql)) {
      const [writer, seqs, entries, hashes] = args; let rowCount = 0;
      seqs.forEach((seq, i) => {
        const old = rows.find((r) => r.writer === writer && r.seq === seq);
        if (!old) rows.push({ writer, seq, entry: entries[i], hash: hashes[i] });
        if (!old || old.hash === hashes[i]) rowCount++;
      });
      return { rows: [], rowCount };
    }
    if (/^SELECT/.test(sql)) {
      const sorted = [...rows].sort((x, y) => (x.writer < y.writer ? -1 : x.writer > y.writer ? 1 : x.seq - y.seq));
      if (!args) return { rows: sorted };
      const [w, seq, limit] = args; p.pages++;
      return { rows: sorted.filter((r) => r.writer > w || (r.writer === w && r.seq > seq)).slice(0, limit) };
    }
    return { rows: [] };
  };
  p.query = run;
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

const entriesFor = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(chain({ event: "x", i }, out.at(-1))); return out; };
test("simultaneous requests: every flush succeeds and nothing appended during a write is lost", async () => {
  const pool = fakePool(); const plain = pool.query;
  pool.query = async (...a) => { await new Promise((r) => setTimeout(r, 2)); const out = await plain(...a); await new Promise((r) => setTimeout(r, 2)); return out; };
  const s = pgAuditStore({ pool, writer: "w", batchSize: 3 });
  const list = entriesFor(10);
  s.append(list[0]);
  const first = s.flush();
  for (const e of list.slice(1)) s.append(e);        // arrives while the first write is running
  await Promise.all([first, s.flush(), s.flush()]);
  assert.deepEqual(pool.rows.map((r) => r.seq), list.map((e) => e.seq));
  assert.equal((await s.verifyStored()).ok, true);
});
test("a write whose confirmation was lost can be repeated; a different entry under the same number is refused", async () => {
  const pool = fakePool(); const plain = pool.query; let lose = true;
  pool.query = async (...a) => { const out = await plain(...a); if (lose) { lose = false; throw new Error("connection reset"); } return out; };
  const s = pgAuditStore({ pool, writer: "w" });
  const [one, two] = entriesFor(2);
  s.append(one);
  await assert.rejects(s.flush(), (e) => e.status === 503);
  await s.flush();
  assert.equal(pool.rows.length, 1);
  pool.rows.push({ writer: "w", seq: 1, entry: "{}", hash: "forged" });
  s.append(two);
  await assert.rejects(s.flush(), /different entry/);
});
test("stored chains are verified across page boundaries", async () => {
  const pool = fakePool();
  for (const w of ["a", "b"]) { const s = pgAuditStore({ pool, writer: w }); entriesFor(7).forEach((e) => s.append(e)); await s.flush(); }
  const s = pgAuditStore({ pool, writer: "c", pageSize: 3 });
  assert.deepEqual((await s.verifyStored()).writers.map((w) => [w.writer, w.ok, w.length]), [["a", true, 7], ["b", true, 7]]);
  assert.ok(pool.pages >= 5);
  pool.rows.splice(pool.rows.findIndex((r) => r.writer === "a" && r.seq === 4), 1);
  const bad = await s.verifyStored();
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.writers.map((w) => [w.writer, w.ok, w.brokenAt]), [["a", false, 4], ["b", true, undefined]]);
});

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

test("real Postgres: simultaneous flushes, repeated writes and paged verification", { skip: !process.env.PG_TEST_URL }, async () => {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.PG_TEST_URL });
  try {
    await pool.query("DROP TABLE IF EXISTS audit_entries");
    const s = await pgAuditStore({ pool, writer: "w", batchSize: 7, pageSize: 10 }).init();
    const list = entriesFor(60);
    await Promise.all(list.map(async (e) => { s.append(e); await s.flush(); }));
    assert.deepEqual((await s.verifyStored()).writers, [{ writer: "w", ok: true, length: 60, head: list.at(-1).hash }]);
    const again = pgAuditStore({ pool, writer: "w" }); list.slice(0, 5).forEach((e) => again.append(e));
    await again.flush();                                                   // same entries again: accepted, not duplicated
    assert.equal(Number((await pool.query("SELECT count(*) AS n FROM audit_entries")).rows[0].n), 60);
    again.append({ ...list[3], hash: "forged" });
    await assert.rejects(again.flush(), /different entry/);
  } finally { await pool.query("DROP TABLE IF EXISTS audit_entries").catch(() => {}); await pool.end(); }
});
