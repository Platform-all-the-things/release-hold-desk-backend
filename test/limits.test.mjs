import { test } from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter, createBreaker } from "../src/limits.mjs";
import { createService } from "../src/service.mjs";

test("the rate limit allows the burst, refuses the next call with a retry time, and refills over time", () => {
  let t = 0; const l = createRateLimiter({ perMinute: 6, burst: 3, nowMs: () => t });
  assert.ok(l.take("a").ok && l.take("a").ok && l.take("a").ok);
  const r = l.take("a"); assert.equal(r.ok, false); assert.ok(r.retryAfterSeconds >= 1 && r.retryAfterSeconds <= 10);
  assert.ok(l.take("b").ok, "another agent has its own bucket");
  t = 10_000; assert.ok(l.take("a").ok, "one token refilled after 10s at 6 per minute");
  assert.equal(l.take("a").ok, false);
});
test("no limit configured means no limit", () => { const l = createRateLimiter({ perMinute: 0 }); for (let i = 0; i < 1000; i++) assert.ok(l.take("a").ok); });

const boom = async () => { throw new Error("model down"); };
test("the breaker opens after the threshold, refuses without calling, then allows one trial and closes on success", async () => {
  let t = 0, calls = 0; const b = createBreaker({ threshold: 2, openMs: 1000, nowMs: () => t });
  for (let i = 0; i < 2; i++) await assert.rejects(b.run("a", async () => { calls++; throw new Error("x"); }), /x/);
  assert.equal(b.state("a"), "open");
  await assert.rejects(b.run("a", async () => { calls++; }), (e) => e.status === 503 && /circuit open/.test(e.message));
  assert.equal(calls, 2, "an open circuit must not call the agent");
  t = 1500; assert.equal(b.state("a"), "half-open");
  assert.equal(await b.run("a", async () => { calls++; return { ok: 1 }; }).then((r) => r.ok), 1);
  assert.equal(b.state("a"), "closed");
});
test("a failed trial reopens the circuit, and only one trial runs at a time", async () => {
  let t = 0; const b = createBreaker({ threshold: 1, openMs: 1000, nowMs: () => t });
  await assert.rejects(b.run("a", boom)); t = 1500;
  let release; const slow = b.run("a", () => new Promise((res) => { release = res; }));
  await assert.rejects(b.run("a", async () => 1), /circuit open/);
  release({ ok: 1 }); await slow;
  await assert.rejects(b.run("a", boom)); t = 3000; await assert.rejects(b.run("a", boom));
  assert.equal(b.state("a"), "open");
});
test("a degraded answer counts as a failure and other agents are unaffected", async () => {
  const b = createBreaker({ threshold: 2, openMs: 1000 });
  await b.run("a", async () => ({ degraded: "model failed" })); await b.run("a", async () => ({ degraded: "model failed" }));
  assert.equal(b.state("a"), "open"); assert.equal(b.state("b"), "closed");
});
test("a success resets the failure count", async () => {
  const b = createBreaker({ threshold: 2, openMs: 1000 });
  await assert.rejects(b.run("a", boom)); await b.run("a", async () => ({})); await assert.rejects(b.run("a", boom));
  assert.equal(b.state("a"), "closed");
});

function svc(agent, limits) {
  const erp = { get: async () => ({ id: "H-1", status: "open", stage: "credit" }), post: async () => ({}) };
  return createService({ agent, erp, limits });
}
test("through the service: the 4th call in a burst of 3 is refused with 429 and audited; the agent was not called", async () => {
  let calls = 0; const s = svc({ recommend: async () => { calls++; return { recommendation: "keep_hold", rationale: "r", evidence: [] }; } }, { perMinute: 3, burst: 3 });
  for (let i = 0; i < 3; i++) await s.recommend("H-1", { refresh: true });
  await assert.rejects(s.recommend("H-1", { refresh: true }), (e) => e.status === 429 && e.retryAfterSeconds >= 1);
  assert.equal(calls, 3);
  assert.ok(s.audit().some((a) => a.event === "refused" && a.reason === "rate_limited"));
});
test("through the service: a failing agent trips the breaker and later calls get 503 without reaching it", async () => {
  let calls = 0; const s = svc({ recommend: async () => { calls++; throw new Error("down"); } }, { breakerThreshold: 2, breakerOpenMs: 60000 });
  await assert.rejects(s.recommend("H-1"), /down/); await assert.rejects(s.recommend("H-1"), /down/);
  await assert.rejects(s.recommend("H-1"), (e) => e.status === 503);
  assert.equal(calls, 2);
});
