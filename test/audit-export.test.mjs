import test from "node:test";
import assert from "node:assert/strict";
import { pgAuditStore } from "../src/auditstore-pg.mjs";
import { createService } from "../src/service.mjs";
import { createServer } from "../src/server.mjs";
import { createAuthz } from "../src/authz.mjs";
import { stubAgent } from "../src/agent.mjs";
import { fakes } from "./fakes.mjs";

function fakePool() {
  const rows = []; const p = { rows };
  p.query = async (sql, args) => {
    if (/^INSERT/.test(sql)) {
      const [writer, seqs, entries, hashes] = args; let rowCount = 0;
      seqs.forEach((seq, i) => {
        const old = rows.find((r) => r.writer === writer && r.seq === seq);
        if (!old) rows.push({ writer, seq, entry: entries[i], hash: hashes[i] });
        if (!old || old.hash === hashes[i]) rowCount++;
      });
      return { rows: [], rowCount };
    }
    if (/^SELECT/.test(sql)) return { rows: [...rows].sort((a, b) => a.writer.localeCompare(b.writer) || a.seq - b.seq).map((r) => ({ writer: r.writer, entry: r.entry })) };
    if (/^DELETE/.test(sql)) {
      const newest = new Map();
      for (const r of rows) newest.set(r.writer, Math.max(newest.get(r.writer) || 0, Date.parse(JSON.parse(r.entry).at)));
      const gone = new Set([...newest].filter(([w, t]) => w !== args[1] && t < Date.parse(args[0])).map(([w]) => w));
      const out = rows.filter((r) => gone.has(r.writer)); for (const r of out) rows.splice(rows.indexOf(r), 1);
      return { rows: out.map((r) => ({ writer: r.writer })) };
    }
    return { rows: [] };
  };
  return p;
}
const make = (pool, writer, nowIso) => {
  const f = fakes(); const store = pgAuditStore({ pool, writer });
  const authz = createAuthz({ mode: "enforce", auditGroup: "auditor", gatewaySecret: "gw-audit-secret" });
  const service = createService({ agent: stubAgent(f.mcp), erp: f.erp, authz, auditStore: store, now: nowIso ? () => nowIso : undefined });
  return { ...f, store, service, authz, gw: { "x-gateway-secret": "gw-audit-secret" } };
};
const get = async (server, path, headers = {}) => {
  await new Promise((r) => server.listen(0, r));
  try { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers }); return { status: res.status, text: await res.text() }; }
  finally { server.close(); }
};

test("export returns a manifest and every entry of every replica, each chain verified", async () => {
  const pool = fakePool(); const a = make(pool, "pod-a-1"); const b = make(pool, "pod-b-1");
  await a.service.recommend("H-1"); await b.service.recommend("H-2");
  const r = await get(createServer(a.service, { authz: a.authz, retentionDays: 365 }), "/api/audit/export", { ...a.gw, "x-forwarded-user": "aud", "x-forwarded-groups": "auditor" });
  assert.equal(r.status, 200);
  const lines = r.text.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "manifest"); assert.equal(lines[0].retentionDays, 365); assert.equal(lines[0].ok, true);
  assert.equal(lines[0].chains.length, 2);
  assert.equal(lines.filter((l) => l.type === "entry").length, lines[0].total);
  assert.ok(lines.some((l) => l.event === "audit_exported" && l.by === "aud"), "the export itself is recorded");
});
test("a tampered row shows up as a failed chain in the manifest", async () => {
  const pool = fakePool(); const a = make(pool, "pod-a-1");
  await a.service.recommend("H-1");
  pool.rows[0].entry = pool.rows[0].entry.replace("H-1", "H-9");
  const r = await get(createServer(a.service, { authz: a.authz }), "/api/audit/export", { ...a.gw, "x-forwarded-user": "aud", "x-forwarded-groups": "auditor" });
  assert.equal(JSON.parse(r.text.split("\n")[0]).ok, false);
});
test("negative: no identity -> 401, wrong group -> 403 and the refusal is audited", async () => {
  const pool = fakePool(); const a = make(pool, "pod-a-1");
  const srv = () => createServer(a.service, { authz: a.authz });
  assert.equal((await get(srv(), "/api/audit/export", a.gw)).status, 401);
  assert.equal((await get(srv(), "/api/audit/export", { ...a.gw, "x-forwarded-user": "kb", "x-forwarded-groups": "approver" })).status, 403);
  assert.ok(a.service.audit().some((e) => e.event === "refused" && e.reason === "audit_export_not_authorized"));
});
test("retention deletes whole finished chains older than the limit and keeps the rest verifiable", async () => {
  const pool = fakePool();
  const old = make(pool, "pod-old-1", "2020-01-01T00:00:00.000Z"); await old.service.recommend("H-1");
  const recent = make(pool, "pod-recent-1", new Date().toISOString()); await recent.service.recommend("H-2");
  const mine = make(pool, "pod-now-1", "2020-01-01T00:00:00.000Z"); await mine.service.recommend("H-1");
  const r = await mine.store.pruneExpired(365);
  assert.equal(r.deletedChains, 1);
  assert.deepEqual([...new Set(pool.rows.map((x) => x.writer))].sort(), ["pod-now-1", "pod-recent-1"], "own chain is never pruned");
  assert.equal((await mine.store.verifyStored()).ok, true);
  assert.deepEqual(await mine.store.pruneExpired(0), { deletedChains: 0 }, "0 keeps everything");
});
