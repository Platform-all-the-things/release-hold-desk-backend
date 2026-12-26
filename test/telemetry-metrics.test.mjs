import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../src/service.mjs";
import { stubAgent, mcpClient } from "../src/agent.mjs";
import { llmAgent, litellmClient } from "../src/llm.mjs";
import { createTelemetry } from "../src/telemetry.mjs";
import { createServer } from "../src/server.mjs";
import { fakes, skillSet } from "./fakes.mjs";

const ENV = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", OTEL_SERVICE_NAME: "hold-desk-backend", OTEL_RESOURCE_ATTRIBUTES: "org.profile=release,org.owner=platform-foundation,org.repo=release-hold-desk-backend" };
const val = (text, line) => { const m = text.split("\n").find((l) => l.startsWith(line + " ") || l === line); return m ? Number(m.slice(line.length + 1)) : undefined; };

function stack(extra = {}) {
  const f = fakes(); let t = 1_000_000;
  const service = createService({ agent: stubAgent(f.mcp), erp: f.erp, stages: ["credit", "pricing"], nowMs: () => t, ...extra });
  return { ...f, service, advance: (s) => { t += s * 1000; } };
}

test("approval metrics follow the contract names and counts", async () => {
  const { service, advance } = stack();
  await service.recommend("H-1"); await service.recommend("H-6"); await service.recommend("H-2");
  let m = service.metrics.render();
  assert.equal(val(m, 'holddesk_recommendations_total{stage="credit"}'), 2);
  assert.equal(val(m, 'holddesk_recommendations_total{stage="pricing"}'), 1);
  assert.equal(val(m, "holddesk_pending_approvals"), 3);
  advance(30);
  await service.decide("H-1", { decision: "approve", by: "kb" });
  await service.decide("H-2", { decision: "reject", by: "kb" });
  m = service.metrics.render();
  assert.equal(val(m, "holddesk_pending_approvals"), 1);
  assert.equal(val(m, 'holddesk_approval_decisions_total{decision="approved"}'), 1);
  assert.equal(val(m, 'holddesk_approval_decisions_total{decision="rejected"}'), 1);
  assert.equal(val(m, 'holddesk_approval_decisions_total{decision="expired"}'), 0);
  assert.equal(val(m, "holddesk_approval_wait_seconds_count"), 2);
  assert.equal(val(m, "holddesk_approval_wait_seconds_sum"), 60);
  assert.equal(val(m, 'holddesk_approval_wait_seconds_bucket{le="60"}'), 2);
  assert.equal(val(m, 'holddesk_approval_wait_seconds_bucket{le="15"}'), 0);
  assert.equal(val(m, "holddesk_unapproved_release_attempts_total"), 0);
});
test("unapproved release attempts are counted and refused", async () => {
  const { service, holds } = stack();
  await assert.rejects(service.decide("H-1", { decision: "approve", by: "kb" }), /no recommendation/);
  await service.recommend("H-1");
  await assert.rejects(service.decide("H-1", { decision: "approve" }), /identity/);
  await service.decide("H-1", { decision: "approve", by: "kb" });
  await assert.rejects(service.decide("H-1", { decision: "approve", by: "kb" }), /already decided/);
  assert.equal(val(service.metrics.render(), "holddesk_unapproved_release_attempts_total"), 3);
  assert.equal(holds["H-1"].status, "released");
});
test("recommendations expire after the TTL and cannot be approved", async () => {
  const { service, advance, holds } = stack({ approvalTtlSeconds: 3600 });
  await service.recommend("H-1");
  advance(3601);
  await assert.rejects(service.decide("H-1", { decision: "approve", by: "kb" }), /expired/);
  const m = service.metrics.render();
  assert.equal(val(m, 'holddesk_approval_decisions_total{decision="expired"}'), 1);
  assert.equal(val(m, "holddesk_pending_approvals"), 0);
  assert.equal(holds["H-1"].status, "open");
});
test("/metrics is served as Prometheus text", async () => {
  const { service } = stack();
  const server = createServer(service);
  await new Promise((r) => server.listen(0, r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/metrics`);
    assert.match(r.headers.get("content-type"), /text\/plain/);
    assert.match(await r.text(), /# TYPE holddesk_pending_approvals gauge/);
  } finally { server.close(); }
});
test("an agent run is one invoke_agent span with tool and model child spans in the same trace", async () => {
  const posts = [];
  const telemetry = createTelemetry({ env: ENV, fetchImpl: async (u, i) => { posts.push(JSON.parse(i.body)); return { ok: true }; } });
  const f = fakes();
  // Tool server stand-in speaking MCP, and a model stand-in, both over fetch so the clients run for real.
  const mcpFetch = async (url, init) => { const b = JSON.parse(init.body); return { json: async () => ({ result: { structuredContent: await f.mcp.call(b.params.name, b.params.arguments) } }) }; };
  const modelFetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ recommendation: "release", rationale: "ok", evidence: [] }) } }] }) });
  const mcp = mcpClient("http://mcp", mcpFetch, telemetry);
  const llm = litellmClient({ baseUrl: "http://llm", route: "default", fetchImpl: modelFetch, telemetry });
  const service = createService({ agent: llmAgent({ mcp, llm, skills: skillSet }), erp: f.erp, stages: ["credit"], telemetry });
  await service.recommend("H-1");
  await telemetry.flush();
  const spans = posts.flatMap((p) => p.resourceSpans[0].scopeSpans[0].spans);
  const attr = (s, k) => s.attributes.find((a) => a.key === k)?.value.stringValue;
  const run = spans.find((s) => s.name === "invoke_agent hold-desk-credit");
  assert.equal(attr(run, "gen_ai.operation.name"), "invoke_agent");
  assert.equal(attr(run, "gen_ai.agent.name"), "hold-desk-credit");
  const tool = spans.find((s) => s.name === "execute_tool get_customer_credit");
  assert.equal(attr(tool, "gen_ai.operation.name"), "execute_tool");
  assert.equal(attr(tool, "gen_ai.tool.name"), "get_customer_credit");
  assert.equal(attr(tool, "gen_ai.agent.name"), "hold-desk-credit");
  const chat = spans.find((s) => s.name === "chat default");
  assert.equal(attr(chat, "gen_ai.request.model"), "default");
  assert.equal(attr(chat, "gen_ai.agent.name"), "hold-desk-credit");
  for (const s of [tool, chat]) assert.equal(s.traceId, run.traceId);
  assert.equal(run.status.code, 0);
  assert.ok(posts[0].resourceSpans[0].resource.attributes.some((a) => a.key === "org.owner"));
});
test("a failed model path marks the run span as error and the answer is escalate without leaking the flag", async () => {
  const posts = [];
  const telemetry = createTelemetry({ env: ENV, fetchImpl: async (u, i) => { posts.push(JSON.parse(i.body)); return { ok: true }; } });
  const f = fakes();
  const llm = { complete: async () => { throw new Error("boom"); } };
  const service = createService({ agent: llmAgent({ mcp: f.mcp, llm, skills: skillSet }), erp: f.erp, stages: ["credit"], telemetry });
  const rec = await service.recommend("H-1");
  await telemetry.flush();
  assert.equal(rec.recommendation, "escalate");
  assert.equal("degraded" in rec, false);
  const run = posts[0].resourceSpans[0].scopeSpans[0].spans.find((s) => s.name === "invoke_agent hold-desk-credit");
  assert.equal(run.status.code, 2);
});

test("agreement with the agent and model cost are exported", async () => {
  const { service } = stack();
  await service.recommend("H-1");   // within limit: release
  await service.decide("H-1", { decision: "approve", by: "kb" });
  await service.recommend("H-2");   // over limit: not release
  await service.decide("H-2", { decision: "approve", by: "kb", comment: "customer paid" });
  service.metrics.modelUsage({ promptTokens: 1200, completionTokens: 300, costUsd: 0.0042 });
  const m = service.metrics.render();
  assert.equal(val(m, 'holddesk_agent_decisions_total{recommendation="release",decision="approved"}'), 1);
  assert.equal(val(m, 'holddesk_agent_decisions_total{recommendation="keep_hold",decision="approved"}'), 1);
  assert.equal(val(m, "holddesk_model_calls_total"), 1);
  assert.equal(val(m, 'holddesk_model_tokens_total{kind="prompt"}'), 1200);
  assert.equal(val(m, "holddesk_model_cost_usd_total"), 0.0042);
});

test("approving against the recommendation without a comment is refused but is not counted as a breach", async () => {
  const { service } = stack();
  await service.recommend("H-2");   // over its credit limit: the agent does not recommend release
  await assert.rejects(service.decide("H-2", { decision: "approve", by: "kb" }), /needs a comment/);
  assert.equal(val(service.metrics.render(), "holddesk_unapproved_release_attempts_total"), 0);
});
test("database_up follows the store ping, is bounded when the database hangs, and is absent without a database", async () => {
  let ping = async () => {};
  const { service } = stack({ recStore: { ping: () => ping(), listPending: async () => [] } });
  assert.equal(await service.checkDatabase(), true);
  assert.equal(val(service.metrics.render(), "holddesk_database_up"), 1);
  ping = async () => { throw new Error("connection refused"); };
  assert.equal(await service.checkDatabase(), false);
  assert.equal(val(service.metrics.render(), "holddesk_database_up"), 0);
  ping = () => new Promise(() => {});
  assert.equal(await service.checkDatabase(20), false);
  const plain = stack().service;
  assert.equal(await plain.checkDatabase(), null);
  assert.equal(val(plain.metrics.render(), "holddesk_database_up"), undefined);
});
