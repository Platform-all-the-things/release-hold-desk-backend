// Skills come from release-platform-registry (skill.yaml), delivered as <stage>.md (prompt) and
// <stage>.json (the machine-readable part: tool grant, call budget, context plan, prompt checksum).
// Nothing about what to read is hardcoded in the backend: the skill decides, the backend enforces.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function loadSkill(dir, stage, read = (p) => readFileSync(p, "utf8")) {
  const prompt = read(`${dir}/${stage}.md`);
  const meta = JSON.parse(read(`${dir}/${stage}.json`));
  const sum = createHash("sha256").update(prompt).digest("hex");
  if (meta.promptSha256 !== sum) throw new Error(`skill ${stage}: prompt checksum does not match the manifest (expected ${meta.promptSha256}, got ${sum})`);
  return validateSkill({ ...meta, stage, prompt });
}

export function validateSkill(s) {
  if (!Array.isArray(s.tools) || !s.tools.length) throw new Error(`skill ${s.stage}: no tool grant`);
  if (!Number.isInteger(s.maxToolCalls) || s.maxToolCalls < 1) throw new Error(`skill ${s.stage}: maxToolCalls must be a positive integer`);
  const ctx = s.context || [];
  if (ctx.length > s.maxToolCalls) throw new Error(`skill ${s.stage}: context has more steps than maxToolCalls`);
  for (const c of ctx) if (!s.tools.includes(c.tool)) throw new Error(`skill ${s.stage}: context tool ${c.tool} is not granted`);
  return { ...s, context: ctx };
}

function resolveArg(ref, results) {
  const m = /^\$([a-zA-Z]+)(?:\.([a-zA-Z]+))?$/.exec(String(ref));
  if (!m || !(m[1] in results)) throw new Error(`context argument ${ref} refers to nothing available`);
  const base = results[m[1]];
  return m[2] === undefined ? base : base?.[m[2]];
}

// Runs the skill's context plan. Only granted tools run, never more than maxToolCalls.
export async function gatherContext(skill, mcp, holdId) {
  const results = { holdId };
  let calls = 0;
  for (const step of skill.context) {
    if (!skill.tools.includes(step.tool)) throw new Error(`tool ${step.tool} is not granted to skill ${skill.stage}`);
    if (++calls > skill.maxToolCalls) throw new Error(`skill ${skill.stage} exceeded its ${skill.maxToolCalls} tool calls`);
    const args = Object.fromEntries(Object.entries(step.args || {}).map(([k, v]) => [k, resolveArg(v, results)]));
    results[step.id] = await mcp.call(step.tool, args);
  }
  const { holdId: _h, ...facts } = results;
  return facts;
}
