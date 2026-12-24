// Golden hold cases and the pass-rate runner shared by the tests and the live gate (scripts/golden-gate.mjs).
// Expectations follow the stage rules in src/agent.mjs and the fixture data in test/fakes.mjs.
export const goldenCases = [
  { holdId: "H-1", stage: "credit", expected: "release" },      // within limit, no overdue
  { holdId: "H-2", stage: "credit", expected: "keep_hold" },    // over limit and overdue
  { holdId: "H-4", stage: "credit", expected: "keep_hold" },    // high risk tier, overdue
  { holdId: "H-6", stage: "pricing", expected: "release" },     // discount inside limit
  { holdId: "H-8", stage: "pricing", expected: "keep_hold" },   // discount far over limit
];
// Runs each case `repeats` times. A thrown error or a different answer is a failure.
export async function runGolden({ agent, cases = goldenCases, repeats = 10 }) {
  let pass = 0; const failures = [];
  for (const c of cases) for (let i = 0; i < repeats; i++) {
    try {
      const r = await agent.recommend({ holdId: c.holdId, stage: c.stage });
      if (r.recommendation === c.expected) pass++; else failures.push({ ...c, got: r.recommendation });
    } catch (e) { failures.push({ ...c, error: e.message }); }
  }
  return { total: cases.length * repeats, pass, failures };
}
export const passRate = (r) => (r.total ? r.pass / r.total : 0);
