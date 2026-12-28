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
import { memoryRecStore } from "./recstore.mjs";
import { callerStore, ROLES } from "./caller.mjs";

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
  recStore = memoryRecStore(),         // where pending recommendations live; the shared one lets any replica take the approval
  limits = {},                        // { perMinute, burst, breakerThreshold, breakerOpenMs }: per-agent rate limit and circuit breaker, off when unset
}) {
  const limiter = createRateLimiter({ perMinute: limits.perMinute, burst: limits.burst, nowMs });
  const breaker = createBreaker({ threshold: limits.breakerThreshold, openMs: limits.breakerOpenMs, nowMs });
  let pendingCount = 0;     // cached for the metrics gauge; refreshed after every change and on each metrics scrape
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
  // The rationale and evidence were written from data cleared for the role that asked for the recommendation. A later caller
  // with a lower role gets the verdict only; the reasoning stays hidden. No role ranks below every named role.
  const rank = (role) => ROLES.indexOf(role) + 1;
  const callerRole = () => callerStore.getStore()?.role || "";
  const view = (rec) => {
    if (!rec || rank(callerRole()) >= rank(rec.role || "")) return rec;
    return { ...rec, rationale: null, evidence: [], withheld: true };
  };

  // A pending recommendation older than the TTL becomes an expired decision. The store settles it atomically, so with several
  // replicas exactly one of them records the expiry.
  const expired = (rec) => approvalTtlSeconds && isPending(rec) && waitSeconds(rec) > approvalTtlSeconds;
  async function expire(rec) {
    const done = await recStore.settle(rec.holdId, { decision: "expired", by: null, comment: null, at: now() });
    if (done) {
      pendingCount = Math.max(0, pendingCount - 1);
      m.decided("expired", waitSeconds(rec));
      log("decided", { holdId: rec.holdId, decision: "expired", agentRecommended: rec.recommendation });
    }
    return done || (await recStore.get(rec.holdId));
  }
  const load = async (holdId) => {
    const rec = await recStore.get(holdId);
    return rec && expired(rec) ? expire(rec) : rec;
  };
  async function refreshPending() {
    const list = await recStore.listPending();
    let n = 0;
    for (const r of list) { if (expired(r)) await expire(r); else n += 1; }
    pendingCount = n;
    return n;
  }
  const m = metrics || createMetrics({ pending: () => pendingCount });

  // A release was asked for without a valid approval: count it, then refuse.
  // A refused approval counts as an unapproved release attempt (it pages as a policy breach), except a missing comment: that is an
  // approver with a valid identity who must explain going against the recommendation, not a way around the approval.
  const refuseRelease = (decision, status, message, { breach = true } = {}) => {
    if (decision === "approve" && breach) m.unapprovedReleaseAttempt();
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

  // Asks each database-backed store for a trivial query. The answer is bounded so that a hanging database cannot outlast a
  // Prometheus scrape. Returns true, false, or null when there is no database (in-memory or file stores).
  async function checkDatabase(timeoutMs = 2000) {
    const stores = [recStore, auditStore].filter((s) => s?.ping);
    if (!stores.length) return null;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("database ping timed out")), timeoutMs); });
    const up = await Promise.race([Promise.all(stores.map((s) => s.ping())), late]).then(() => true, () => false);
    clearTimeout(timer);
    m.setDatabaseUp(up);
    return up;
  }
  return {
    metrics: m,
    checkDatabase,
    refreshPending,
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
      const lists = await Promise.all(stages.map((st) => erp.get(`/v1/holds?status=open&stage=${encodeURIComponent(st)}`)));
      const holds = lists.flatMap((l) => l.items);
      const recsFor = await Promise.all(holds.map((h) => load(h.id)));
      await refreshPending();
      const hideNotes = rank(callerRole()) < rank("approver");
      return holds.map((h, i) => ({
        ...h,
        ...(hideNotes && Array.isArray(h.notes) ? { notes: [] } : {}),
        recommendation: view(recsFor[i]),
      }));
    },
    async recommend(holdId, { refresh = false } = {}) {
      guard("recommend");
      const hold = await erp.get(`/v1/holds/${encodeURIComponent(holdId)}`);
      if (hold.status !== "open") throw httpError(409, "hold is not open");
      if (!stages.includes(hold.stage)) throw httpError(409, `stage ${hold.stage} is not enabled`);
      // A repeat call (double click, retry) returns the recommendation that is already waiting, unless the hold changed since,
      // the caller holds a higher clearance role than the cached entry, or the caller asks for a fresh one.
      const fingerprint = holdFingerprint(hold);
      const existing = await load(holdId);
      const higherRole = existing && rank(callerRole()) > rank(existing.role || "");
      if (existing && isPending(existing) && !refresh && !higherRole && existing.fingerprint === fingerprint) return view(existing);
      if (existing && isPending(existing)) await recStore.settle(holdId, { decision: "superseded", by: null, comment: null, at: now() });
      const agentName = `hold-desk-${hold.stage}`;
      const taken = limiter.take(agentName);
      if (!taken.ok) { log("refused", { holdId, reason: "rate_limited", agent: agentName }); await durable(); throw Object.assign(httpError(429, `rate limit reached for ${agentName}; retry in ${taken.retryAfterSeconds}s`), { retryAfterSeconds: taken.retryAfterSeconds }); }
      const { degraded: _degraded, ...out } = await telemetry.withSpan(`invoke_agent ${agentName}`, {
        attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": agentName, "holddesk.stage": hold.stage },
      }, async (span) => {
        const r = await breaker.run(agentName, () => agent.recommend({ holdId, stage: hold.stage }));
        if (r.degraded) span.setError(r.degraded);   // the model path failed and the agent fell back to escalate
        return r;
      });
      const rec = { ...out, holdId, role: callerRole(), at: now(), createdMs: nowMs(), fingerprint, decision: null };
      await recStore.put(rec);
      m.recommended(hold.stage);
      log("recommended", { holdId, recommendation: out.recommendation });
      await durable();
      await refreshPending();
      const corr = currentCorrelationId() || "n/a";
      await erp.post(`/v1/holds/${encodeURIComponent(holdId)}/notes`, { author: "hold-desk-backend", text: `Recommendation: ${out.recommendation} (correlationId: ${corr})` }).catch(() => {});
      return rec;
    },
    async decide(holdId, { decision, by, comment, groups }) {
      guard(decision === "approve" ? "release" : "decide");
      if (!by) throw refuseRelease(decision, 401, "approver identity is required");
      const auth = authz.canApprove({ by, groups });
      if (!auth.ok) { log("refused", { holdId, reason: "approver_not_authorized", by, decision }); await durable(); throw refuseRelease(decision, auth.status, auth.message); }
      if (!["approve", "reject"].includes(decision)) throw httpError(400, "decision must be approve or reject");
      const rec = await load(holdId);
      if (!rec) throw refuseRelease(decision, 409, "no recommendation recorded for this hold; request one first");
      if (rec.decision) throw refuseRelease(decision, 409, rec.decision.decision === "expired" ? "recommendation expired; request a new one" : "hold already decided");
      if (decision === "approve" && rec.recommendation !== "release" && !comment) {
        throw refuseRelease(decision, 400, "approving against the recommendation needs a comment", { breach: false });
      }
      if (decision === "approve") {
        log("release_requested", { holdId, by });
        await durable();   // no release without a stored record of who asked for it; leaves rec pending if DB is down
      }
      // Atomically settle/claim in recStore BEFORE mutating the ERP, so concurrent reject/expiry/supersede cannot race an ERP release.
      const settled = await recStore.settle(holdId, { decision, by, comment: comment || null, at: now() });
      if (!settled) throw refuseRelease(decision, 409, "hold already decided");
      if (decision === "approve") {
        try {
          await erp.post(`/v1/holds/${encodeURIComponent(holdId)}/release`, { releasedBy: by, reason: comment || rec.rationale });
        } catch (e) {
          log("release_failed", { holdId, by, error: e.message });
          await durable();
          throw e;
        }
      }
      m.decided(decision === "approve" ? "approved" : "rejected", waitSeconds(rec), rec.recommendation);
      log("decided", { holdId, decision, by, agentRecommended: rec.recommendation });
      await durable();
      await refreshPending();
      return settled;
    },
  };
}
// What a recommendation depends on: the hold itself, not the notes (the service writes its own note back).
const holdFingerprint = ({ orderId, customerId, stage, status, reason, updatedAt }) => JSON.stringify({ orderId, customerId, stage, status, reason: reason ?? null, updatedAt: updatedAt ?? null });
export const httpError = (status, message) => Object.assign(new Error(message), { status });
