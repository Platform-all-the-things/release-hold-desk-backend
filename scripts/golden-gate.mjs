#!/usr/bin/env node
// Runs the golden hold cases against an agent and fails below the pass rate.
//   GOLDEN_AGENT_URL  agent contract endpoint (POST /v1/recommend). Unset = the rule-based stand-in over the fake MCP data.
//   GOLDEN_REPEATS    repeats per case (default 10)     GOLDEN_MIN_PASS_RATE  required rate (default 1 for the stand-in, 0.9 for a live agent)
// The live run needs the real services and a model key, so it is a separate, key-gated job.
import { goldenCases, passRate, runGolden } from "./golden-lib.mjs";
import { httpAgent, stubAgent } from "../src/agent.mjs";
import { fakes } from "../test/fakes.mjs";
const live = process.env.GOLDEN_AGENT_URL;
const agent = live ? httpAgent(live) : stubAgent(fakes().mcp);
const min = Number(process.env.GOLDEN_MIN_PASS_RATE || (live ? 0.9 : 1));
const r = await runGolden({ agent, cases: goldenCases, repeats: Number(process.env.GOLDEN_REPEATS || 10) });
for (const f of r.failures.slice(0, 10)) console.log("FAIL", JSON.stringify(f));
const rate = passRate(r);
console.log(`golden: ${r.pass}/${r.total} = ${(rate * 100).toFixed(1)}% (needs ${(min * 100).toFixed(1)}%, ${live ? "live agent" : "stand-in agent"})`);
process.exit(rate >= min ? 0 : 1);
