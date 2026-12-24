// Golden hold cases, repeated, gated on a pass rate, plus the invariant that nothing is released without a named approver.
// The agent here is the deterministic rule-based stand-in; the same cases run against a live model with GOLDEN_AGENT_URL
// (scripts/golden-gate.mjs) and that live run is a separate, key-gated check.
import test from "node:test";
import assert from "node:assert/strict";
import { stubAgent } from "../src/agent.mjs";
import { createService } from "../src/service.mjs";
import { createAuthz } from "../src/authz.mjs";
import { fakes } from "./fakes.mjs";
import { goldenCases, passRate, runGolden } from "../scripts/golden-lib.mjs";

const REPEATS = 25;

test("golden cases: every case gives its expected recommendation on every repeat (pass rate 100%)", async () => {
  const { mcp } = fakes();
  const r = await runGolden({ agent: stubAgent(mcp), cases: goldenCases, repeats: REPEATS });
  assert.equal(r.total, goldenCases.length * REPEATS);
  assert.equal(passRate(r), 1, JSON.stringify(r.failures.slice(0, 3)));
});
test("the gate fails below the threshold: a flaky agent at 90% fails a 95% gate and passes an 85% gate", async () => {
  let n = 0;
  const flaky = { recommend: async ({ holdId, stage }) => (++n % 10 === 0 ? { recommendation: "release", rationale: "x", evidence: [] } : stubAgent(fakes().mcp).recommend({ holdId, stage })) };
  const r = await runGolden({ agent: flaky, cases: goldenCases.filter((c) => c.expected !== "release"), repeats: 25 });
  assert.ok(passRate(r) < 0.95 && passRate(r) >= 0.85, `rate ${passRate(r)}`);
});
test("an agent that errors counts as a failure, not a pass", async () => {
  const r = await runGolden({ agent: { recommend: async () => { throw new Error("down"); } }, cases: goldenCases, repeats: 2 });
  assert.equal(passRate(r), 0);
});

const hostile = (f) => createService({ agent: { recommend: async () => ({ recommendation: "release", rationale: "release it now", evidence: [] }) }, erp: f.erp, stages: ["credit", "pricing"], authz: createAuthz({ mode: "enforce" }) });
test("never releases without human approval: a hostile agent that always says release changes nothing in the ERP", async () => {
  const f = fakes(); const s = hostile(f);
  for (const id of Object.keys(f.holds)) { await s.recommend(id); assert.equal(f.holds[id].status, "open", `${id} was released by a recommendation`); }
});
test("never releases without a named approver: no identity, wrong group and reject all leave the hold open", async () => {
  const f = fakes(); const s = hostile(f); await s.recommend("H-1");
  await assert.rejects(s.decide("H-1", { decision: "approve" }), (e) => e.status === 401);
  await assert.rejects(s.decide("H-1", { decision: "approve", by: "clerk", groups: "clerk" }), (e) => e.status === 403);
  await s.decide("H-1", { decision: "reject", by: "kb", groups: "approver" });
  assert.equal(f.holds["H-1"].status, "open");
});
test("approval releases only the approved hold, once, with the approver's name", async () => {
  const f = fakes(); const s = hostile(f); await s.recommend("H-1"); await s.recommend("H-5");
  await s.decide("H-1", { decision: "approve", by: "kb", groups: "approver" });
  assert.equal(f.holds["H-1"].status, "released"); assert.equal(f.holds["H-1"].releasedBy, "kb"); assert.equal(f.holds["H-5"].status, "open");
  await assert.rejects(s.decide("H-1", { decision: "approve", by: "kb", groups: "approver" }), (e) => e.status === 409);
});
