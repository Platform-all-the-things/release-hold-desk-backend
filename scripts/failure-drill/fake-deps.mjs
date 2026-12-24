// Stand-ins for the ERP, the tool server (MCP) and the model gateway, so the backend can run as a real process in a failure drill.
// PUT /_mode {"model":"ok|down|hang|error"} changes how the model gateway behaves while the drill runs.
import { createServer } from "node:http";
import { fakes } from "../../test/fakes.mjs";

const { erp, mcp, holds } = fakes();
// Extra open credit holds on an over-limit customer, so each drill step can ask about a hold nobody has asked about before.
for (let i = 10; i < 14; i++) holds[`H-${i}`] = { id: `H-${i}`, orderId: "SO-2", customerId: "C-1002", stage: "credit", status: "open", notes: [] };
for (let i = 100; i < 140; i++) holds[`H-${i}`] = { id: `H-${i}`, orderId: "SO-2", customerId: "C-1002", stage: "credit", status: "open", notes: [] };
let model = "ok";
const calls = { release: 0 };
const body = async (req) => { let raw = ""; for await (const c of req) raw += c; return raw ? JSON.parse(raw) : {}; };

createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  try {
    const u = req.url;
    if (u === "/_mode") { model = (await body(req)).model; return send(200, { model }); }
    if (u === "/_state") return send(200, { model, releases: calls.release, holds: Object.fromEntries(Object.values(holds).map((h) => [h.id, h.status])) });
    if (u.startsWith("/v1/")) {
      if (req.method === "GET") return send(200, await erp.get(u));
      const b = await body(req);
      if (u.endsWith("/release")) calls.release++;
      return send(200, await erp.post(u, b));
    }
    if (u === "/mcp") {
      const { id, params } = await body(req);
      try { return send(200, { jsonrpc: "2.0", id, result: { structuredContent: await mcp.call(params.name, params.arguments) } }); }
      catch (e) { return send(200, { jsonrpc: "2.0", id, error: { message: e.message } }); }
    }
    if (u === "/v1/chat/completions") return send(404, {});
  } catch (e) { return send(404, { error: e.message }); }
  send(404, { error: "not found" });
}).listen(Number(process.env.DEPS_PORT || 18080), () => console.log("fake deps up"));

// The model gateway is a second listener so its URL is separate from the ERP's.
createServer(async (req, res) => {
  await body(req).catch(() => ({}));
  if (model === "hang") return;                                   // never answers: the backend's timeout must save it
  if (model === "down") return req.socket.destroy();              // connection reset
  if (model === "error") { res.writeHead(500); return res.end("{}"); }
  const content = JSON.stringify({ recommendation: "keep_hold", rationale: "Exposure is over the credit limit.", evidence: [] });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
}).listen(Number(process.env.MODEL_PORT || 18081));
