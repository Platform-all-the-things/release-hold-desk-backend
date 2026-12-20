import test from "node:test";
import assert from "node:assert/strict";
import { createTelemetry, parseResourceAttributes, parseTraceparent, KIND } from "../src/telemetry.mjs";

const ENV = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/",
  OTEL_SERVICE_NAME: "svc",
  OTEL_RESOURCE_ATTRIBUTES: "service.version=0.1.0,deployment.environment.name=staging,org.profile=release,org.owner=platform-foundation,org.repo=r",
};
function capture() {
  const posts = [];
  return { posts, fetchImpl: async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: true }; } };
}

test("resource attributes include the org.* set from the environment", () => {
  const a = parseResourceAttributes(ENV);
  for (const k of ["service.name", "service.version", "deployment.environment.name", "org.profile", "org.owner", "org.repo"]) assert.ok(a[k], k);
});
test("spans nest, share a trace and export as OTLP JSON with resource attributes", async () => {
  const c = capture(); const t = createTelemetry({ env: ENV, fetchImpl: c.fetchImpl });
  await t.withSpan("outer", { attributes: { "gen_ai.operation.name": "invoke_agent" } }, async () => {
    await t.withSpan("inner", { kind: KIND.CLIENT, attributes: { n: 3 } }, async () => {});
  });
  await t.flush();
  const rs = c.posts[0].body.resourceSpans[0];
  assert.equal(c.posts[0].url, "http://collector:4318/v1/traces");
  assert.ok(rs.resource.attributes.some((a) => a.key === "org.repo" && a.value.stringValue === "r"));
  const [inner, outer] = rs.scopeSpans[0].spans;   // inner ends first
  assert.equal(inner.traceId, outer.traceId);
  assert.equal(inner.parentSpanId, outer.spanId);
  assert.equal(outer.parentSpanId, undefined);
  assert.match(outer.traceId, /^[0-9a-f]{32}$/); assert.match(outer.spanId, /^[0-9a-f]{16}$/);
});
test("errors set the span status and rethrow; setError marks without throwing", async () => {
  const c = capture(); const t = createTelemetry({ env: ENV, fetchImpl: c.fetchImpl });
  await assert.rejects(t.withSpan("boom", {}, async () => { throw new Error("bad"); }), /bad/);
  await t.withSpan("soft", {}, async (s) => s.setError("fell back"));
  await t.flush();
  const spans = c.posts[0].body.resourceSpans[0].scopeSpans[0].spans;
  assert.deepEqual(spans.map((s) => s.status.code), [2, 2]);
});
test("traceparent: injected for callees, accepted as remote parent", async () => {
  const c = capture(); const t = createTelemetry({ env: ENV, fetchImpl: c.fetchImpl });
  assert.deepEqual(t.traceHeaders(), {});
  let header;
  await t.withSpan("client", {}, async () => { header = t.traceHeaders().traceparent; });
  const remote = parseTraceparent(header);
  assert.ok(remote);
  await t.withSpan("server", { kind: KIND.SERVER, parent: remote }, async () => {});
  await t.flush();
  const [client, server] = c.posts[0].body.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(server.traceId, client.traceId);
  assert.equal(server.parentSpanId, client.spanId);
  assert.equal(parseTraceparent("garbage"), null);
});
test("no endpoint means nothing is sent; export failures never throw", async () => {
  const c = capture(); const t = createTelemetry({ env: { ...ENV, OTEL_EXPORTER_OTLP_ENDPOINT: "" }, fetchImpl: c.fetchImpl });
  await t.withSpan("x", {}, async () => {}); await t.flush();
  assert.equal(c.posts.length, 0);
  const bad = createTelemetry({ env: ENV, fetchImpl: async () => { throw new Error("down"); } });
  await bad.withSpan("x", {}, async () => {}); await bad.flush();
});

test("personal data never leaves in a span: names, attributes, set attributes and error messages are redacted", async () => {
  const c = capture(); const t = createTelemetry({ env: ENV, fetchImpl: c.fetchImpl });
  await assert.rejects(t.withSpan("lookup jane.doe@example.com", { attributes: { who: "jane.doe@example.com", acct: "ACCT-99887766", count: 3 } }, async (s) => {
    s.setAttribute("phone", "+65 6123 4567");
    throw new Error("failed for jane.doe@example.com, IBAN DE89370400440532013000");
  }));
  await t.flush();
  const body = JSON.stringify(c.posts[0].body);
  for (const leaked of ["jane.doe@example.com", "ACCT-99887766", "6123 4567", "DE89370400440532013000"]) assert.ok(!body.includes(leaked), `${leaked} leaked into the exported span`);
  assert.ok(body.includes("[REDACTED:EMAIL]") && body.includes("[REDACTED:ACCOUNT]") && body.includes("[REDACTED:PHONE]"));
  const span = c.posts[0].body.resourceSpans[0].scopeSpans[0].spans[0];
  assert.ok(span.attributes.some((a) => a.key === "count" && (a.value.intValue === "3" || a.value.intValue === 3 || a.value.doubleValue === 3)), "non-string attributes are untouched");
});
