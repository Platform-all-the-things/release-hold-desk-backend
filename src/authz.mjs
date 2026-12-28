// Approver authorization. The gateway sets x-forwarded-user and x-forwarded-groups after SSO; this module decides whether that
// caller may approve a release. Fail closed: a missing identity, a missing approver group, a user outside the allowlist, or
// (when configured) a request that did not carry the gateway's shared secret is refused.
import { timingSafeEqual } from "node:crypto";

const list = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);

export function createAuthz({ mode = "enforce", approverGroup = "approver", allowlist = [], gatewaySecret = "", auditGroup = "auditor" } = {}) {
  if (!["enforce", "off"].includes(mode)) throw new Error(`AUTHZ_MODE must be enforce or off, got ${mode}`);
  const allowed = new Set(allowlist.map((u) => u.toLowerCase()));
  const secret = Buffer.from(gatewaySecret);
  const sameSecret = (given) => {
    const g = Buffer.from(String(given || ""));
    return g.length === secret.length && timingSafeEqual(g, secret);
  };
  return {
    mode,
    // Is the request really from the gateway? In enforce mode an empty secret fails closed.
    fromGateway: (headers) => {
      if (!secret.length) return mode !== "enforce";
      return sameSecret(headers["x-gateway-secret"]);
    },
    // May this caller approve? -> { ok } or { ok: false, status, message }
    canApprove({ by, groups }) {
      if (mode === "off") return by ? { ok: true } : { ok: false, status: 401, message: "approver identity is required" };
      if (!by) return { ok: false, status: 401, message: "approver identity is required" };
      if (!list(groups).map((g) => g.toLowerCase()).includes(approverGroup.toLowerCase())) return { ok: false, status: 403, message: `approving needs the ${approverGroup} group` };
      if (allowed.size && !allowed.has(String(by).toLowerCase())) return { ok: false, status: 403, message: "this user is not on the approver allowlist" };
      return { ok: true };
    },
    // May this caller export the whole audit trail? Needs an identity and the audit group (no allowlist: reading is not approving).
    canExportAudit({ by, groups }) {
      if (!by) return { ok: false, status: 401, message: "identity is required to export the audit trail" };
      if (mode === "off") return { ok: true };
      if (!list(groups).map((g) => g.toLowerCase()).includes(auditGroup.toLowerCase())) return { ok: false, status: 403, message: `exporting the audit trail needs the ${auditGroup} group` };
      return { ok: true };
    },
  };
}
export const authzFromEnv = (env) => createAuthz({ mode: env.AUTHZ_MODE || "enforce", approverGroup: env.APPROVER_GROUP || "approver", allowlist: list(env.APPROVER_ALLOWLIST), gatewaySecret: env.GATEWAY_SHARED_SECRET || "", auditGroup: env.AUDIT_EXPORT_GROUP || "auditor" });
