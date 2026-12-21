import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthz } from "../src/authz.mjs";
import { createService } from "../src/service.mjs";
import { stubAgent } from "../src/agent.mjs";
import { createServer } from "../src/server.mjs";
import { fileAuditStore } from "../src/auditstore.mjs";
import { verifyChain } from "../src/auditchain.mjs";
import { fakes } from "./fakes.mjs";

const authz = () => createAuthz({ mode: "enforce", allowlist: ["kb", "sam"], gatewaySecret: "s3cret-from-gateway" });
function stack(extra = {}) {
  const f = fakes();
  return { ...f, service: createService({ agent: stubAgent(f.mcp), erp: f.erp, authz: authz(), ...extra }) };
}

test("an approver on the allowlist can approve", async () => {
  const { service, holds } = stack();
  await service.recommend("H-1");
  await service.decide("H-1", { decision: "approve", by: "kb", groups: "approver,clerk" });
  assert.equal(holds["H-1"].status, "released");
});
test("refused: no identity, no approver group, auditor or clerk only, user not on the allowlist", async () => {
  for (const [by, groups, status, re] of [
    [undefined, "approver", 401, /identity/],
    ["kb", "", 403, /approver group/],
    ["kb", "clerk", 403, /approver group/],
    ["kb", "auditor", 403, /approver group/],
    ["mallory", "approver", 403, /allowlist/],
  ]) {
    const { service, holds } = stack();
    await service.recommend("H-1");
    await assert.rejects(service.decide("H-1", { decision: "approve", by, groups }), (e) => e.status === status && re.test(e.message));
    assert.equal(holds["H-1"].status, "open", `${by}/${groups} must not release`);
    const refused = service.audit().find((e) => e.event === "refused" && e.reason === "approver_not_authorized");
    if (by) assert.ok(refused, "the refusal is audited");
  }
});
test("a refused approval is counted as an unapproved release attempt", async () => {
  const { service } = stack();
  await service.recommend("H-1");
  await assert.rejects(service.decide("H-1", { decision: "approve", by: "mallory", groups: "approver" }));
  assert.match(service.metrics.render(), /unapproved_release_attempts_total\{?[^}]*\}? 1|unapproved[^\n]* 1/);
});
test("unknown AUTHZ_MODE is rejected at startup", () => assert.throws(() => createAuthz({ mode: "maybe" }), /AUTHZ_MODE/));

function request(server, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ port: server.address().port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve({ status: res.statusCode, body: d }));
    });
    r.on("error", reject); r.end(JSON.stringify(body || {}));
  });
}
test("HTTP: a forged identity without the gateway secret is refused before anything runs", async () => {
  const { service, holds } = stack();
  await service.recommend("H-1");
  const server = createServer(service, { authz: authz() }); await new Promise((r) => server.listen(0, r));
  try {
    const forged = await request(server, "/api/holds/H-1/decision", { headers: { "x-forwarded-user": "kb", "x-forwarded-groups": "approver" }, body: { decision: "approve" } });
    assert.equal(forged.status, 401);
    assert.equal(holds["H-1"].status, "open");
    const wrong = await request(server, "/api/holds/H-1/decision", { headers: { "x-forwarded-user": "kb", "x-forwarded-groups": "approver", "x-gateway-secret": "guess" }, body: { decision: "approve" } });
    assert.equal(wrong.status, 401);
    const ok = await request(server, "/api/holds/H-1/decision", { headers: { "x-forwarded-user": "kb", "x-forwarded-groups": "approver", "x-gateway-secret": "s3cret-from-gateway" }, body: { decision: "approve" } });
    assert.equal(ok.status, 200);
    assert.equal(holds["H-1"].status, "released");
  } finally { server.close(); }
});

test("the audit trail survives a restart and the chain continues", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "audit-")), "audit.jsonl");
  const a = stack({ auditStore: fileAuditStore(path) });
  await a.service.recommend("H-1");
  await a.service.decide("H-1", { decision: "approve", by: "kb", groups: "approver" });
  const before = a.service.audit().length;
  const b = stack({ auditStore: fileAuditStore(path) });          // a new process loading the same file
  assert.equal(b.service.audit().length, before);
  await b.service.recommend("H-2");
  const entries = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(entries.length, before + 1);
  assert.ok(verifyChain(entries).ok, "one unbroken chain across the restart");
  assert.equal(b.service.verifyAudit().ok, true);
});
test("a tampered audit file stops startup", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "audit-")), "audit.jsonl");
  const a = stack({ auditStore: fileAuditStore(path) });
  await a.service.recommend("H-1");
  await a.service.decide("H-1", { decision: "approve", by: "kb", groups: "approver" });
  writeFileSync(path, readFileSync(path, "utf8").replace('"by":"kb"', '"by":"eve"'));
  assert.throws(() => fileAuditStore(path).load(), /failed chain verification/);
  writeFileSync(path, "not json\n");
  assert.throws(() => fileAuditStore(path).load(), /not valid JSON/);
});
