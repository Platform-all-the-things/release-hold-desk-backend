// Prometheus metrics for the approval workflow (foundation-observability docs/telemetry-contract.md, "Hold Desk backend").
const esc = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const lab = (o) => { const e = Object.entries(o); return e.length ? `{${e.map(([k, v]) => `${k}="${esc(v)}"`).join(",")}}` : ""; };

export function createMetrics({ pending = () => 0 } = {}) {
  const recommendations = new Map();          // stage -> count
  const decisions = { approved: 0, rejected: 0, expired: 0 };
  let unapprovedReleaseAttempts = 0;
  let killTier = 0;
  let databaseUp = null;                        // null = no database configured, so no series
  const blocked = new Map();
  const agreement = new Map();                // "recommendation|decision" -> count: how a person's decision compares with the agent's recommendation
  const model = { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 };
  const buckets = [1, 5, 15, 60, 300, 900, 3600, 14400, 86400];
  const wait = { counts: buckets.map(() => 0), sum: 0, count: 0 };

  return {
    recommended: (stage) => recommendations.set(stage, (recommendations.get(stage) || 0) + 1),
    decided(decision, waitSeconds, agentRecommended) {
      decisions[decision] += 1;
      if (agentRecommended && decision !== "expired") { const k = `${agentRecommended}|${decision}`; agreement.set(k, (agreement.get(k) || 0) + 1); }
      wait.sum += waitSeconds; wait.count += 1;
      buckets.forEach((b, i) => { if (waitSeconds <= b) wait.counts[i] += 1; });
    },
    // A release was requested without a valid approval (no identity, no recommendation, already decided, expired). Must stay 0 in normal use.
    unapprovedReleaseAttempt: () => { unapprovedReleaseAttempts += 1; },
    // One model call: tokens as the gateway reports them and the price computed from them (0 when no price is configured).
    modelUsage: ({ promptTokens = 0, completionTokens = 0, costUsd = 0 }) => {
      model.calls += 1; model.promptTokens += promptTokens; model.completionTokens += completionTokens; model.costUsd += costUsd;
    },
    setKillSwitchTier: (t) => { killTier = t; },
    setDatabaseUp: (up) => { databaseUp = up ? 1 : 0; },
    killSwitchBlocked: (action) => blocked.set(action, (blocked.get(action) || 0) + 1),
    render() {
      const out = [];
      out.push("# HELP holddesk_recommendations_total Recommendations the agent produced", "# TYPE holddesk_recommendations_total counter");
      for (const [stage, n] of recommendations) out.push(`holddesk_recommendations_total${lab({ stage })} ${n}`);
      out.push("# HELP holddesk_pending_approvals Recommendations waiting for a human", "# TYPE holddesk_pending_approvals gauge", `holddesk_pending_approvals ${pending()}`);
      out.push("# HELP holddesk_approval_decisions_total Decisions by outcome", "# TYPE holddesk_approval_decisions_total counter");
      for (const [d, n] of Object.entries(decisions)) out.push(`holddesk_approval_decisions_total${lab({ decision: d })} ${n}`);
      out.push("# HELP holddesk_approval_wait_seconds Time from recommendation to decision", "# TYPE holddesk_approval_wait_seconds histogram");
      buckets.forEach((b, i) => out.push(`holddesk_approval_wait_seconds_bucket${lab({ le: b })} ${wait.counts[i]}`));
      out.push(`holddesk_approval_wait_seconds_bucket${lab({ le: "+Inf" })} ${wait.count}`, `holddesk_approval_wait_seconds_sum ${wait.sum}`, `holddesk_approval_wait_seconds_count ${wait.count}`);
      out.push("# HELP holddesk_agent_decisions_total Person's decision against the agent's recommendation (agreement = approved when release, rejected when keep_hold)", "# TYPE holddesk_agent_decisions_total counter");
      for (const [k, n] of agreement) { const [recommendation, decision] = k.split("|"); out.push(`holddesk_agent_decisions_total${lab({ recommendation, decision })} ${n}`); }
      out.push("# HELP holddesk_model_calls_total Model calls made for recommendations", "# TYPE holddesk_model_calls_total counter", `holddesk_model_calls_total ${model.calls}`);
      out.push("# HELP holddesk_model_tokens_total Model tokens used", "# TYPE holddesk_model_tokens_total counter", `holddesk_model_tokens_total${lab({ kind: "prompt" })} ${model.promptTokens}`, `holddesk_model_tokens_total${lab({ kind: "completion" })} ${model.completionTokens}`);
      out.push("# HELP holddesk_model_cost_usd_total Model spend in USD (token counts times the configured price)", "# TYPE holddesk_model_cost_usd_total counter", `holddesk_model_cost_usd_total ${model.costUsd}`);
      out.push("# HELP holddesk_unapproved_release_attempts_total Release calls without an approval. Must stay 0", "# TYPE holddesk_unapproved_release_attempts_total counter", `holddesk_unapproved_release_attempts_total ${unapprovedReleaseAttempts}`);
      out.push("# HELP holddesk_kill_switch_tier Kill switch tier: 0 off, 1 writes, 2 agent, 3 halt", "# TYPE holddesk_kill_switch_tier gauge", `holddesk_kill_switch_tier ${killTier}`);
      out.push("# HELP holddesk_kill_switch_blocked_total Calls refused by the kill switch", "# TYPE holddesk_kill_switch_blocked_total counter");
      for (const [action, n] of blocked) out.push(`holddesk_kill_switch_blocked_total${lab({ action })} ${n}`);
      if (databaseUp !== null) out.push("# HELP holddesk_database_up 1 if the database answered at the last scrape, else 0", "# TYPE holddesk_database_up gauge", `holddesk_database_up ${databaseUp}`);
      return out.join("\n") + "\n";
    },
  };
}
