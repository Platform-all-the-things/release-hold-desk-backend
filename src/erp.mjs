// extraHeaders() is called per request; the server passes telemetry.traceHeaders so the ERP joins the trace.
export function erpClient(baseUrl, fetchImpl = fetch, extraHeaders = () => ({})) {
  async function call(method, path, body) {
    const r = await fetchImpl(baseUrl + path, {
      method,
      headers: { "content-type": "application/json", ...extraHeaders() },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`ERP ${method} ${path} -> ${r.status} ${data.title || ""}`.trim());
    return data;
  }
  return { get: (p) => call("GET", p), post: (p, b) => call("POST", p, b) };
}
