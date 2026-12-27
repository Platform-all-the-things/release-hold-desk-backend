// Kill switch shared by every replica. State lives in a Kubernetes ConfigMap; each pod polls it, so a
// change made through any replica reaches all of them within one poll interval.
// Fails closed: when the store has not been read successfully for maxStaleMs, the switch acts as tier 3 (halt)
// until it can be read again. A change that cannot be written is refused, never applied to one pod only.
import { readFileSync } from "node:fs";
import { TIERS } from "./killswitch.mjs";

const SA = "/var/run/secrets/kubernetes.io/serviceaccount";
const httpError = (status, message) => Object.assign(new Error(message), { status });

// ConfigMap store over the Kubernetes REST API (no client library). TLS trust for the cluster CA comes from
// NODE_EXTRA_CA_CERTS, which the chart points at the service account ca.crt.
export function k8sConfigMapStore({ name, namespace, apiBase = "https://kubernetes.default.svc", token, fetchImpl = fetch, timeoutMs = 3000 }) {
  const url = `${apiBase}/api/v1/namespaces/${encodeURIComponent(namespace)}/configmaps/${encodeURIComponent(name)}`;
  const auth = () => ({ authorization: `Bearer ${token || readFileSync(`${SA}/token`, "utf8").trim()}` });
  return {
    async read() {
      const r = await fetchImpl(url, { headers: auth(), signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`kill switch store read -> ${r.status}`);
      const raw = (await r.json()).data?.state;
      return raw ? JSON.parse(raw) : null;
    },
    async write(state) {
      const r = await fetchImpl(url, {
        method: "PATCH", headers: { ...auth(), "content-type": "application/merge-patch+json" },
        body: JSON.stringify({ data: { state: JSON.stringify(state) } }), signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) throw new Error(`kill switch store write -> ${r.status}`);
    },
  };
}

const valid = (s) => s && Number.isInteger(s.tier) && Object.hasOwn(TIERS, s.tier);

export function createSharedKillSwitch({ store, initial = 0, pollMs = 2000, maxStaleMs = 10000, now = () => new Date().toISOString(), nowMs = () => Date.now() }) {
  const mk = (tier, extra = {}) => ({ tier, name: TIERS[tier], reason: null, by: null, at: now(), ...extra });
  const initNum = Number(initial);
  let state = Number.isInteger(initNum) && Object.hasOwn(TIERS, initNum)
    ? mk(initNum)
    : mk(3, { reason: "invalid initial tier, failing closed", by: "system" });
  let lastOk = 0;                             // fail closed until the first store read succeeds
  let timer = null;
  const stale = () => lastOk === 0 || nowMs() - lastOk > maxStaleMs;
  const effective = () => stale() ? mk(3, { reason: "kill switch store unreachable, failing closed", by: "system" }) : state;

  async function refresh() {
    try {
      const remote = await store.read();
      if (remote === null) { state = mk(3, { reason: "kill switch state missing in the store, failing closed", by: "system" }); }
      else if (!valid(remote)) { state = mk(3, { reason: "kill switch state in the store is invalid, failing closed", by: "system" }); }
      else state = { tier: remote.tier, name: TIERS[remote.tier], reason: remote.reason ?? null, by: remote.by ?? null, at: remote.at ?? now() };
      lastOk = nowMs();
    } catch { /* keep the last state; effective() fails closed once it is older than maxStaleMs */ }
  }

  return {
    refresh,
    start() { refresh(); timer = setInterval(refresh, pollMs); timer.unref?.(); return this; },
    stop() { if (timer) clearInterval(timer); timer = null; },
    get: () => ({ ...effective() }),
    async set(tier, { by, reason }) {
      if (!Number.isInteger(tier) || !Object.hasOwn(TIERS, tier)) throw httpError(400, "tier must be 0, 1, 2 or 3");
      if (!by) throw httpError(401, "identity is required");
      if (tier > 0 && !reason) throw httpError(400, "a reason is required to engage the kill switch");
      const next = { tier, name: TIERS[tier], reason: reason || null, by, at: now() };
      try { await store.write(next); } catch (e) { throw httpError(503, `kill switch store unavailable, change not applied: ${e.message}`); }
      state = next; lastOk = nowMs();
      return { ...state };
    },
    blocks(action) {
      const t = effective().tier;
      return (action === "release" && t >= 1) || (action === "recommend" && t >= 2) || (t >= 3 && action !== "audit");
    },
  };
}
