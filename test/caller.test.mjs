import test from "node:test";
import assert from "node:assert/strict";
import { roleFromGroups, callerStore, callerHeaders } from "../src/caller.mjs";
import { mcpClient } from "../src/agent.mjs";
import { createTelemetry } from "../src/telemetry.mjs";

test("role comes from gateway groups; highest wins; unknown gives none", () => {
  assert.equal(roleFromGroups("clerk"), "clerk");
  assert.equal(roleFromGroups("clerk, approver"), "approver");
  assert.equal(roleFromGroups("staff"), "");
  assert.equal(roleFromGroups(undefined), "");
});
test("default role applies only when configured and valid", () => {
  assert.equal(roleFromGroups("", "approver"), "approver");
  assert.equal(roleFromGroups("", "root"), "");
});
test("MCP calls carry the caller role and the agent name", async () => {
  const seen = [];
  const f = async (_u, init) => { seen.push(init.headers); return { json: async () => ({ result: { structuredContent: {} } }) }; };
  const t = createTelemetry({ env: {} });
  const mcp = mcpClient("http://x", f, t);
  await callerStore.run({ role: "clerk" }, () => t.withSpan("invoke_agent hold-desk-credit", { attributes: { "gen_ai.agent.name": "hold-desk-credit" } }, () => mcp.call("get_hold", { holdId: "H-1" })));
  assert.equal(seen[0]["x-user-role"], "clerk");
  assert.equal(seen[0]["x-agent-name"], "hold-desk-credit");
});
test("no caller means no role header (the tool server then fails closed)", async () => {
  assert.deepEqual(callerHeaders(), {});
});
