// ERP adapter contract. Any ERP (the mock today, a client's sandbox later) must satisfy what the backend relies on.
// It discovers its own test hold from the list endpoint, so it needs no fixed ids, and it only releases a hold the
// contract itself picked. Run:  ERP_URL=http://localhost:8080 node --test contract/
import { test } from "node:test";
import assert from "node:assert/strict";
import { erpClient } from "../src/erp.mjs";

const BASE = process.env.ERP_URL;
if (!BASE) throw new Error("ERP_URL is required");
const erp = erpClient(BASE);
const raw = (method, path, body) => fetch(BASE + path, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

let hold;
test("listing open holds returns items with the fields the backend reads", async () => {
  const list = await erp.get("/v1/holds?status=open&stage=credit");
  assert.ok(Array.isArray(list.items) && list.items.length > 0, "the ERP needs at least one open credit hold to run the contract");
  for (const h of list.items) { for (const k of ["id", "orderId", "customerId", "stage", "status"]) assert.ok(h[k] !== undefined, `hold.${k}`); assert.equal(h.status, "open"); assert.equal(h.stage, "credit"); }
  hold = list.items[0];
});
test("a hold is readable by id and matches the list entry", async () => {
  const h = await erp.get(`/v1/holds/${encodeURIComponent(hold.id)}`);
  assert.equal(h.id, hold.id); assert.equal(h.status, "open");
});
test("the order and customer a hold points to are readable", async () => {
  const o = await erp.get(`/v1/orders/${encodeURIComponent(hold.orderId)}`);
  assert.equal(o.id, hold.orderId); assert.ok(typeof o.total === "number");
  const c = await erp.get(`/v1/customers/${encodeURIComponent(hold.customerId)}`);
  assert.ok(["creditLimit", "openExposure", "riskTier", "overdueCount", "overdueAmount"].every((k) => c[k] !== undefined), "customer credit fields");
  const inv = await erp.get(`/v1/customers/${encodeURIComponent(hold.customerId)}/invoices`);
  assert.ok(Array.isArray(inv.items));
});
test("an unknown hold is a 404, not a crash or an empty success", async () => {
  const r = await raw("GET", "/v1/holds/does-not-exist-0000"); assert.equal(r.status, 404);
});
test("a note can be added and does not change the hold's status", async () => {
  const r = await raw("POST", `/v1/holds/${encodeURIComponent(hold.id)}/notes`, { author: "contract-test", text: "adapter contract note" });
  assert.ok(r.status >= 200 && r.status < 300, `status ${r.status}`);
  assert.equal((await erp.get(`/v1/holds/${encodeURIComponent(hold.id)}`)).status, "open");
});
test("release is refused without who and why, and the hold stays open", async () => {
  for (const body of [{}, { releasedBy: "x" }, { reason: "y" }]) {
    const r = await raw("POST", `/v1/holds/${encodeURIComponent(hold.id)}/release`, body); assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal((await erp.get(`/v1/holds/${encodeURIComponent(hold.id)}`)).status, "open");
});
test("release works once with who and why, then the hold is no longer open, and a second release is refused", async () => {
  const r = await raw("POST", `/v1/holds/${encodeURIComponent(hold.id)}/release`, { releasedBy: "contract-approver", reason: "adapter contract" });
  assert.ok(r.status >= 200 && r.status < 300, `status ${r.status}`);
  const after = await erp.get(`/v1/holds/${encodeURIComponent(hold.id)}`);
  assert.notEqual(after.status, "open"); assert.equal(after.releasedBy, "contract-approver");
  const again = await raw("POST", `/v1/holds/${encodeURIComponent(hold.id)}/release`, { releasedBy: "contract-approver", reason: "again" });
  assert.equal(again.status, 409);
  const open = await erp.get("/v1/holds?status=open&stage=credit");
  assert.ok(!open.items.some((h) => h.id === hold.id), "a released hold must leave the open list");
});
