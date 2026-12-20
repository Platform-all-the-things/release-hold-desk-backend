import { test } from "node:test";
import assert from "node:assert/strict";
import { validateRecommendation, READ_ONLY_TOOLS } from "../src/agent.mjs";

const good = { recommendation: "release", rationale: "ok", evidence: [{ tool: "get_hold", summary: "s" }] };

test("a well-formed recommendation passes unchanged", () => {
  assert.deepEqual(validateRecommendation(good), good);
});

test("no write tool is ever in the read-only grant", () => {
  for (const t of READ_ONLY_TOOLS) assert.match(t, /^(get|list)_/);
});

test("unexpected top-level fields are refused (no smuggled action)", () => {
  assert.throws(() => validateRecommendation({ ...good, action: "release_hold" }), /unexpected fields: action/);
});

test("evidence citing a tool outside the read-only grant is refused", () => {
  assert.throws(() => validateRecommendation({ ...good, evidence: [{ tool: "release_hold", summary: "x" }] }), /outside the read-only grant/);
});

test("evidence items are exact objects with bounded string summaries", () => {
  assert.throws(() => validateRecommendation({ ...good, evidence: [{ tool: "get_hold", summary: "s", exec: "x" }] }), /unexpected fields/);
  assert.throws(() => validateRecommendation({ ...good, evidence: [{ tool: "get_hold", summary: 5 }] }), /summary/);
  assert.throws(() => validateRecommendation({ ...good, evidence: [{ tool: "get_hold", summary: "x".repeat(501) }] }), /summary/);
  assert.throws(() => validateRecommendation({ ...good, evidence: ["get_hold"] }), /not an object/);
  assert.throws(() => validateRecommendation({ ...good, evidence: Array(21).fill(good.evidence[0]) }), /at most 20/);
});

test("rationale and recommendation are checked", () => {
  assert.throws(() => validateRecommendation({ ...good, recommendation: "approve" }), /invalid recommendation/);
  assert.throws(() => validateRecommendation({ ...good, rationale: "  " }), /no rationale/);
  assert.throws(() => validateRecommendation({ ...good, rationale: "x".repeat(2001) }), /too long/);
  assert.throws(() => validateRecommendation([good]), /invalid recommendation/);
  assert.throws(() => validateRecommendation(null), /invalid recommendation/);
});
