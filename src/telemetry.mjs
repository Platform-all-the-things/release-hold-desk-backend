// Minimal OpenTelemetry tracing for zero-dependency services (OTLP/HTTP JSON, W3C trace context).
// Resource attributes come from OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES, which the platform-service
// chart sets (service.version, deployment.environment.name, org.profile, org.owner, org.repo). The collector drops
// signals that lack them, so they are always attached. With no OTEL_EXPORTER_OTLP_ENDPOINT spans are not exported.
// Contract: foundation-observability docs/telemetry-contract.md. Same file in every Hold Desk service repo.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { redactText } from "./pii.mjs";

// Nothing personal leaves in a span: every string attribute, the span name and error messages pass the same deterministic filter as the audit log.
const clean = (v) => (typeof v === "string" ? redactText(v).text : v);
const cleanAttrs = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, clean(v)]));

export const KIND = { INTERNAL: 1, SERVER: 2, CLIENT: 3 };
const hex = (n) => randomBytes(n).toString("hex");
const nano = () => (BigInt(Date.now()) * 1000000n).toString();

export function parseResourceAttributes(env) {
  const attrs = {};
  for (const pair of (env.OTEL_RESOURCE_ATTRIBUTES || "").split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) attrs[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  if (env.OTEL_SERVICE_NAME) attrs["service.name"] = env.OTEL_SERVICE_NAME;
  return attrs;
}

const otlpValue = (v) => (typeof v === "number" ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { boolValue: v } : { stringValue: String(v) });
const otlpAttrs = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([key, v]) => ({ key, value: otlpValue(v) }));

export function parseTraceparent(h) {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(h || "");
  return m && m[1] !== "0".repeat(32) ? { traceId: m[1], spanId: m[2] } : null;
}

export function createTelemetry({ env = process.env, fetchImpl = fetch, flushMs = 5000, maxBatch = 100 } = {}) {
  const endpoint = (env.OTEL_EXPORTER_OTLP_ENDPOINT || "").replace(/\/$/, "");
  const resource = parseResourceAttributes(env);
  const store = new AsyncLocalStorage();
  let queue = [];
  let timer = null;

  async function flush() {
    if (!endpoint || !queue.length) { queue = []; return; }
    const spans = queue; queue = [];
    const body = { resourceSpans: [{ resource: { attributes: otlpAttrs(resource) }, scopeSpans: [{ scope: { name: "hold-desk" }, spans }] }] };
    try {
      await fetchImpl(`${endpoint}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    } catch { /* telemetry must never break the service */ }
  }
  function enqueue(span) {
    if (!endpoint) return;
    queue.push(span);
    if (queue.length >= maxBatch) flush();
    else if (!timer) { timer = setTimeout(() => { timer = null; flush(); }, flushMs); timer.unref?.(); }
  }

  // Run fn inside a span. A remote parent (from an incoming traceparent header) is used when there is no local parent.
  async function withSpan(name, { kind = KIND.INTERNAL, attributes = {}, parent } = {}, fn) {
    const local = store.getStore();
    const p = local || parent || null;
    const ctx = { traceId: p ? p.traceId : hex(16), spanId: hex(8), agent: attributes["gen_ai.agent.name"] || (p && p.agent) };
    const span = { traceId: ctx.traceId, spanId: ctx.spanId, parentSpanId: p ? p.spanId : undefined, name: clean(name), kind, startTimeUnixNano: nano(), attrs: cleanAttrs(attributes), status: { code: 0 } };
    const handle = {
      setAttribute: (k, v) => { span.attrs[k] = clean(v); },
      setError: (message) => { span.status = { code: 2, message: clean(String(message)).slice(0, 300) }; },
    };
    try {
      return await store.run(ctx, () => fn(handle));
    } catch (e) {
      handle.setError(e.message);
      throw e;
    } finally {
      enqueue({ traceId: span.traceId, spanId: span.spanId, parentSpanId: span.parentSpanId, name: span.name, kind, startTimeUnixNano: span.startTimeUnixNano, endTimeUnixNano: nano(), attributes: otlpAttrs(span.attrs), status: span.status });
    }
  }

  return {
    resource, flush, withSpan,
    // Name of the agent whose run encloses the current span (gen_ai.agent.name), for tool and model child spans.
    currentAgent: () => store.getStore()?.agent,
    // Headers to add to an outgoing request so the callee joins this trace.
    traceHeaders() { const c = store.getStore(); return c ? { traceparent: `00-${c.traceId}-${c.spanId}-01` } : {}; },
  };
}
