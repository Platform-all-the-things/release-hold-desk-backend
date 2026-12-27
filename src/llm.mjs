// LLM-backed agent. Calls LiteLLM (OpenAI-compatible API) with a ModelRoute name, never a vendor model id.
// The backend reads the ERP facts through the MCP tool server and gives them to the model together with the
// stage's skill prompt, then validates the JSON answer against the contract.
//
// Temperature is only sent when LLM_TEMPERATURE is set: some models (for example Kimi k2.6) accept a single fixed value.
//
// Safety: the agent fails closed. Any model, network or format problem becomes an "escalate" recommendation,
// and a "release" is downgraded to "escalate" when the deterministic rules for the stage say keep_hold.
import { validateRecommendation, stubAgent } from "./agent.mjs";
import { createTelemetry, KIND } from "./telemetry.mjs";
import { gatherContext } from "./skills.mjs";
import { correlationHeaders } from "./correlation.mjs";
import { buildGuardedUserPrompt, validateStrictOutputSchema } from "./prompt_guard.mjs";
import { redactText, assertNoPii } from "./pii.mjs";

// Models often wrap JSON in a code fence or add a sentence around it. Accept those, nothing looser.
export function parseModelJson(text) {
  const t = String(text).trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) return JSON.parse(fence[1]);
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error("model reply is not JSON");
}

// One retry, only when the gateway itself could not be reached (connection failed, or 502/503/504 while it restarts).
// Provider errors (429, 500), bad answers and timeouts are not retried here: another model call would cost money again.
const RETRY_STATUS = new Set([502, 503, 504]);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export function litellmClient({ baseUrl, apiKey = "", route = "default", temperature, timeoutMs = 90000, retryDelayMs = 500, onUsage = () => {}, fetchImpl = fetch, telemetry = createTelemetry({ env: {} }) }) {
  return {
    // A model call is a client span (gen_ai.operation.name=chat) inside the agent run. The model is the route name.
    complete: (system, user) => telemetry.withSpan(`chat ${route}`, {
      kind: KIND.CLIENT,
      attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": route, "gen_ai.agent.name": telemetry.currentAgent() },
    }, async () => {
      const safeSystem = redactText(system).text;
      const safeUser = redactText(user).text;
      assertNoPii({ system: safeSystem, user: safeUser }, "llm request");
      const signal = AbortSignal.timeout(timeoutMs);   // covers both tries, so a retry never makes the caller wait longer
      const send = () => fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...telemetry.traceHeaders(), ...correlationHeaders(), ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model: route, ...(temperature === undefined ? {} : { temperature }), response_format: { type: "json_object" },
          messages: [{ role: "system", content: safeSystem }, { role: "user", content: safeUser }] }),
        signal,
      });
      let r = await send().catch((e) => { if (signal.aborted) throw e; return null; });
      if (!r || RETRY_STATUS.has(r.status)) {
        await r?.body?.cancel?.();
        await pause(retryDelayMs * (1 + Math.random()));
        r = await send();
      }
      if (!r.ok) throw new Error(`litellm responded ${r.status}`);
      const j = await r.json();
      const text = j.choices?.[0]?.message?.content;
      if (typeof text !== "string") throw new Error("litellm returned no content");
      onUsage({ promptTokens: Number(j.usage?.prompt_tokens) || 0, completionTokens: Number(j.usage?.completion_tokens) || 0 });
      return text;
    }),
  };
}

export function llmAgent({ mcp, llm, skills, rules = stubAgent(mcp) }) {
  return {
    async recommend({ holdId, stage }) {
      const skill = skills[stage];
      if (!skill) throw new Error(`no skill for stage ${stage}`);
      const system = redactText(skill.prompt).text;
      let floor;
      try {
        floor = await rules.recommend({ holdId, stage });
        // Guard first (fenced untrusted data), then redact personal data, then refuse if any is left.
        const { prompt: guarded } = buildGuardedUserPrompt(holdId, await gatherContext(skill, mcp, holdId));
        const userPrompt = redactText(guarded).text;
        assertNoPii({ system, userPrompt }, "llm prompt");
        const raw = await llm.complete(system, userPrompt);
        const out = validateRecommendation(validateStrictOutputSchema(parseModelJson(raw)));
        if (out.recommendation === "release" && floor.recommendation === "keep_hold") {
          return { ...out, recommendation: "escalate", rationale: `Model suggested release, but the stage rules say keep hold. Escalated for human review.` };
        }
        if (out.recommendation === "release" && floor.recommendation === "escalate") {
          return { ...out, recommendation: "escalate", rationale: `Model suggested release, but the stage rules say escalate. Escalated for human review.` };
        }
        return out;
      } catch (e) {
        return { recommendation: "escalate", rationale: `Automatic review failed (${e.message}). A person must review this hold.`, evidence: floor ? floor.evidence : [], degraded: `model path failed: ${e.message}` };
      }
    },
  };
}
