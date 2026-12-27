import http from "node:http";
import { createService } from "./service.mjs";
import { httpAgent, stubAgent, mcpClient } from "./agent.mjs";
import { erpClient } from "./erp.mjs";
import { createTelemetry } from "./telemetry.mjs";
import { llmAgent, litellmClient } from "./llm.mjs";
import { loadSkill } from "./skills.mjs";
import { createKillSwitch } from "./killswitch.mjs";
import { createSharedKillSwitch, k8sConfigMapStore } from "./killswitch-shared.mjs";
import { correlationStore, correlationId, correlationHeaders } from "./correlation.mjs";
import { callerStore, roleFromGroups } from "./caller.mjs";
import { authzFromEnv } from "./authz.mjs";
import { fileAuditStore } from "./auditstore.mjs";
import { pgAuditStoreFromUrl } from "./auditstore-pg.mjs";
import { pgRecStoreFromUrl } from "./recstore.mjs";

export function createServer(service, { switchGroup = "platform-security", defaultRole = "", authz, retentionDays = 0 } = {}) {
  return http.createServer((req, res) => {
    const id = correlationId(req.headers["x-correlation-id"]);
    res.setHeader("x-correlation-id", id);
    return correlationStore.run({ id }, () => handle(req, res));
  });
  async function handle(req, res) {
    const secHeaders = {
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'",
    };
    const send = (code, body, extra = {}) => { res.writeHead(code, { "content-type": "application/json", ...secHeaders, ...extra }); res.end(JSON.stringify(body)); };
    const requireGateway = () => {
      if (authz && !authz.fromGateway(req.headers)) {
        send(401, { error: "request did not come through the gateway" });
        return false;
      }
      return true;
    };
    const parts = new URL(req.url, "http://x").pathname.split("/").filter(Boolean);
    try {
      if (req.method === "GET" && parts[0] === "healthz") return send(200, { status: "ok" });
      if (req.method === "GET" && parts[0] === "metrics") {
        res.writeHead(200, { "content-type": "text/plain; version=0.0.4", ...secHeaders });
        service.syncKillSwitchMetric();
        // With the database down, skip the pending count: it would only wait for the connection timeout.
        if (await service.checkDatabase() !== false) await service.refreshPending().catch(() => {});   // other replicas may have changed what is pending
        return res.end(service.metrics.render());
      }
      if (parts[0] !== "api") return send(404, { error: "not found" });
      if (!requireGateway()) return;
      if (parts[1] === "admin" && parts[2] === "killswitch" && parts.length === 3) {
        if (req.method === "GET") return send(200, service.killSwitch.get());
        // Fail closed: only members of the switch group may change it (gateway sets both headers).
        const groups = String(req.headers["x-forwarded-groups"] || "").split(",").map((g) => g.trim());
        if (!req.headers["x-forwarded-user"]) return send(401, { error: "identity is required" });
        if (!groups.includes(switchGroup)) return send(403, { error: `kill switch changes need the ${switchGroup} group` });
        if (req.method !== "PUT") return send(405, { error: "method not allowed" });
        let raw = ""; for await (const c of req) { raw += c; if (raw.length > 4096) return send(413, { error: "too large" }); }
        if (raw && !String(req.headers["content-type"] || "").toLowerCase().includes("application/json")) return send(415, { error: "content-type must be application/json" });
        const b = raw ? JSON.parse(raw) : {};
        return send(200, await service.killSwitch.set(b.tier, { by: req.headers["x-forwarded-user"], reason: b.reason }));
      }
      if (req.method === "GET" && parts[1] === "holds" && parts.length === 2) return send(200, { items: await callerStore.run({ role: roleFromGroups(req.headers["x-forwarded-groups"], defaultRole) }, () => service.listHolds()) });
      if (req.method === "GET" && parts[1] === "audit") {
        const may = authz ? authz.canExportAudit({ by: req.headers["x-forwarded-user"], groups: req.headers["x-forwarded-groups"] }) : { ok: true };
        if (!may.ok) { service.exportRefused({ by: req.headers["x-forwarded-user"] }); return send(may.status, { error: may.message }); }
        if (parts[2] === "export" && parts.length === 3) {
          const { chains, rows } = await service.exportAudit({ by: req.headers["x-forwarded-user"] });
          // NDJSON: a manifest line (who, when, retention, per-chain verification), then one line per entry.
          const manifest = { type: "manifest", exportedAt: new Date().toISOString(), exportedBy: req.headers["x-forwarded-user"] || null, retentionDays: retentionDays || null, chains, total: rows.length, ok: chains.every((c) => c.ok) };
          res.writeHead(200, { "content-type": "application/x-ndjson", ...secHeaders });
          return res.end([manifest, ...rows.map((r) => ({ type: "entry", writer: r.writer, ...r.entry }))].map((l) => JSON.stringify(l)).join("\n") + "\n");
        }
        if (parts[2] === "stored" && parts.length === 3) return send(200, await service.verifyStoredAudit());
        if (parts[2] === "verify" && parts.length === 3) return send(200, service.verifyAudit(new URL(req.url, "http://x").searchParams.get("anchor") || undefined));
        if (parts.length === 2) return send(200, { items: service.audit(new URL(req.url, "http://x").searchParams.get("correlationId") || undefined) });
      }
      if (req.method === "POST" && parts[1] === "holds" && parts[3] === "recommend" && parts.length === 4) return send(200, await callerStore.run({ role: roleFromGroups(req.headers["x-forwarded-groups"], defaultRole) }, () => service.recommend(parts[2], { refresh: new URL(req.url, "http://x").searchParams.get("refresh") === "true" })));
      if (req.method === "POST" && parts[1] === "holds" && parts[3] === "decision" && parts.length === 4) {
        let raw = ""; for await (const c of req) { raw += c; if (raw.length > 16384) return send(413, { error: "too large" }); }
        if (raw && !String(req.headers["content-type"] || "").toLowerCase().includes("application/json")) return send(415, { error: "content-type must be application/json" });
        const body = raw ? JSON.parse(raw) : {};
        return send(200, await service.decide(parts[2], { ...body, by: req.headers["x-forwarded-user"], groups: req.headers["x-forwarded-groups"] }));
      }
      return send(404, { error: "not found" });
    } catch (e) {
      const code = e.status || (e instanceof SyntaxError ? 400 : 502);
      const msg = code >= 500 && !e.status ? "upstream request failed" : e.message;
      return send(code, { error: msg }, e.retryAfterSeconds ? { "retry-after": String(e.retryAfterSeconds) } : undefined);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  const stages = (env.STAGES || "credit,pricing").split(",").map((x) => x.trim()).filter(Boolean);
  const telemetry = createTelemetry();
  const erp = erpClient(env.ERP_URL || "http://erp-mock:8080", fetch, () => ({ ...telemetry.traceHeaders(), ...correlationHeaders() }));
  const mcp = mcpClient(env.MCP_URL || "http://hold-desk-mcp:8080", fetch, telemetry);
  // AGENT_MODE: stub (rules only, default) | llm (LiteLLM route + skill prompts) | http (external agent at AGENT_URL, e.g. kagent)
  const mode = env.AGENT_URL ? "http" : env.AGENT_MODE || "stub";
  // Model usage goes to the metrics once the service exists. Prices are USD per million tokens (LLM_PRICE_IN_PER_MTOK / LLM_PRICE_OUT_PER_MTOK); unset = cost 0.
  let usageSink = () => {};
  const priceIn = Number(env.LLM_PRICE_IN_PER_MTOK || 0), priceOut = Number(env.LLM_PRICE_OUT_PER_MTOK || 0);
  const onUsage = (u) => usageSink({ ...u, costUsd: (u.promptTokens * priceIn + u.completionTokens * priceOut) / 1e6 });
  let agent;
  if (mode === "http") agent = httpAgent(env.AGENT_URL, fetch, telemetry);
  else if (mode === "llm") {
    // SKILL_PROMPTS_DIR holds <stage>.md and <stage>.json per stage, mounted from the skill registry.
    // A missing file or a checksum mismatch stops startup: the backend never runs an unverified skill.
    const dir = env.SKILL_PROMPTS_DIR || "/skills";
    const skills = Object.fromEntries(stages.map((st) => [st, loadSkill(dir, st)]));
    agent = llmAgent({ mcp, skills, llm: litellmClient({ baseUrl: env.LITELLM_URL || "http://litellm:4000", apiKey: env.LITELLM_API_KEY, route: env.MODEL_ROUTE || "default", telemetry, onUsage, timeoutMs: Number(env.LLM_TIMEOUT_MS || 90000), temperature: env.LLM_TEMPERATURE === undefined || env.LLM_TEMPERATURE === "" ? undefined : Number(env.LLM_TEMPERATURE) }) });
  } else agent = stubAgent(mcp);
  // KILL_SWITCH_CONFIGMAP set = one switch shared by all replicas, stored in that ConfigMap of POD_NAMESPACE.
  const killSwitch = env.KILL_SWITCH_CONFIGMAP
    ? createSharedKillSwitch({ store: k8sConfigMapStore({ name: env.KILL_SWITCH_CONFIGMAP, namespace: env.POD_NAMESPACE || "default" }), initial: env.KILL_SWITCH_TIER || 0, pollMs: Number(env.KILL_SWITCH_POLL_MS || 2000), maxStaleMs: Number(env.KILL_SWITCH_MAX_STALE_MS || 10000) }).start()
    : createKillSwitch({ initial: env.KILL_SWITCH_TIER || 0 });
  const port = Number(env.PORT || 8080);
  const authz = authzFromEnv(env);
  if (authz.mode === "enforce" && !env.GATEWAY_SHARED_SECRET) {
    throw new Error("GATEWAY_SHARED_SECRET is required when AUTHZ_MODE=enforce");
  }
  // AUDIT_DATABASE_URL = shared Postgres store (several replicas); AUDIT_FILE = one replica on a volume.
  const writer = `${env.POD_NAME || env.HOSTNAME || "local"}-${Date.now()}`;
  const auditStore = env.AUDIT_DATABASE_URL ? await pgAuditStoreFromUrl(env.AUDIT_DATABASE_URL, writer) : env.AUDIT_FILE ? fileAuditStore(env.AUDIT_FILE) : undefined;
  // Pending recommendations go in the same shared database (REC_DATABASE_URL, else AUDIT_DATABASE_URL) so any replica can take the approval.
  const recDbUrl = env.REC_DATABASE_URL || env.AUDIT_DATABASE_URL;
  const recStore = recDbUrl ? await pgRecStoreFromUrl(recDbUrl) : undefined;
  // AUDIT_RETENTION_DAYS (0 = keep forever): finished chains in the shared database older than this are deleted whole.
  const retentionDays = Number(env.AUDIT_RETENTION_DAYS || 0);
  if (retentionDays > 0 && auditStore?.pruneExpired) {
    const prune = () => auditStore.pruneExpired(retentionDays).then((r) => r.deletedChains && console.log(JSON.stringify({ msg: "audit retention", ...r })), (e) => console.error("audit retention failed:", e.message));
    prune(); setInterval(prune, 6 * 3600 * 1000).unref();
  }
  const service = createService({ agent, erp, stages, telemetry, killSwitch, authz, auditStore, recStore, limits: { perMinute: Number(env.AGENT_RATE_LIMIT_PER_MINUTE || 0), burst: Number(env.AGENT_RATE_LIMIT_BURST || 0) || undefined, breakerThreshold: Number(env.AGENT_BREAKER_THRESHOLD || 0), breakerOpenMs: Number(env.AGENT_BREAKER_OPEN_MS || 30000) }, approvalTtlSeconds: Number(env.APPROVAL_TTL_SECONDS || 0) });
  const server = createServer(service, { switchGroup: env.KILL_SWITCH_GROUP || "platform-security", defaultRole: env.DEFAULT_USER_ROLE || "", authz, retentionDays });
  usageSink = (u) => service.metrics.modelUsage(u);
  server.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "hold-desk-backend listening", port, agent: mode, stages })));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(async () => { await telemetry.flush(); process.exit(0); }));
}
