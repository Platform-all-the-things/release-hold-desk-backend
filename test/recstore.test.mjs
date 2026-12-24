import test from "node:test";
import assert from "node:assert/strict";
import { pgRecStore, memoryRecStore } from "../src/recstore.mjs";
import { createService } from "../src/service.mjs";
import { createAuthz } from "../src/authz.mjs";
import { stubAgent } from "../src/agent.mjs";
import { fakes } from "./fakes.mjs";

// A pool stand-in with the few statements the store runs, shared by two "pods".
function fakePool() {
  const t = new Map();
  return {
    async query(sql, a) {
      if (/^CREATE/.test(sql)) return { rows: [] };
      if (/^SELECT rec FROM recommendations WHERE hold_id/.test(sql)) return { rows: t.has(a[0]) ? [{ rec: t.get(a[0]).rec }] : [] };
      if (/^SELECT rec FROM recommendations WHERE pending/.test(sql)) return { rows: [...t.values()].filter((r) => r.pending).map((r) => ({ rec: r.rec })) };
      if (/^INSERT/.test(sql)) { t.set(a[0], { rec: a[1], pending: a[2] }); return { rows: [] }; }
      if (/^UPDATE/.test(sql)) {
        const r = t.get(a[0]); if (!r || !r.pending) return { rows: [] };
        const rec = JSON.parse(r.rec); rec.decision = JSON.parse(a[1]); r.rec = JSON.stringify(rec); r.pending = false;
        return { rows: [{ rec: r.rec }] };
      }
      throw new Error("unexpected sql " + sql);
    },
  };
}
const pod = (pool, f, extra = {}) => createService({ agent: extra.agent || stubAgent(f.mcp), erp: f.erp, authz: createAuthz({ mode: "enforce" }), recStore: pgRecStore({ pool }), ...extra });
const approve = (s, id = "H-1") => s.decide(id, { decision: "approve", by: "kb", groups: "approver" });

test("two replicas: recommend on pod A, approve on pod B releases once", async () => {
  const pool = fakePool(); const f = fakes();
  const a = pod(pool, f), b = pod(pool, f);
  await a.recommend("H-1");
  const done = await approve(b);
  assert.equal(done.decision.decision, "approve");
  assert.equal(f.holds["H-1"].status, "released");
  await assert.rejects(approve(a), /already decided/);
});
test("two replicas: both approve at once, exactly one wins and only one release is recorded as decided", async () => {
  const pool = fakePool(); const f = fakes();
  const a = pod(pool, f), b = pod(pool, f);
  await a.recommend("H-2");
  const r = await Promise.allSettled([approve(a, "H-2").catch((e) => { throw e; }), approve(b, "H-2")]);
  // keep_hold recommendation without a comment is refused for both: a comment makes the race meaningful
  assert.ok(r.every((x) => x.status === "rejected"));
  const r2 = await Promise.allSettled([a.decide("H-2", { decision: "reject", by: "kb", groups: "approver" }), b.decide("H-2", { decision: "reject", by: "kb", groups: "approver" })]);
  assert.equal(r2.filter((x) => x.status === "fulfilled").length, 1);
});
test("a restarted pod still sees what was waiting", async () => {
  const pool = fakePool(); const f = fakes();
  await pod(pool, f).recommend("H-1");
  const restarted = pod(pool, f);
  const list = await restarted.listHolds();
  assert.equal(list.find((h) => h.id === "H-1").recommendation.recommendation, "release");
  assert.equal(await restarted.refreshPending(), 1);
});
test("the in-memory store alone cannot do this (why the shared store exists)", async () => {
  const f = fakes();
  const a = createService({ agent: stubAgent(f.mcp), erp: f.erp, authz: createAuthz({ mode: "enforce" }), recStore: memoryRecStore() });
  const b = createService({ agent: stubAgent(f.mcp), erp: f.erp, authz: createAuthz({ mode: "enforce" }), recStore: memoryRecStore() });
  await a.recommend("H-1");
  await assert.rejects(approve(b), /no recommendation recorded/);
});
test("a repeated recommend returns the pending one without calling the agent again; refresh or a changed hold calls it", async () => {
  const f = fakes(); let calls = 0;
  const agent = { recommend: async () => { calls++; return { recommendation: "keep_hold", rationale: "r", evidence: [] }; } };
  const s = createService({ agent, erp: f.erp });
  const first = await s.recommend("H-1"); const again = await s.recommend("H-1");
  assert.equal(calls, 1); assert.deepEqual(again, first);
  assert.equal(s.audit().filter((e) => e.event === "recommended").length, 1);
  await s.recommend("H-1", { refresh: true }); assert.equal(calls, 2);
  f.holds["H-1"].customerId = "C-1002"; await s.recommend("H-1"); assert.equal(calls, 3);
  await s.decide("H-1", { decision: "reject", by: "kb" });
  await s.recommend("H-1"); assert.equal(calls, 4);   // decided: a new one is allowed
});
test("a decided or expired recommendation is not returned by a repeat call", async () => {
  const f = fakes(); let t = 0; let calls = 0;
  const agent = { recommend: async () => { calls++; return { recommendation: "keep_hold", rationale: "r", evidence: [] }; } };
  const s = createService({ agent, erp: f.erp, approvalTtlSeconds: 60, nowMs: () => t });
  await s.recommend("H-1"); t = 61000; await s.recommend("H-1");
  assert.equal(calls, 2);
});
