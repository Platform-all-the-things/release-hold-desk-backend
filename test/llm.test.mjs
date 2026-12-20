import test from "node:test";
import assert from "node:assert/strict";
import { llmAgent, litellmClient } from "../src/llm.mjs";
import { fakes } from "./fakes.mjs";

const prompts = { credit: "credit prompt", pricing: "pricing prompt" };
const reply = (obj) => ({ complete: async () => (typeof obj === "string" ? obj : JSON.stringify(obj)) });
const good = (r) => ({ recommendation: r, rationale: "because", evidence: [] });

test("valid model answer passes through", async () => {
  const { mcp } = fakes();
  const out = await llmAgent({ mcp, llm: reply(good("release")), prompts }).recommend({ holdId: "H-1", stage: "credit" });
  assert.equal(out.recommendation, "release");
});
test("a model release is downgraded when the stage rules say keep hold", async () => {
  const { mcp } = fakes();
  const out = await llmAgent({ mcp, llm: reply(good("release")), prompts }).recommend({ holdId: "H-2", stage: "credit" });
  assert.equal(out.recommendation, "escalate");
  assert.match(out.rationale, /stage rules say keep hold/);
});
test("fails closed on bad JSON, bad contract values and model errors", async () => {
  const { mcp } = fakes();
  for (const llm of [reply("not json"), reply({ recommendation: "auto_release", rationale: "x" }), { complete: async () => { throw new Error("boom"); } }]) {
    const out = await llmAgent({ mcp, llm, prompts }).recommend({ holdId: "H-1", stage: "credit" });
    assert.equal(out.recommendation, "escalate");
    assert.match(out.rationale, /person must review/);
  }
});
test("the model sees the stage prompt and the ERP facts", async () => {
  const { mcp } = fakes();
  let seen;
  const llm = { complete: async (system, user) => { seen = { system, user }; return JSON.stringify(good("escalate")); } };
  await llmAgent({ mcp, llm, prompts }).recommend({ holdId: "H-7", stage: "pricing" });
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
