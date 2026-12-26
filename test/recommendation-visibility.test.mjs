import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../src/service.mjs";
import { stubAgent } from "../src/agent.mjs";
import { callerStore } from "../src/caller.mjs";
import { fakes } from "./fakes.mjs";

const as = (role, fn) => callerStore.run({ role }, fn);
function stack() {
  const f = fakes();
  return createService({ agent: stubAgent(f.mcp), erp: f.erp });
}

test("a clerk repeating an approver's recommendation gets the verdict but not the reasoning", async () => {
  const service = stack();
  const full = await as("approver", () => service.recommend("H-2"));
  assert.ok(full.rationale && full.evidence.length > 0);
  const seen = await as("clerk", () => service.recommend("H-2"));
  assert.equal(seen.recommendation, full.recommendation);
  assert.equal(seen.rationale, null);
  assert.deepEqual(seen.evidence, []);
  assert.equal(seen.withheld, true);
});

test("GET holds hides the reasoning of a higher-role recommendation from a lower role and from no role", async () => {
  const service = stack();
  await as("approver", () => service.recommend("H-2"));
  for (const role of ["clerk", ""]) {
    const h = (await as(role, () => service.listHolds())).find((x) => x.id === "H-2");
    assert.equal(h.recommendation.recommendation, "keep_hold");
    assert.equal(h.recommendation.rationale, null, `role "${role}"`);
    assert.deepEqual(h.recommendation.evidence, []);
  }
});

test("the same or a higher role still sees the full reasoning", async () => {
  const service = stack();
  await as("clerk", () => service.recommend("H-2"));
  for (const role of ["clerk", "approver", "auditor"]) {
    const h = (await as(role, () => service.listHolds())).find((x) => x.id === "H-2");
    assert.ok(h.recommendation.rationale, role);
    assert.ok(!h.recommendation.withheld);
  }
});

test("the stored recommendation is not altered by a restricted view", async () => {
  const service = stack();
  await as("approver", () => service.recommend("H-2"));
  await as("clerk", () => service.listHolds());
  const h = (await as("approver", () => service.listHolds())).find((x) => x.id === "H-2");
  assert.ok(h.recommendation.rationale);
});
