import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../src/service.mjs";
import { stubAgent } from "../src/agent.mjs";
import { createServer } from "../src/server.mjs";
import { createKillSwitch } from "../src/killswitch.mjs";
import { createAuthz } from "../src/authz.mjs";
import { fakes } from "./fakes.mjs";

const admin = { "x-forwarded-user": "sec-oncall", "x-forwarded-groups": "platform-security" };

async function serve() {
  const f = fakes();
  const service = createService({ agent: stubAgent(f.mcp), erp: f.erp, stages: ["credit"], killSwitch: createKillSwitch({ initial: 0 }) });
  const server = createServer(service, { authz: createAuthz({ mode: "enforce", gatewaySecret: "gw-secret" }) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = (headers) => fetch(`${base}/api/admin/killswitch`, { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ tier: 1, reason: "drill" }) });
  return { put, service, close: () => server.close() };
}

test("forged identity headers cannot change the kill switch without the gateway secret", async () => {
  const s = await serve();
  try {
    assert.equal((await s.put(admin)).status, 401);
    assert.equal((await s.put({ ...admin, "x-gateway-secret": "wrong" })).status, 401);
    assert.equal(s.service.killSwitch.get().tier, 0);
  } finally { s.close(); }
});

test("through the gateway the security group can still change it, others cannot", async () => {
  const s = await serve();
  try {
    assert.equal((await s.put({ "x-forwarded-user": "kb", "x-forwarded-groups": "approver", "x-gateway-secret": "gw-secret" })).status, 403);
    assert.equal((await s.put({ ...admin, "x-gateway-secret": "gw-secret" })).status, 200);
    assert.equal(s.service.killSwitch.get().tier, 1);
  } finally { s.close(); }
});
