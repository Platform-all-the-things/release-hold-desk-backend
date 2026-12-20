import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadSkill, validateSkill, gatherContext } from "../src/skills.mjs";
import { llmAgent } from "../src/llm.mjs";
import { fakes, skillSet } from "./fakes.mjs";

const sha = (t) => createHash("sha256").update(t).digest("hex");
const files = (prompt, meta) => (p) => (p.endsWith(".md") ? prompt : JSON.stringify(meta));
const meta = (prompt, extra = {}) => ({ name: "hold-desk-credit", version: "0.1.0", tools: ["get_hold"], maxToolCalls: 2,
  context: [{ id: "hold", tool: "get_hold", args: { holdId: "$holdId" } }], promptSha256: sha(prompt), ...extra });
const recorder = () => { const calls = []; return { calls, mcp: { call: async (n, a) => { calls.push([n, a]); return n === "get_hold" ? { orderId: "SO-1", customerId: "C-1" } : { ok: n }; } } }; };

test("a skill loads when the prompt checksum matches", () => {
  const s = loadSkill("/x", "credit", files("hello", meta("hello")));
  assert.equal(s.prompt, "hello");
  assert.deepEqual(s.tools, ["get_hold"]);
});
test("a changed prompt (checksum mismatch) is refused at load", () => {
  assert.throws(() => loadSkill("/x", "credit", files("tampered", meta("original"))), /checksum does not match/);
});
test("context steps follow the skill, not the backend", async () => {
  const { calls, mcp } = recorder();
  const skill = validateSkill({ stage: "credit", prompt: "p", tools: ["get_hold", "get_order"], maxToolCalls: 3,
    context: [{ id: "hold", tool: "get_hold", args: { holdId: "$holdId" } }, { id: "order", tool: "get_order", args: { orderId: "$hold.orderId" } }] });
  const facts = await gatherContext(skill, mcp, "H-9");
  assert.deepEqual(calls, [["get_hold", { holdId: "H-9" }], ["get_order", { orderId: "SO-1" }]]);
  assert.deepEqual(Object.keys(facts), ["hold", "order"]);
});
test("a tool outside the grant is refused and never called", async () => {
  const { calls, mcp } = recorder();
  const skill = { stage: "credit", prompt: "p", tools: ["get_hold"], maxToolCalls: 3, context: [{ id: "c", tool: "get_customer_credit", args: { customerId: "C-1" } }] };
  await assert.rejects(gatherContext(skill, mcp, "H-1"), /not granted/);
  assert.equal(calls.length, 0);
});
test("the tool-call budget is enforced", async () => {
  const { mcp } = recorder();
  const skill = { stage: "credit", prompt: "p", tools: ["get_hold"], maxToolCalls: 1, context: [{ id: "a", tool: "get_hold", args: { holdId: "$holdId" } }, { id: "b", tool: "get_hold", args: { holdId: "$holdId" } }] };
  await assert.rejects(gatherContext(skill, mcp, "H-1"), /exceeded/);
});
test("a skill whose context exceeds its budget or grant is invalid", () => {
  assert.throws(() => validateSkill({ stage: "s", tools: ["get_hold"], maxToolCalls: 1, context: [{ id: "a", tool: "get_hold" }, { id: "b", tool: "get_hold" }] }), /more steps/);
  assert.throws(() => validateSkill({ stage: "s", tools: ["get_hold"], maxToolCalls: 2, context: [{ id: "a", tool: "get_order" }] }), /not granted/);
  assert.throws(() => validateSkill({ stage: "s", tools: [], maxToolCalls: 2, context: [] }), /no tool grant/);
});
test("a reference to something not yet read is refused", async () => {
  const { mcp } = recorder();
  const skill = { stage: "s", prompt: "p", tools: ["get_order"], maxToolCalls: 2, context: [{ id: "o", tool: "get_order", args: { orderId: "$hold.orderId" } }] };
  await assert.rejects(gatherContext(skill, mcp, "H-1"), /refers to nothing/);
});
test("the agent escalates (fails closed) when its skill asks for an ungranted tool", async () => {
  const f = fakes();
  const bad = { ...skillSet.credit, context: [{ id: "x", tool: "list_customer_invoices", args: { customerId: "C-1001" } }] };
  const out = await llmAgent({ mcp: f.mcp, llm: { complete: async () => "{}" }, skills: { credit: bad } }).recommend({ holdId: "H-1", stage: "credit" });
  assert.equal(out.recommendation, "escalate");
  assert.match(out.degraded, /not granted/);
});
