import test from "node:test";
import assert from "node:assert/strict";
import { llmAgent, litellmClient, parseModelJson } from "../src/llm.mjs";
import { fakes, skillSet } from "./fakes.mjs";

const reply = (obj) => ({ complete: async () => (typeof obj === "string" ? obj : JSON.stringify(obj)) });
const good = (r) => ({ recommendation: r, rationale: "because", evidence: [] });

test("valid model answer passes through", async () => {
  const { mcp } = fakes();
  const out = await llmAgent({ mcp, llm: reply(good("release")), skills: skillSet }).recommend({ holdId: "H-1", stage: "credit" });
  assert.equal(out.recommendation, "release");
});
test("a model release is downgraded when the stage rules say keep hold", async () => {
  const { mcp } = fakes();
  const out = await llmAgent({ mcp, llm: reply(good("release")), skills: skillSet }).recommend({ holdId: "H-2", stage: "credit" });
  assert.equal(out.recommendation, "escalate");
  assert.match(out.rationale, /stage rules say keep hold/);
});
test("fails closed on bad JSON, bad contract values and model errors", async () => {
  const { mcp } = fakes();
  for (const llm of [reply("not json"), reply({ recommendation: "auto_release", rationale: "x" }), { complete: async () => { throw new Error("boom"); } }]) {
    const out = await llmAgent({ mcp, llm, skills: skillSet }).recommend({ holdId: "H-1", stage: "credit" });
    assert.equal(out.recommendation, "escalate");
    assert.match(out.rationale, /person must review/);
  }
});
test("the model sees the stage prompt and the ERP facts", async () => {
  const { mcp } = fakes();
  let seen;
  const llm = { complete: async (system, user) => { seen = { system, user }; return JSON.stringify(good("escalate")); } };
  await llmAgent({ mcp, llm, skills: skillSet }).recommend({ holdId: "H-7", stage: "pricing" });
  assert.equal(seen.system, "pricing prompt");
  assert.match(seen.user, /"discountPct":13/);
});
test("LiteLLM client sends a route name with the bearer key", async () => {
  let req;
  const fetchImpl = async (url, init) => { req = { url, init }; return { ok: true, json: async () => ({ choices: [{ message: { content: "{}" } }] }) }; };
  await litellmClient({ baseUrl: "http://litellm:4000", apiKey: "k", route: "default", fetchImpl }).complete("s", "u");
  assert.equal(req.url, "http://litellm:4000/v1/chat/completions");
  assert.equal(JSON.parse(req.init.body).model, "default");
  assert.equal(req.init.headers.authorization, "Bearer k");
});
test("temperature is omitted unless configured", async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ choices: [{ message: { content: "{}" } }] }) }; };
  await litellmClient({ baseUrl: "http://x", fetchImpl }).complete("s", "u");
  await litellmClient({ baseUrl: "http://x", temperature: 0, fetchImpl }).complete("s", "u");
  assert.equal("temperature" in bodies[0], false);
  assert.equal(bodies[1].temperature, 0);
});
test("accepts fenced or wrapped JSON from the model, rejects prose", async () => {
  const obj = { recommendation: "keep_hold", rationale: "r", evidence: [] };
  assert.deepEqual(parseModelJson("```json\n" + JSON.stringify(obj) + "\n```"), obj);
  assert.deepEqual(parseModelJson("Here you go:\n" + JSON.stringify(obj) + "\nDone."), obj);
  assert.throws(() => parseModelJson("I recommend keeping the hold."));
  const { mcp } = fakes();
  const out = await llmAgent({ mcp, llm: reply("```json\n" + JSON.stringify(good("keep_hold")) + "\n```"), skills: skillSet }).recommend({ holdId: "H-2", stage: "credit" });
  assert.equal(out.recommendation, "keep_hold");
});

const okReply = { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "{}" } }] }) };
const scripted = (...steps) => { const f = async () => { f.calls++; const s = steps.shift(); if (s instanceof Error) throw s; return s; }; f.calls = 0; return f; };
const client = (fetchImpl, extra = {}) => litellmClient({ baseUrl: "http://x", retryDelayMs: 1, fetchImpl, ...extra });
test("the model gateway being unreachable is retried once", async () => {
  for (const first of [new TypeError("fetch failed"), { ok: false, status: 502 }, { ok: false, status: 503 }, { ok: false, status: 504 }]) {
    const f = scripted(first, okReply);
    assert.equal(await client(f).complete("s", "u"), "{}");
    assert.equal(f.calls, 2);
  }
  const down = scripted({ ok: false, status: 503 }, { ok: false, status: 503 }, okReply);
  await assert.rejects(client(down).complete("s", "u"), /responded 503/);
  assert.equal(down.calls, 2, "one retry, not more");
});
test("provider errors and timeouts are not retried", async () => {
  for (const status of [400, 401, 429, 500]) {
    const f = scripted({ ok: false, status }, okReply);
    await assert.rejects(client(f).complete("s", "u"), new RegExp(`responded ${status}`));
    assert.equal(f.calls, 1);
  }
  let calls = 0;
  const hang = (_u, { signal }) => { calls++; return new Promise((_r, reject) => signal.addEventListener("abort", () => reject(signal.reason))); };
  const alive = setTimeout(() => {}, 1000);   // AbortSignal.timeout does not keep the process running
  await assert.rejects(client(hang, { timeoutMs: 20 }).complete("s", "u"), /timeout/i);
  clearTimeout(alive);
  assert.equal(calls, 1);
});

test("token usage reported by the gateway is passed to onUsage", async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 120, completion_tokens: 30 } }) });
  const seen = [];
  await litellmClient({ baseUrl: "http://x", fetchImpl, onUsage: (u) => seen.push(u) }).complete("s", "u");
  assert.deepEqual(seen, [{ promptTokens: 120, completionTokens: 30 }]);
});
