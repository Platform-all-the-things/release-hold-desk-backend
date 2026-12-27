import test from "node:test";
import assert from "node:assert/strict";
import { creditRules, stubAgent } from "../src/agent.mjs";

const cust = { creditLimit: 1000, openExposure: 100, riskTier: "A", overdueCount: 0, overdueAmount: 0 };
const order = { total: 50, currency: "USD" };

test("full data inside the limit still releases", () => {
  assert.equal(creditRules(cust, order).recommendation, "release");
});

test("overdue still keeps the hold", () => {
  assert.equal(creditRules({ ...cust, overdueCount: 2, overdueAmount: 10 }, order).recommendation, "keep_hold");
});

test("a caller whose role hides the credit fields never gets release", () => {
  const stripped = { id: "C-1", name: "Acme", region: "EMEA" };
  assert.equal(creditRules(stripped, { currency: "USD" }).recommendation, "escalate");
  assert.equal(creditRules({ ...cust, riskTier: undefined }, order).recommendation, "escalate");
  assert.equal(creditRules({ ...cust, openExposure: undefined }, order).recommendation, "escalate");
  assert.equal(creditRules(cust, { currency: "USD" }).recommendation, "escalate");
  assert.equal(creditRules(cust, { ...order, total: NaN }).recommendation, "escalate");
  assert.equal(creditRules(undefined, undefined).recommendation, "escalate");
});

test("stubAgent escalates when the tool server withholds the credit fields", async () => {
  const mcp = { call: async (name) => ({ get_hold: { id: "H-1", customerId: "C-1", orderId: "O-1" }, get_customer_credit: { id: "C-1", name: "Acme" }, get_order: { id: "O-1", currency: "USD" } })[name] };
  const out = await stubAgent(mcp).recommend({ holdId: "H-1", stage: "credit" });
  assert.equal(out.recommendation, "escalate");
});
