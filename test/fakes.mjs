// In-memory stand-ins for the ERP client and the MCP client, so tests need no other repo.
const customers = {
  "C-1001": { id: "C-1001", creditLimit: 250000, openExposure: 184000, riskTier: "B", overdueCount: 0, overdueAmount: 0 },
  "C-1002": { id: "C-1002", creditLimit: 120000, openExposure: 131500, riskTier: "C", overdueCount: 2, overdueAmount: 87500 },
  "C-1004": { id: "C-1004", creditLimit: 60000, openExposure: 59500, riskTier: "D", overdueCount: 1, overdueAmount: 59500 },
  "C-1005": { id: "C-1005", creditLimit: 50000, openExposure: 48000, riskTier: "B", overdueCount: 0, overdueAmount: 0 },
};
const orders = { "SO-1": { total: 30000, currency: "USD" }, "SO-2": { total: 18000, currency: "USD" }, "SO-4": { total: 12000, currency: "USD" }, "SO-5": { total: 9000, currency: "USD" },
  "SO-6": { total: 15000, currency: "USD", discountPct: 8, discountLimitPct: 10 },
  "SO-7": { total: 22000, currency: "USD", discountPct: 13, discountLimitPct: 10 },
  "SO-8": { total: 7000, currency: "USD", discountPct: 25, discountLimitPct: 10 },
  "SO-9": { total: 1000, currency: "USD" } };
export function fakes() {
  const holds = {
    "H-1": { id: "H-1", orderId: "SO-1", customerId: "C-1001", stage: "credit", status: "open", notes: [] },
    "H-2": { id: "H-2", orderId: "SO-2", customerId: "C-1002", stage: "credit", status: "open", notes: [] },
    "H-4": { id: "H-4", orderId: "SO-4", customerId: "C-1004", stage: "credit", status: "open", notes: [] },
    "H-5": { id: "H-5", orderId: "SO-5", customerId: "C-1005", stage: "credit", status: "open", notes: [] },
    "H-6": { id: "H-6", orderId: "SO-6", customerId: "C-1001", stage: "pricing", status: "open", notes: [] },
    "H-7": { id: "H-7", orderId: "SO-7", customerId: "C-1001", stage: "pricing", status: "open", notes: [] },
    "H-8": { id: "H-8", orderId: "SO-8", customerId: "C-1001", stage: "pricing", status: "open", notes: [] },
    "H-9": { id: "H-9", orderId: "SO-9", customerId: "C-1001", stage: "pricing", status: "open", notes: [] },
  };
  const erp = {
    async get(p) {
      if (p.startsWith("/v1/holds?")) {
        const st = new URL(p, "http://x").searchParams.get("stage");
        return { items: Object.values(holds).filter((h) => h.status === "open" && (!st || h.stage === st)) };
      }
      const m = p.match(/^\/v1\/holds\/(.+)$/);
      if (m && holds[m[1]]) return holds[m[1]];
      throw new Error(`ERP GET ${p} -> 404`);
    },
    async post(p, body) {
      const m = p.match(/^\/v1\/holds\/(.+)\/(notes|release)$/);
      if (!m || !holds[m[1]]) throw new Error(`ERP POST ${p} -> 404`);
      if (m[2] === "release") { holds[m[1]].status = "released"; holds[m[1]].releasedBy = body.releasedBy; }
      else holds[m[1]].notes.push(body);
      return {};
    },
  };
  const mcp = {
    async call(name, a) {
      if (name === "get_hold") return holds[a.holdId];
      if (name === "get_customer_credit") return customers[a.customerId];
      if (name === "get_order") return orders[a.orderId];
      throw new Error(`unknown tool ${name}`);
    },
  };
  return { erp, mcp, holds };
}

// Skills as the registry delivers them (same shape loadSkill returns).
const ctx = (extra = []) => [
  { id: "hold", tool: "get_hold", args: { holdId: "$holdId" } },
  { id: "order", tool: "get_order", args: { orderId: "$hold.orderId" } }, ...extra];
export const skillSet = {
  credit: { stage: "credit", prompt: "credit prompt", tools: ["get_hold", "get_order", "get_customer_credit", "add_hold_note"], maxToolCalls: 8,
    context: ctx([{ id: "customer", tool: "get_customer_credit", args: { customerId: "$hold.customerId" } }]) },
  pricing: { stage: "pricing", prompt: "pricing prompt", tools: ["get_hold", "get_order", "add_hold_note"], maxToolCalls: 5, context: ctx() },
};
