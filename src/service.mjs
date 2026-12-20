// Core workflow. Rule: an agent recommendation never releases a hold. Only approve() does,
// and only for a recorded recommendation, by a named person.
export function createService({ agent, erp, stages = ["credit"], now = () => new Date().toISOString() }) {
  const recs = new Map();   // holdId -> recommendation record
  const audit = [];
  const log = (event, data) => audit.push({ at: now(), event, ...data });

  return {
    audit: () => audit.slice(),
    async listHolds() {
      const lists = await Promise.all(stages.map((st) => erp.get(`/v1/holds?status=open&stage=${encodeURIComponent(st)}`)));
      return lists.flatMap((l) => l.items).map((h) => ({ ...h, recommendation: recs.get(h.id) || null }));
    },
    async recommend(holdId) {
      const hold = await erp.get(`/v1/holds/${encodeURIComponent(holdId)}`);
      if (hold.status !== "open") throw httpError(409, "hold is not open");
      if (!stages.includes(hold.stage)) throw httpError(409, `stage ${hold.stage} is not enabled`);
      const out = await agent.recommend({ holdId, stage: hold.stage });
      const rec = { ...out, holdId, at: now(), decision: null };
      recs.set(holdId, rec);
      log("recommended", { holdId, recommendation: out.recommendation });
      await erp.post(`/v1/holds/${encodeURIComponent(holdId)}/notes`, { author: "hold-desk-backend", text: `Recommendation: ${out.recommendation}. ${out.rationale}` }).catch(() => {});
      return rec;
    },
    async decide(holdId, { decision, by, comment }) {
      if (!by) throw httpError(401, "approver identity is required");
      if (!["approve", "reject"].includes(decision)) throw httpError(400, "decision must be approve or reject");
      const rec = recs.get(holdId);
      if (!rec) throw httpError(409, "no recommendation recorded for this hold; request one first");
      if (rec.decision) throw httpError(409, "hold already decided");
      if (decision === "approve") {
        if (rec.recommendation !== "release" && !comment) throw httpError(400, "approving against the recommendation needs a comment");
        await erp.post(`/v1/holds/${encodeURIComponent(holdId)}/release`, { releasedBy: by, reason: comment || rec.rationale });
      }
      rec.decision = { decision, by, comment: comment || null, at: now() };
      log("decided", { holdId, decision, by, agentRecommended: rec.recommendation });
      return rec;
    },
  };
}
export const httpError = (status, message) => Object.assign(new Error(message), { status });
