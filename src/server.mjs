import http from "node:http";
import { createService } from "./service.mjs";
import { httpAgent, stubAgent, mcpClient } from "./agent.mjs";
import { erpClient } from "./erp.mjs";

export function createServer(service) {
  return http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const parts = new URL(req.url, "http://x").pathname.split("/").filter(Boolean);
    try {
      if (req.method === "GET" && parts[0] === "healthz") return send(200, { status: "ok" });
      if (parts[0] !== "api") return send(404, { error: "not found" });
      if (req.method === "GET" && parts[1] === "holds" && parts.length === 2) return send(200, { items: await service.listHolds() });
      if (req.method === "GET" && parts[1] === "audit") return send(200, { items: service.audit() });
      if (req.method === "POST" && parts[1] === "holds" && parts[3] === "recommend") return send(200, await service.recommend(parts[2]));
      if (req.method === "POST" && parts[1] === "holds" && parts[3] === "decision") {
        let raw = ""; for await (const c of req) { raw += c; if (raw.length > 16384) return send(413, { error: "too large" }); }
        const body = raw ? JSON.parse(raw) : {};
        // Approver identity comes from the gateway-set header. Real SSO replaces this at the staging tier.
        return send(200, await service.decide(parts[2], { ...body, by: req.headers["x-forwarded-user"] }));
      }
      return send(404, { error: "not found" });
    } catch (e) {
      return send(e.status || (e instanceof SyntaxError ? 400 : 502), { error: e.message });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  const erp = erpClient(env.ERP_URL || "http://erp-mock:8080");
  const agent = env.AGENT_URL ? httpAgent(env.AGENT_URL) : stubAgent(mcpClient(env.MCP_URL || "http://hold-desk-mcp:8080"));
  const port = Number(env.PORT || 8080);
  const server = createServer(createService({ agent, erp }));
  server.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "hold-desk-backend listening", port, agent: env.AGENT_URL ? "http" : "stub" })));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
}
