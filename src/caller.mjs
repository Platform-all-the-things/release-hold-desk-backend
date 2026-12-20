// Who is asking, carried to the MCP tool server so it can apply the User ∩ Agent field filter.
import { AsyncLocalStorage } from "node:async_hooks";
export const callerStore = new AsyncLocalStorage();
export const ROLES = ["clerk", "approver", "auditor"];

// Highest role found in the gateway-set groups header; falls back to defaultRole (local profile only).
export function roleFromGroups(header, defaultRole = "") {
  const groups = String(header || "").split(",").map((g) => g.trim().toLowerCase());
  const found = ROLES.filter((r) => groups.includes(r));
  return found.length ? found[found.length - 1] : (ROLES.includes(defaultRole) ? defaultRole : "");
}
export const callerHeaders = () => {
  const c = callerStore.getStore();
  return c?.role ? { "x-user-role": c.role } : {};
};
