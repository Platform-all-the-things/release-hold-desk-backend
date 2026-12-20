// Three-tier kill switch. State is held in memory and takes effect on the next request.
//   0 off     normal operation
//   1 writes  no release in the ERP (approve refused); recommendations and rejections continue
//   2 agent   no new recommendations either; people can still reject and read
//   3 halt    every /api call is refused except audit reads and the switch itself
export const TIERS = { 0: "off", 1: "writes", 2: "agent", 3: "halt" };

export function createKillSwitch({ initial = 0, now = () => new Date().toISOString() } = {}) {
  let state = { tier: Number(initial) || 0, name: TIERS[Number(initial) || 0] || "off", reason: null, by: null, at: now() };
  if (!TIERS[state.tier]) state = { ...state, tier: 3, name: "halt", reason: "invalid initial tier, failing closed" };
  return {
    get: () => ({ ...state }),
    set(tier, { by, reason }) {
      if (!TIERS[tier]) throw Object.assign(new Error("tier must be 0, 1, 2 or 3"), { status: 400 });
      if (!by) throw Object.assign(new Error("identity is required"), { status: 401 });
      if (tier > 0 && !reason) throw Object.assign(new Error("a reason is required to engage the kill switch"), { status: 400 });
      state = { tier, name: TIERS[tier], reason: reason || null, by, at: now() };
      return { ...state };
    },
    blocks: (action) => (action === "release" && state.tier >= 1) || (action === "recommend" && state.tier >= 2) || (state.tier >= 3 && action !== "audit"),
  };
}
