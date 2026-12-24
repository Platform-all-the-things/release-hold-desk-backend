// Tamper-evident audit chain: every entry carries its sequence number, the hash of the entry before it, and its own hash
// over (previous hash + canonical entry). Editing, removing, inserting or reordering any entry breaks every later hash, and
// anyone holding an earlier head hash (for example exported to the WORM store) can prove nothing before it changed.
import { createHash } from "node:crypto";

export const GENESIS = "0".repeat(64);

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const digest = (prev, body) => createHash("sha256").update(prev).update("\n").update(canonical(body)).digest("hex");

// entry (without chain fields) + previous chained entry (or undefined) -> chained entry
export function chain(entry, prev) {
  const seq = prev ? prev.seq + 1 : 0;
  const prevHash = prev ? prev.hash : GENESIS;
  const body = { ...entry, seq, prev: prevHash };
  return { ...body, hash: digest(prevHash, body) };
}

// Returns { ok, length, head } or { ok: false, brokenAt, reason }. `from` is the result for the entries before these, so a long
// chain can be verified a page at a time.
export function verifyChain(entries, { anchor, from = { length: 0, head: GENESIS } } = {}) {
  let prevHash = from.head;
  for (let n = 0; n < entries.length; n++) {
    const i = from.length + n;
    const { hash, ...body } = entries[n];
    if (body.seq !== i) return { ok: false, brokenAt: i, reason: `sequence is ${body.seq}, expected ${i} (entry removed, inserted or reordered)` };
    if (body.prev !== prevHash) return { ok: false, brokenAt: i, reason: "previous hash does not match the entry before it" };
    if (digest(prevHash, body) !== hash) return { ok: false, brokenAt: i, reason: "entry content does not match its hash (edited)" };
    prevHash = hash;
  }
  if (anchor && !entries.some((e) => e.hash === anchor)) return { ok: false, brokenAt: 0, reason: "the anchored head hash is not part of this chain (history rewritten or truncated)" };
  return { ok: true, length: from.length + entries.length, head: prevHash };
}
