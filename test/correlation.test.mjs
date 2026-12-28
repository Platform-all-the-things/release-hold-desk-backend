import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../src/service.mjs";
import { stubAgent, httpAgent } from "../src/agent.mjs";
import { createServer } from "../src/server.mjs";
import { correlationId, correlationStore } from "../src/correlation.mjs";
import { fakes } from "./fakes.mjs";

async function withServer(fn) {
  const f = fakes();
  const service = createService({ agent: stubAgent(f.mcp), erp: f.erp });
  const server = createServer(service);
  await new Promise((r) => server.listen(0, r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, service); } finally { server.close(); }
}

test("a well formed x-correlation-id is kept, echoed and written on every audit entry of the request", async () => {
  await withServer(async (base, service) => {
    const r = await fetch(`${base}/api/holds/H-1/recommend`, { method: "POST", headers: { "x-correlation-id": "req-abc-12345" } });
    assert.equal(r.headers.get("x-correlation-id"), "req-abc-12345");
    await fetch(`${base}/api/holds/H-1/decision`, { method: "POST", body: JSON.stringify({ decision: "approve" }), headers: { "content-type": "application/json", "x-forwarded-user": "kb", "x-correlation-id": "req-def-67890" } });
    const all = service.audit();
    assert.deepEqual(all.map((a) => [a.event, a.correlationId]), [["recommended", "req-abc-12345"], ["release_requested", "req-def-67890"], ["decided", "req-def-67890"]]);
    const one = await (await fetch(`${base}/api/audit?correlationId=req-def-67890`)).json();
    assert.deepEqual(one.items.map((a) => a.event), ["release_requested", "decided"]);
  });
});
test("without a header an id is generated, and it differs per request", async () => {
  await withServer(async (base) => {
    const a = (await fetch(`${base}/healthz`)).headers.get("x-correlation-id");
    const b = (await fetch(`${base}/healthz`)).headers.get("x-correlation-id");
    assert.match(a, /^[0-9a-f-]{36}$/);
    assert.notEqual(a, b);
  });
});
test("a malformed id is replaced, so a caller cannot forge or inject into the audit trail", () => {
  for (const bad of ["short", "has space in it 123", "line\nbreak-12345", "x".repeat(65), "<script>alert(1)</script>", undefined, ""]) {
    const id = correlationId(bad);
    assert.notEqual(id, bad);
    assert.match(id, /^[0-9a-f-]{36}$/);
  }
});
test("the id is sent to the agent service", async () => {
  let seen;
  const agent = httpAgent("http://agent", async (_u, init) => { seen = init.headers; return { ok: true, json: async () => ({ recommendation: "release", rationale: "ok" }) }; });
  await correlationStore.run({ id: "trace-me-123456" }, () => agent.recommend({ holdId: "H-1", stage: "credit" }));
  assert.equal(seen["x-correlation-id"], "trace-me-123456");
});
test("audit entries cannot be changed through the returned list", async () => {
  await withServer(async (base, service) => {
    await fetch(`${base}/api/holds/H-1/recommend`, { method: "POST" });
    service.audit()[0].event = "tampered";
    service.audit().pop();
    assert.equal(service.audit()[0].event, "recommended");
  });
});

test("a caller's id that looks like personal data is replaced, not logged or refused", () => {
  assert.notEqual(correlationId("4111-1111-1111-1111"), "4111-1111-1111-1111");
  assert.equal(correlationId("3f2a9c1e-1234-4567-8901-ab12cd34ef56"), "3f2a9c1e-1234-4567-8901-ab12cd34ef56");
});
