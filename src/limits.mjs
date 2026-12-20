// Per-agent protection: a token-bucket rate limit (caps how many recommendations an agent may start) and a circuit breaker
// (stops calling an agent that keeps failing, so a broken model path cannot burn spend or hold requests open).
// Both are keyed by agent name and fail visibly (429 / 503), never silently.
export function createRateLimiter({ perMinute, burst = perMinute, nowMs = () => Date.now() }) {
  if (!perMinute) return { take: () => ({ ok: true }) };   // 0 or unset = no limit
  const buckets = new Map();
  return {
    take(key) {
      const t = nowMs();
      const b = buckets.get(key) || { tokens: burst, at: t };
      b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 60000) * perMinute); b.at = t;
      if (b.tokens < 1) { buckets.set(key, b); return { ok: false, retryAfterSeconds: Math.ceil(((1 - b.tokens) / perMinute) * 60) }; }
      b.tokens -= 1; buckets.set(key, b); return { ok: true };
    },
  };
}

// closed -> (threshold consecutive failures) -> open for openMs -> half-open (one trial call) -> closed on success, open again on failure.
export function createBreaker({ threshold, openMs = 30000, nowMs = () => Date.now() }) {
  if (!threshold) return { state: () => "closed", async run(_k, fn) { return fn(); } };
  const s = new Map();
  const get = (k) => s.get(k) || s.set(k, { fails: 0, openedAt: null, trial: false }).get(k);
  const state = (k) => { const b = get(k); return b.openedAt === null ? "closed" : nowMs() - b.openedAt >= openMs ? "half-open" : "open"; };
  return {
    state,
    async run(key, fn) {
      const b = get(key), st = state(key);
      if (st === "open" || (st === "half-open" && b.trial)) throw Object.assign(new Error(`circuit open for ${key}: the agent keeps failing, retry later`), { status: 503 });
      if (st === "half-open") b.trial = true;
      let r;
      try { r = await fn(); } catch (e) { b.fails++; b.trial = false; if (b.fails >= threshold || st === "half-open") { b.openedAt = nowMs(); } throw e; }
      if (r && r.degraded) { b.fails++; b.trial = false; if (b.fails >= threshold || st === "half-open") b.openedAt = nowMs(); return r; }   // the agent fell back: still a failure of the model path
      b.fails = 0; b.openedAt = null; b.trial = false; return r;
    },
  };
}
