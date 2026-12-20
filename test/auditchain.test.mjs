import { test } from "node:test";
import assert from "node:assert/strict";
import { chain, verifyChain, GENESIS } from "../src/auditchain.mjs";
import { createService } from "../src/service.mjs";

const build = (n) => { const out = []; for (let i = 0; i < n; i++) out.push(chain({ at: `t${i}`, event: `e${i}`, by: "x" }, out[out.length - 1])); return out; };

test("a chain verifies and reports its head", () => {
  const c = build(5);
  assert.equal(c[0].prev, GENESIS);
  const v = verifyChain(c);
  assert.equal(v.ok, true); assert.equal(v.length, 5); assert.equal(v.head, c[4].hash);
  assert.deepEqual(verifyChain([]), { ok: true, length: 0, head: GENESIS });
});
test("editing an entry is detected at that entry", () => {
  const c = build(5); c[2] = { ...c[2], by: "someone-else" };
  const v = verifyChain(c); assert.equal(v.ok, false); assert.equal(v.brokenAt, 2); assert.match(v.reason, /edited/);
});
test("removing, inserting and reordering are detected", () => {
  const c = build(5);
  assert.equal(verifyChain([c[0], c[1], c[3], c[4]]).ok, false);
  assert.equal(verifyChain([c[0], c[1], { ...c[1] }, c[2]]).ok, false);
  assert.equal(verifyChain([c[1], c[0], c[2]]).ok, false);
});
test("a forged edit that recomputes its own hash still breaks the next entry", () => {
  const c = build(4);
  const forged = chain({ at: "t1", event: "forged", by: "x" }, c[0]);
  const v = verifyChain([c[0], forged, c[2], c[3]]);
  assert.equal(v.ok, false); assert.equal(v.brokenAt, 2); assert.match(v.reason, /previous hash/);
});
test("an anchored head proves truncation or rewriting", () => {
  const c = build(5);
  assert.equal(verifyChain(c, { anchor: c[3].hash }).ok, true);
  assert.equal(verifyChain(c.slice(0, 3), { anchor: c[3].hash }).ok, false);
  const rewritten = build(5).map((e, i) => (i === 0 ? chain({ at: "t0", event: "different" }) : e));
  assert.equal(verifyChain(rewritten, { anchor: c[3].hash }).ok, false);
});
test("the service chains every audit entry, and tampering with what it returned is detected", async () => {
  const erp = { get: async () => ({ items: [] }), post: async () => ({}) };
  const service = createService({ agent: { recommend: async () => ({ recommendation: "keep_hold", rationale: "r", evidence: [] }) }, erp });
  service.killSwitch.set(0, { by: "sec", reason: "drill" });
  service.killSwitch.set(1, { by: "sec", reason: "drill 2" });
  const entries = service.audit();
  assert.ok(entries.length >= 2);
  assert.equal(service.verifyAudit().ok, true);
  assert.equal(verifyChain(entries).ok, true);
  const edited = entries.map((e) => ({ ...e })); edited[0].by = "mallory";
  assert.equal(verifyChain(edited).ok, false);
  assert.equal(service.verifyAudit(service.verifyAudit().head).ok, true);
});
