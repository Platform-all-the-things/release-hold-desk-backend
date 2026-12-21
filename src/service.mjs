// Core workflow. Rule: an agent recommendation never releases a hold. Only approve() does,
// and only for a recorded recommendation, by a named person.
import { createMetrics } from "./metrics.mjs";
import { createTelemetry } from "./telemetry.mjs";
import { createKillSwitch } from "./killswitch.mjs";
import { currentCorrelationId } from "./correlation.mjs";
import { redactValue, assertNoPii } from "./pii.mjs";
import { chain, verifyChain } from "./auditchain.mjs";
import { createRateLimiter, createBreaker } from "./limits.mjs";
import { createAuthz } from "./authz.mjs";

export function createService({
  agent, erp, stages = ["credit"],
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
  approvalTtlSeconds = 0,             // 0 = recommendations never expire
  telemetry = createTelemetry({ env: {} }),
  metrics,
  killSwitch = createKillSwitch({ now }),
  authz = createAuthz({ mode: "off" }),   // who may approve; the server passes the enforcing one
  auditStore,                         // optional durable store ({ load, append }); the in-memory trail is seeded from it
  limits = {},                        // { perMinute, burst, breakerThreshold, breakerOpenMs }: per-agent rate limit and circuit breaker, off when unset
}) {
  const limiter = createRateLimiter({ perMinute: limits.perMinute, burst: limits.burst, nowMs });
  const breaker = createBreaker({ threshold: limits.breakerThreshold, openMs: limits.breakerOpenMs, nowMs });
  const recs = new Map();   // holdId -> recommendation record
  const audit = auditStore ? auditStore.load() : [];
  const log = (event, data) => {
    const { value: safeData, types } = redactValue(data);
    const entry = {
      at: now(),
      event,
      correlationId: currentCorrelationId() || null,
      ...safeData,
      ...(types.length > 0 ? { piiRedacted: types } : {}),
    };
    assertNoPii(entry, "audit log");
    const chained = chain(entry, audit[audit.length - 1]);
    auditStore?.append(chained);   // persist first: a failed write throws and the action does not proceed
    audit.push(chained);
  };
  const durable = async () => { await auditStore?.flush?.(); };   // wait until the trail so far is stored; throws if it cannot be
  const waitSeconds = (rec) => Math.max(0, (nowMs() - rec.createdMs) / 1000);
  const isPending = (rec) => !rec.decision;

  // Pending recommendations older than the TTL become expired decisions.
  function sweep() {
    if (!approvalTtlSeconds) return;
    for (const rec of recs.values()) {
      if (isPending(rec) && waitSeconds(rec) > approvalTtlSeconds) {
        rec.decision = { decision: "expired", by: null, comment: null, at: now() };
        m.decided("expired", waitSeconds(rec));
        log("decided", { holdId: rec.holdId, decision: "expired", agentRecommended: rec.recommendation });
      }
    }
  }
  const m = metrics || createMetrics({ pending: () => { sweep(); return [...recs.values()].filter(isPending).length; } });

  m.setKillSwitchTier(killSwitch.get().tier);

  // A release was asked for without a valid approval: count it, then refuse.
  const refuseRelease = (decision, status, message) => {
    if (decision === "approve") m.unapprovedReleaseAttempt();
    return httpError(status, message);
  };

  const guard = (action) => {
    if (killSwitch.blocks(action)) {
      const k = killSwitch.get();
      m.killSwitchBlocked(action);
      log("blocked", { action, tier: k.name, reason: k.reason });
      throw httpError(503, `kill switch engaged (${k.name}): ${action} is disabled`);
    }
  };

  return {
    metrics: m,
    killSwitch: {
      get: () => killSwitch.get(),
      // Local switch answers at once; the shared one answers after writing the store, so callers await either.
      set(tier, { by, reason }) {
        const done = (k) => { m.setKillSwitchTier(k.tier); log("kill_switch", { tier: k.name, by, reason: k.reason }); return k; };
        const r = killSwitch.set(tier, { by, reason });
        return typeof r?.then === "function" ? r.then(done) : done(r);
      },
    },
    syncKillSwitchMetric: () => m.setKillSwitchTier(killSwitch.get().tier),   // the shared switch can change without this pod being asked
    verifyAudit: (anchor) => verifyChain(audit, { anchor }),
    verifyStoredAudit: async () => (auditStore?.verifyStored ? auditStore.verifyStored() : { ok: true, writers: [], note: "no shared audit store configured" }),
    // Everything in the audit store (all replicas' chains) plus a verification result per chain, for an auditor's export.
    exportRefused: ({ by }) => log("refused", { reason: "audit_export_not_authorized", by: by || null }),
    exportAudit: async ({ by } = {}) => {
      log("audit_exported", { by: by || null });
      await auditStore?.flush?.();
      const rows = auditStore?.exportAll ? await auditStore.exportAll() : audit.map((entry) => ({ writer: auditStore?.writer || "local", entry }));
      const byWriter = new Map();
      for (const r of rows) (byWriter.get(r.writer) || byWriter.set(r.writer, []).get(r.writer)).push(r.entry);
      const chains = [...byWriter].map(([writer, entries]) => ({ writer, entries: entries.length, ...verifyChain(entries) }));
      return { chains, rows };
    },
    audit: (correlationId) => audit.filter((e) => !correlationId || e.correlationId === correlationId).map((e) => ({ ...e })),
    async listHolds() {
      guard("read");
      sweep();
      const lists = await Promise.all(stages.map((st) => erp.get(`/v1/holds?status=open&stage=${encodeURIComponent(st)}`)));
      return lists.flatMap((l) => l.items).map((h) => ({ ...h, recommendation: recs.get(h.id) || null }));
    },
    async recommend(holdId) {
      guard("recommend");
      const hold = await erp.get(`/v1/holds/${encodeURIComponent(holdId)}`);
      if (hold.status !== "open") throw httpError(409, "hold is not open");
      if (!stages.includes(hold.stage)) throw httpError(409, `stage ${hold.stage} is not enabled`);
      const agentName = `hold-desk-${hold.stage}`;
      const taken = limiter.take(agentName);
      if (!taken.ok) { log("refused", { holdId, reason: "rate_limited", agent: agentName }); throw Object.assign(httpError(429, `rate limit reached for ${agentName}; retry in ${taken.retryAfterSeconds}s`), { retryAfterSeconds: taken.retryAfterSeconds }); }
      const { degraded: _degraded, ...out } = await telemetry.withSpan(`invoke_agent ${agentName}`, {
        attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": agentName, "holddesk.stage": hold.stage },
      }, async (span) => {
        const r = await breaker.run(agentName, () => agent.recommend({ holdId, stage: hold.stage }));
        if (r.degraded) span.setError(r.degraded);   // the model path failed and the agent fell back to escalate
        return r;
      });
      const rec = { ...out, holdId, at: now(), createdMs: nowMs(), decision: null };
      recs.set(holdId, rec);
      m.recommended(hold.stage);
      log("recommended", { holdId, recommendation: out.recommendation });
      await durable();
      await erp.post(`/v1/holds/${encodeURIComponent(holdId)}/notes`, { author: "hold-desk-backend", text: `Recommendation: ${out.recommendation}. ${out.rationale}` }).catch(() => {});
      return rec;
    },
    async decide(holdId, { decision, by, comment, groups }) {
      guard(decision === "approve" ? "release" : "decide");
      sweep();
      if (!by) throw refuseRelease(decision, 401, "approver identity is required");
      const auth = authz.canApprove({ by, groups });
      if (!auth.ok) { log("refused", { holdId, reason: "approver_not_authorized", by, decision }); throw refuseRelease(decision, auth.status, auth.message); }
      if (!["approve", "reject"].includes(decision)) throw httpError(400, "decision must be approve or reject");
      const rec = recs.get(holdId);
      if (!rec) throw refuseRelease(decision, 409, "no recommendation recorded for this hold; request one first");
      if (rec.decision) throw refuseRelease(decision, 409, rec.decision.decision === "expired" ? "recommendation expired; request a new one" : "hold already decided");
      if (decision === "approve") {
        if (rec.recommendation !== "release" && !comment) throw refuseRelease(decision, 400, "approving against the recommendation needs a comment");
        log("release_requested", { holdId, by });
        await durable();   // no release without a stored record of who asked for it
        await erp.post(`/v1/holds/${encodeURIComponent(holdId)}/release`, { releasedBy: by, reason: comment || rec.rationale });
      }
      rec.decision = { decision, by, comment: comment || null, at: now() };
      m.decided(decision === "approve" ? "approved" : "rejected", waitSeconds(rec));
      log("decided", { holdId, decision, by, agentRecommended: rec.recommendation });
      await durable();
      return rec;
    },
  };
}
export const httpError = (status, message) => Object.assign(new Error(message), { status });
