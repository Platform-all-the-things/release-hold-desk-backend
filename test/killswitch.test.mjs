import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../src/service.mjs";
import { stubAgent } from "../src/agent.mjs";
import { createServer } from "../src/server.mjs";
import { createKillSwitch } from "../src/killswitch.mjs";
import { fakes } from "./fakes.mjs";

const admin = { "x-forwarded-user": "sec-oncall", "x-forwarded-groups": "platform-security" };
function stack(initial = 0) {
  const f = fakes();
  const service = createService({ agent: stubAgent(f.mcp), erp: f.erp, stages: ["credit", "pricing"], killSwitch: createKillSwitch({ initial }) });
  return { ...f, service };
}
async function serve(service) {
  const server = createServer(service);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, body, headers = {}) => fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { call, close: () => server.close() };
}

test("tier 1 refuses release in the ERP but still recommends and rejects", async () => {
  const { service, holds } = stack();
  await service.recommend("H-1");
  service.killSwitch.set(1, { by: "sec", reason: "drill" });
  await assert.rejects(service.decide("H-1", { decision: "approve", by: "kb" }), /kill switch engaged \(writes\)/);
  assert.equal(holds["H-1"].status, "open");
  await service.recommend("H-2");
  await service.decide("H-2", { decision: "reject", by: "kb" });
});
test("tier 2 also refuses new recommendations", async () => {
  const { service } = stack();
  service.killSwitch.set(2, { by: "sec", reason: "drill" });
  await assert.rejects(service.recommend("H-1"), /kill switch engaged \(agent\)/);
  assert.ok((await service.listHolds()).length > 0);
});
test("tier 3 refuses everything except audit", async () => {
  const { service } = stack();
  service.killSwitch.set(3, { by: "sec", reason: "incident" });
  await assert.rejects(service.listHolds(), /halt/);
  await assert.rejects(service.recommend("H-1"), /halt/);
  await assert.rejects(service.decide("H-1", { decision: "reject", by: "kb" }), /halt/);
  assert.ok(service.audit().some((e) => e.event === "kill_switch" && e.tier === "halt"));
});
test("reset to tier 0 restores operation", async () => {
  const { service } = stack();
  service.killSwitch.set(3, { by: "sec", reason: "x" });
  service.killSwitch.set(0, { by: "sec" });
  await service.recommend("H-1");
});
test("engaging needs identity and a reason; bad tiers refused", async () => {
  const { service } = stack();
  assert.throws(() => service.killSwitch.set(1, { by: "sec" }), /reason/);
  assert.throws(() => service.killSwitch.set(1, { reason: "x" }), /identity/);
  assert.throws(() => service.killSwitch.set(7, { by: "sec", reason: "x" }), /tier/);
});
test("an invalid initial tier fails closed", () => {
  assert.equal(createKillSwitch({ initial: 9 }).get().tier, 3);
});
test("blocked calls are audited and counted, and the tier is a metric", async () => {
  const { service } = stack();
  service.killSwitch.set(1, { by: "sec", reason: "drill" });
  await assert.rejects(service.decide("H-1", { decision: "approve", by: "kb" }));
  assert.ok(service.audit().some((e) => e.event === "blocked" && e.action === "release"));
  const text = service.metrics.render();
  assert.match(text, /holddesk_kill_switch_tier 1/);
  assert.match(text, /holddesk_kill_switch_blocked_total\{action="release"\} 1/);
});
test("HTTP: switch needs identity and the security group, takes effect on the next request", async () => {
  const { service, holds } = stack();
  const s = await serve(service);
  try {
    assert.equal((await s.call("PUT", "/api/admin/killswitch", { tier: 1, reason: "x" })).status, 401);
    assert.equal((await s.call("PUT", "/api/admin/killswitch", { tier: 1, reason: "x" }, { "x-forwarded-user": "kb", "x-forwarded-groups": "approvers" })).status, 403);
    assert.equal((await s.call("POST", "/api/holds/H-1/recommend")).status, 200);
    const t0 = Date.now();
    assert.equal((await s.call("PUT", "/api/admin/killswitch", { tier: 1, reason: "drill" }, admin)).status, 200);
    const r = await s.call("POST", "/api/holds/H-1/decision", { decision: "approve" }, { "x-forwarded-user": "kb" });
    assert.equal(r.status, 503);
    assert.ok(Date.now() - t0 < 1000, "takes effect within a second");
    assert.equal(holds["H-1"].status, "open");
    assert.equal((await (await s.call("GET", "/api/admin/killswitch")).json()).name, "writes");
  } finally { s.close(); }
});
