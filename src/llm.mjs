// LLM-backed agent. Calls LiteLLM (OpenAI-compatible API) with a ModelRoute name, never a vendor model id.
// The backend reads the ERP facts through the MCP tool server and gives them to the model together with the
// stage's skill prompt, then validates the JSON answer against the contract.
//
// Safety: the agent fails closed. Any model, network or format problem becomes an "escalate" recommendation,
// and a "release" is downgraded to "escalate" when the deterministic rules for the stage say keep_hold.
import { validateRecommendation, stubAgent } from "./agent.mjs";

export function litellmClient({ baseUrl, apiKey = "", route = "default", fetchImpl = fetch }) {
  return {
    async complete(system, user) {
      const r = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model: route, temperature: 0, response_format: { type: "json_object" },
          messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
        signal: AbortSignal.timeout(60000),
      });
      if (!r.ok) throw new Error(`litellm responded ${r.status}`);
      const j = await r.json();
      const text = j.choices?.[0]?.message?.content;
      if (typeof text !== "string") throw new Error("litellm returned no content");
      return text;
    },
  };
}

async function facts(mcp, holdId) {
  const hold = await mcp.call("get_hold", { holdId });
  const order = await mcp.call("get_order", { orderId: hold.orderId });
  const out = { hold, order };
  if (hold.stage === "credit") {
    out.customer = await mcp.call("get_customer_credit", { customerId: hold.customerId });
  }
  return out;
}

export function llmAgent({ mcp, llm, prompts, rules = stubAgent(mcp) }) {
  return {
    async recommend({ holdId, stage }) {
      const system = prompts[stage];
      if (!system) throw new Error(`no skill prompt for stage ${stage}`);
      let floor;
      try {
        floor = await rules.recommend({ holdId, stage });
        const raw = await llm.complete(system, `Hold to review: ${holdId}\nERP data (read through the tool server):\n${JSON.stringify(await facts(mcp, holdId))}`);
        const out = validateRecommendation(JSON.parse(raw));
        if (out.recommendation === "release" && floor.recommendation === "keep_hold") {
          return { ...out, recommendation: "escalate", rationale: `Model suggested release, but the stage rules say keep hold. Escalated. Model said: ${out.rationale}`.slice(0, 2000) };
        }
        return out;
      } catch (e) {
        return { recommendation: "escalate", rationale: `Automatic review failed (${e.message}). A person must review this hold.`, evidence: floor ? floor.evidence : [] };
      }
    },
  };
}
