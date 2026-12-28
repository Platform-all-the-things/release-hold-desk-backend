import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createService } from "../src/service.mjs";
import { stubAgent } from "../src/agent.mjs";
import { createServer } from "../src/server.mjs";
import { createSharedKillSwitch, k8sConfigMapStore } from "../src/killswitch-shared.mjs";
import { fakes } from "./fakes.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const admin = { "x-forwarded-user": "sec-oncall", "x-forwarded-groups": "platform-security" };

// A stand-in for the Kubernetes API: one ConfigMap, GET and merge-PATCH, a bearer token check, and an outage switch.
async function fakeK8s() {
  const state = { data: { state: JSON.stringify({ tier: 0, name: "off", reason: null, by: null, at: "t0" }) }, down: false, seenAuth: [], reads: 0 };
  const server = http.createServer(async (req, res) => {
    state.seenAuth.push(req.headers.authorization);
    if (state.down) { res.writeHead(500); return res.end("{}"); }
    if (req.headers.authorization !== "Bearer sa-token") { res.writeHead(401); return res.end("{}"); }
    if (req.url !== "/api/v1/namespaces/hold-desk/configmaps/hold-desk-killswitch") { res.writeHead(404); return res.end("{}"); }
    if (req.method === "GET") { state.reads++; res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ data: state.data })); }
    if (req.method === "PATCH" && req.headers["content-type"] === "application/merge-patch+json") {
      let raw = ""; for await (const c of req) raw += c;
      Object.assign(state.data, JSON.parse(raw).data); res.writeHead(200); return res.end("{}");
    }
    res.writeHead(405); res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { state, apiBase: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const replica = (api, over = {}) => {
  const ks = createSharedKillSwitch({ store: k8sConfigMapStore({ name: "hold-desk-killswitch", namespace: "hold-desk", apiBase: api.apiBase, token: "sa-token", timeoutMs: 500 }), pollMs: 20, maxStaleMs: 150, ...over }).start();
  const f = fakes();
  const service = createService({ agent: stubAgent(f.mcp), erp: f.erp, stages: ["credit"], killSwitch: ks });
  return { ks, service, holds: f.holds };
};
async function serve(service) {
  const server = createServer(service);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { call: (method, path, body, headers = {}) => fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined }), close: () => server.close() };
}

test("engaging the switch on one replica stops the other replica within a poll interval", async () => {
  const api = await fakeK8s(); const a = replica(api), b = replica(api);
  try {
    await Promise.all([a.ks.refresh(), b.ks.refresh()]);
    const sa = await serve(a.service), sb = await serve(b.service);
    assert.equal((await sb.call("POST", "/api/holds/H-1/recommend")).status, 200);
    const r = await sa.call("PUT", "/api/admin/killswitch", { tier: 2, reason: "drill" }, admin);
    assert.equal(r.status, 200);
    await sleep(120);   // several polls
    const blocked = await sb.call("POST", "/api/holds/H-2/recommend");
    assert.equal(blocked.status, 503);
    assert.match((await blocked.json()).error, /kill switch engaged \(agent\)/);
    assert.equal(b.ks.get().by, "sec-oncall");
    sa.close(); sb.close();
  } finally { a.ks.stop(); b.ks.stop(); api.close(); }
});
test("release is refused on every replica at tier 1, and lifting it on one lifts it everywhere", async () => {
  const api = await fakeK8s(); const a = replica(api), b = replica(api);
  try {
    await Promise.all([a.ks.refresh(), b.ks.refresh()]);
    await a.service.recommend("H-1");
    await a.service.killSwitch.set(1, { by: "sec", reason: "drill" });
    await sleep(100);
    assert.equal(b.ks.blocks("release"), true);
    await b.service.killSwitch.set(0, { by: "sec" });
    await sleep(100);
    assert.equal(a.ks.blocks("release"), false);
  } finally { a.ks.stop(); b.ks.stop(); api.close(); }
});
test("a replica that cannot reach the store fails closed to halt, and recovers when it can", async () => {
  const api = await fakeK8s(); const a = replica(api);
  try {
    await sleep(60); assert.equal(a.ks.get().tier, 0);
    api.state.down = true;
    await sleep(300);
    assert.equal(a.ks.get().tier, 3); assert.match(a.ks.get().reason, /unreachable/);
    assert.equal(a.ks.blocks("recommend"), true);
    assert.equal(a.ks.blocks("audit"), false);
    api.state.down = false;
    await sleep(100);
    assert.equal(a.ks.get().tier, 0);
  } finally { a.ks.stop(); api.close(); }
});
test("a change the store cannot take is refused, not applied to one pod", async () => {
  const api = await fakeK8s(); const a = replica(api);
  try {
    api.state.down = true;
    await assert.rejects(a.ks.set(2, { by: "sec", reason: "x" }), (e) => e.status === 503 && /not applied/.test(e.message));
    api.state.down = false;
    await sleep(60);
    assert.equal(a.ks.get().tier, 0);
  } finally { a.ks.stop(); api.close(); }
});
test("missing or corrupt shared state fails closed", async () => {
  const api = await fakeK8s(); const a = replica(api);
  try {
    api.state.data.state = JSON.stringify({ tier: 9 });
    await sleep(80); assert.equal(a.ks.get().tier, 3); assert.match(a.ks.get().reason, /invalid/);
    delete api.state.data.state;
    await sleep(80); assert.equal(a.ks.get().tier, 3); assert.match(a.ks.get().reason, /missing/);
  } finally { a.ks.stop(); api.close(); }
});
test("the store call carries the service account token and a wrong token is not accepted", async () => {
  const api = await fakeK8s();
  try {
    const good = k8sConfigMapStore({ name: "hold-desk-killswitch", namespace: "hold-desk", apiBase: api.apiBase, token: "sa-token" });
    assert.equal((await good.read()).tier, 0);
    const bad = k8sConfigMapStore({ name: "hold-desk-killswitch", namespace: "hold-desk", apiBase: api.apiBase, token: "stolen" });
    await assert.rejects(bad.read(), /401/);
  } finally { api.close(); }
});
test("only the security group can change the shared switch, same as the local one", async () => {
  const api = await fakeK8s(); const a = replica(api);
  try {
    const s = await serve(a.service);
    assert.equal((await s.call("PUT", "/api/admin/killswitch", { tier: 3, reason: "x" }, { "x-forwarded-user": "kb", "x-forwarded-groups": "approver" })).status, 403);
    assert.equal(a.ks.get().tier, 0); s.close();
  } finally { a.ks.stop(); api.close(); }
});
test("the kill switch gauge follows a change made on another replica", async () => {
  const api = await fakeK8s(); const a = replica(api), b = replica(api);
  try {
    const sb = await serve(b.service); const bBase = null; void bBase;
    await a.service.killSwitch.set(2, { by: "sec", reason: "drill" });
    await sleep(100);
    b.service.syncKillSwitchMetric();
    assert.match(b.service.metrics.render(), /holddesk_kill_switch_tier 2/);
    sb.close();
  } finally { a.ks.stop(); b.ks.stop(); api.close(); }
});
