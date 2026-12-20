import { createTelemetry, KIND } from "./telemetry.mjs";
import { callerHeaders } from "./caller.mjs";
import { correlationHeaders } from "./correlation.mjs";

// Agent contract (v1). The backend only depends on this shape, so the real agent
// (kagent, once the PostgreSQL decision is made) can replace the stub with no backend change.
//
//   POST {AGENT_URL}/v1/recommend
//   request:  { "holdId": "H-2001", "stage": "credit" }
//   response: { "recommendation": "release" | "keep_hold" | "escalate",
//               "rationale": "text", "evidence": [{ "tool": "get_customer_credit", "summary": "..." }] }
export const RECOMMENDATIONS = ["release", "keep_hold", "escalate"];

// Tools an agent may cite as evidence. All are read-only; there is deliberately no write tool, so a
// recommendation naming anything else (for example a release) is refused, not trusted.
export const READ_ONLY_TOOLS = ["list_open_holds", "get_hold", "get_customer_credit", "list_customer_invoices", "get_order"];
const ALLOWED_FIELDS = ["recommendation", "rationale", "evidence"];

// The agent's output is the only thing it can write into our system, so it is validated strictly:
// exact fields, bounded lengths, read-only tool names, string summaries. Anything else is refused.
export function validateRecommendation(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("agent returned an invalid recommendation");
  const extra = Object.keys(r).filter((k) => !ALLOWED_FIELDS.includes(k));
  if (extra.length) throw new Error(`agent returned unexpected fields: ${extra.join(", ")}`);
  if (!RECOMMENDATIONS.includes(r.recommendation)) throw new Error("agent returned an invalid recommendation");
  if (typeof r.rationale !== "string" || !r.rationale.trim()) throw new Error("agent returned no rationale");
  if (r.rationale.length > 2000) throw new Error("agent rationale is too long");
  const ev = r.evidence === undefined ? [] : r.evidence;
  if (!Array.isArray(ev) || ev.length > 20) throw new Error("agent evidence must be a list of at most 20 items");
  const evidence = ev.map((e) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error("agent evidence item is not an object");
    const bad = Object.keys(e).filter((k) => k !== "tool" && k !== "summary");
    if (bad.length) throw new Error(`agent evidence has unexpected fields: ${bad.join(", ")}`);
    if (!READ_ONLY_TOOLS.includes(e.tool)) throw new Error(`agent cited a tool outside the read-only grant: ${String(e.tool).slice(0, 40)}`);
    if (typeof e.summary !== "string" || e.summary.length > 500) throw new Error("agent evidence summary must be a string of at most 500 characters");
    return { tool: e.tool, summary: e.summary };
  });
  return { recommendation: r.recommendation, rationale: r.rationale, evidence };
}

export function httpAgent(baseUrl, fetchImpl = fetch) {
  return {
    async recommend({ holdId, stage }) {
      const r = await fetchImpl(`${baseUrl}/v1/recommend`, {
        method: "POST", headers: { "content-type": "application/json", ...correlationHeaders() },
        body: JSON.stringify({ holdId, stage }), signal: AbortSignal.timeout(60000),
      });
      if (!r.ok) throw new Error(`agent responded ${r.status}`);
      return validateRecommendation(await r.json());
    },
  };
}

// Rule-based stand-in that reads ERP data through the MCP tool server, so the same tool path is exercised.
export function stubAgent(mcp) {
  return {
    async recommend({ holdId, stage }) {
      if (stage === "pricing") return pricingRules(await mcp.call("get_order", { orderId: (await mcp.call("get_hold", { holdId })).orderId }));
      if (stage !== "credit") throw new Error(`stage ${stage} is not configured yet`);
      const hold = await mcp.call("get_hold", { holdId });
      const [cust, order] = await Promise.all([
        mcp.call("get_customer_credit", { customerId: hold.customerId }),
        mcp.call("get_order", { orderId: hold.orderId }),
      ]);
      const projected = cust.openExposure + order.total;
      const evidence = [
        { tool: "get_customer_credit", summary: `limit ${cust.creditLimit}, exposure ${cust.openExposure}, tier ${cust.riskTier}, overdue ${cust.overdueAmount}` },
        { tool: "get_order", summary: `order total ${order.total} ${order.currency}` },
      ];
      let recommendation, rationale;
      if (cust.overdueCount > 0 || cust.riskTier === "D") {
        recommendation = "keep_hold";
        rationale = `Customer has ${cust.overdueCount} overdue invoice(s) totalling ${cust.overdueAmount} (risk tier ${cust.riskTier}). Keep the hold until payment is received.`;
      } else if (projected > cust.creditLimit) {
        recommendation = "escalate";
        rationale = `No overdue balance, but projected exposure ${projected} exceeds the credit limit ${cust.creditLimit}. A credit manager should decide.`;
      } else {
        recommendation = "release";
        rationale = `No overdue balance and projected exposure ${projected} is within the credit limit ${cust.creditLimit}.`;
      }
      return { recommendation, rationale, evidence };
    },
  };
}

// Pricing rule (mirrors skills/pricing in release-platform-registry).
export function pricingRules(order) {
  const { discountPct: d, discountLimitPct: l } = order;
  const evidence = [{ tool: "get_order", summary: `discount ${d}, limit ${l}` }];
  if (typeof d !== "number" || typeof l !== "number") {
    return { recommendation: "escalate", rationale: "Order has no discount or limit data, so a pricing manager must decide.", evidence };
  }
  if (d <= l) return { recommendation: "release", rationale: `Discount ${d}% is within the approved limit of ${l}%.`, evidence };
  if (d - l <= 5) return { recommendation: "escalate", rationale: `Discount ${d}% is above the ${l}% limit by ${d - l} points. A pricing manager should decide.`, evidence };
  return { recommendation: "keep_hold", rationale: `Discount ${d}% is above the ${l}% limit by ${d - l} points.`, evidence };
}

export function mcpClient(baseUrl, fetchImpl = fetch, telemetry = createTelemetry({ env: {} })) {
  let n = 0;
  return {
    // Each tool call is a client span (gen_ai.operation.name=execute_tool) inside the agent run, and its trace context goes to the tool server.
    call: (name, args) => telemetry.withSpan(`execute_tool ${name}`, {
      kind: KIND.CLIENT,
      attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.agent.name": telemetry.currentAgent() },
    }, async () => {
      const r = await fetchImpl(`${baseUrl}/mcp`, {
        method: "POST", headers: { "content-type": "application/json", ...telemetry.traceHeaders(), ...callerHeaders(), ...correlationHeaders(), ...(telemetry.currentAgent() ? { "x-agent-name": telemetry.currentAgent() } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } }),
        signal: AbortSignal.timeout(10000),
      });
      const j = await r.json();
      if (j.error || j.result?.isError) throw new Error(`tool ${name} failed: ${j.error?.message || j.result.content?.[0]?.text}`);
      return j.result.structuredContent;
    }),
  };
}
