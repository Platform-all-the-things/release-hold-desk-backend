import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../src/service.mjs";
import { stubAgent, validateRecommendation } from "../src/agent.mjs";
import { createServer } from "../src/server.mjs";
import { fakes } from "./fakes.mjs";

function stack() {
  const f = fakes();
  return { ...f, service: createService({ agent: stubAgent(f.mcp), erp: f.erp, stages: ["credit", "pricing"] }) };
}

test("stub agent recommends per credit rules", async () => {
  const { service } = stack();
  assert.equal((await service.recommend("H-1")).recommendation, "release");
  assert.equal((await service.recommend("H-2")).recommendation, "keep_hold");
  assert.equal((await service.recommend("H-4")).recommendation, "keep_hold");
  assert.equal((await service.recommend("H-5")).recommendation, "escalate");
});
test("a recommendation alone never releases", async () => {
  const { service, holds } = stack();
  await service.recommend("H-1");
  assert.equal(holds["H-1"].status, "open");
});
test("approval needs identity, a recommendation, and releases in the ERP", async () => {
  const { service, holds } = stack();
  await assert.rejects(service.decide("H-1", { decision: "approve", by: "kb" }), /no recommendation/);
  await service.recommend("H-1");
  await assert.rejects(service.decide("H-1", { decision: "approve" }), /identity/);
  await service.decide("H-1", { decision: "approve", by: "kb" });
  assert.equal(holds["H-1"].status, "released");
  assert.equal(holds["H-1"].releasedBy, "kb");
  await assert.rejects(service.decide("H-1", { decision: "approve", by: "kb" }), /already decided/);
});
test("approving against the recommendation requires a comment", async () => {
  const { service } = stack();
  await service.recommend("H-2");
  await assert.rejects(service.decide("H-2", { decision: "approve", by: "kb" }), /comment/);
  await service.decide("H-2", { decision: "approve", by: "kb", comment: "customer paid by wire" });
});
test("reject leaves the hold open and is audited", async () => {
  const { service, holds } = stack();
  await service.recommend("H-4");
  await service.decide("H-4", { decision: "reject", by: "kb" });
  assert.equal(holds["H-4"].status, "open");
  assert.deepEqual(service.audit().map((a) => a.event), ["recommended", "decided"]);
});
test("HTTP API takes approver identity from the gateway header only", async () => {
  const { service } = stack();
  const server = createServer(service);
  await new Promise((r) => server.listen(0, r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const j = (p, init) => fetch(base + p, init).then(async (r) => [r.status, await r.json()]);
    const rec = await j("/api/holds/H-1/recommend", { method: "POST" });
    assert.equal(rec[0], 200, JSON.stringify(rec[1]));
    const body = JSON.stringify({ decision: "approve", by: "spoofed" });
    assert.equal((await j("/api/holds/H-1/decision", { method: "POST", body, headers: { "content-type": "application/json" } }))[0], 401);
    const ok = await j("/api/holds/H-1/decision", { method: "POST", body, headers: { "content-type": "application/json", "x-forwarded-user": "kb" } });
    assert.equal(ok[1].decision.by, "kb");
  } finally { server.close(); }
});
test("agent contract validation", () => {
  assert.throws(() => validateRecommendation({ recommendation: "auto_release", rationale: "x" }));
  assert.throws(() => validateRecommendation({ recommendation: "release" }));
});

test("pricing stage rules and missing data", async () => {
  const { service } = stack();
  assert.equal((await service.recommend("H-6")).recommendation, "release");
  assert.equal((await service.recommend("H-7")).recommendation, "escalate");
  assert.equal((await service.recommend("H-8")).recommendation, "keep_hold");
  assert.equal((await service.recommend("H-9")).recommendation, "escalate");
});
test("lists holds for every enabled stage only", async () => {
  const f = fakes();
  const both = createService({ agent: stubAgent(f.mcp), erp: f.erp, stages: ["credit", "pricing"] });
  const creditOnly = createService({ agent: stubAgent(f.mcp), erp: f.erp, stages: ["credit"] });
  assert.equal((await both.listHolds()).length, 8);
  assert.equal((await creditOnly.listHolds()).length, 4);
  await assert.rejects(creditOnly.recommend("H-6"), /not enabled/);
});
