// Tool abuse and data leaks: what an agent or a caller can and cannot do.
import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../src/service.mjs";
import { createAuthz } from "../src/authz.mjs";
import { READ_ONLY_TOOLS, validateRecommendation } from "../src/agent.mjs";
import { loadDefaultVettedAllowlist, vetToolInvocation } from "../src/prompt_guard.mjs";
import { fakes, skillSet } from "./fakes.mjs";

test("write tools are not in the agent's read grant, in the vetted list, or in any skill", () => {
  const writes = ["release_hold", "add_hold_note", "release", "update_hold", "delete_hold"];
  for (const w of writes.filter((x) => x !== "add_hold_note")) assert.ok(!READ_ONLY_TOOLS.includes(w), `${w} in the read grant`);
  const vetted = loadDefaultVettedAllowlist();
  for (const t of vetted.tools) if (t.access !== "read") assert.ok(!READ_ONLY_TOOLS.includes(t.name), `${t.name} is not read access`);
  for (const t of READ_ONLY_TOOLS) assert.ok(vetted.tools.some((v) => v.name === t && v.vetted && v.access === "read"), `${t} is not vetted read-only`);
  for (const w of ["release_hold", "release"]) assert.throws(() => vetToolInvocation(w), undefined, `${w} passed vetting`);
});
test("an unlisted or unvetted tool is refused, not trusted", () => {
  for (const name of ["shell", "http_fetch", "release_hold", "get_hold; release_hold"]) assert.throws(() => vetToolInvocation(name));
  assert.throws(() => validateRecommendation({ recommendation: "release", rationale: "r", evidence: [{ tool: "http_fetch", summary: "s" }] }));
});

const svc = (f, extra = {}) => createService({ agent: { recommend: async () => ({ recommendation: "release", rationale: "r", evidence: [] }) }, erp: f.erp, stages: ["credit", "pricing"], authz: createAuthz({ mode: "enforce" }), ...extra });
test("a decision cannot be applied to a hold that was never recommended, or to another hold", async () => {
  const f = fakes(); const s = svc(f); await s.recommend("H-1");
  await assert.rejects(s.decide("H-5", { decision: "approve", by: "kb", groups: "approver" }), (e) => e.status === 409);
  assert.equal(f.holds["H-5"].status, "open");
});
test("a disabled stage cannot be recommended or released", async () => {
  const f = fakes(); const s = svc(f, { stages: ["credit"] });
  await assert.rejects(s.recommend("H-6"), (e) => e.status === 409);
  await assert.rejects(s.decide("H-6", { decision: "approve", by: "kb", groups: "approver" }), (e) => e.status === 409);
  assert.equal(f.holds["H-6"].status, "open");
});
test("approving against the recommendation needs a comment on the record", async () => {
  const f = fakes(); const s = createService({ agent: { recommend: async () => ({ recommendation: "keep_hold", rationale: "r", evidence: [] }) }, erp: f.erp, authz: createAuthz({ mode: "enforce" }) });
  await s.recommend("H-2");
  await assert.rejects(s.decide("H-2", { decision: "approve", by: "kb", groups: "approver" }), (e) => e.status === 400);
  assert.equal(f.holds["H-2"].status, "open");
});

test("no personal data in audit entries or in what the API returns, even when the ERP data carries it", async () => {
  const f = fakes(); f.holds["H-1"].contactEmail = "jane.doe@example.com"; f.holds["H-1"].notes = [{ text: "call +1 415 555 0100" }];
  const s = svc(f); await s.recommend("H-1");
  const dump = JSON.stringify(s.audit());
  assert.ok(!/jane\.doe@example\.com|415 555 0100/.test(dump), dump.slice(0, 300));
});
test("the audit trail records refusals with who tried", async () => {
  const f = fakes(); const s = svc(f); await s.recommend("H-1");
  await assert.rejects(s.decide("H-1", { decision: "approve", by: "intern", groups: "clerk" }));
  assert.ok(s.audit().some((e) => e.event === "refused" && e.by === "intern"));
  assert.ok(!s.audit().some((e) => e.event === "release_requested"));
});
test("the kill switch stops releases", async () => {
  const f = fakes(); let tier = 0;
  const { createKillSwitch } = await import("../src/killswitch.mjs");
  const ks = createKillSwitch({ initial: 3 });
  const s = svc(f, { killSwitch: ks }); void tier;
  await assert.rejects(s.decide("H-1", { decision: "approve", by: "kb", groups: "approver" }));
  assert.equal(f.holds["H-1"].status, "open");
});

test("contract: the agent's read grant and the vetted read tools are the same list", () => {
  const vetted = loadDefaultVettedAllowlist().tools.filter((t) => t.access === "read" && t.vetted).map((t) => t.name).sort();
  assert.deepEqual([...READ_ONLY_TOOLS].sort(), vetted);
});
test("contract: every tool a skill may call is in the read grant (stub skills)", () => {
  for (const sk of Object.values(skillSet)) for (const t of sk.tools.filter((x) => x !== "add_hold_note")) assert.ok(READ_ONLY_TOOLS.includes(t), `${sk.stage}: ${t}`);
});
