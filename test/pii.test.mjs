import test from "node:test";
import assert from "node:assert/strict";
import { redactText, redactValue, findPii, assertNoPii } from "../src/pii.mjs";
import { llmAgent, litellmClient } from "../src/llm.mjs";
import { createService } from "../src/service.mjs";
import { stubAgent } from "../src/agent.mjs";
import { fakes, skillSet } from "./fakes.mjs";

// Synthetic Hold Desk fixture containing account numbers, emails, and phone numbers.
const PII_FIXTURE = {
  holdId: "H-1",
  orderId: "ORD-1001",
  createdAt: "2026-12-20T07:00:00Z",
  customerContact: "finance.desk@northwind-demo.example",
  backupPhone: "+60 12-345 6789",
  officePhone: "(555) 234-5678",
  bankAccount: "ACCT-8842-9910",
  iban: "GB29NWBK60161331926819",
  cardLike: "4111-2222-3333-4444",
  note: "Wire confirmed from ACCT-8842-9910; contact billing@northwind-demo.example or +1-555-019-2834.",
};

test("redacts account numbers, emails, and phone numbers while preserving Hold Desk IDs and dates", () => {
  const { value, types } = redactValue(PII_FIXTURE);
  assert.deepEqual(types, ["account", "email", "phone"]);
  assert.equal(value.holdId, "H-1");
  assert.equal(value.orderId, "ORD-1001");
  assert.equal(value.createdAt, "2026-12-20T07:00:00Z");
  assert.equal(value.customerContact, "[REDACTED:EMAIL]");
  assert.equal(value.backupPhone, "[REDACTED:PHONE]");
  assert.equal(value.officePhone, "[REDACTED:PHONE]");
  assert.equal(value.bankAccount, "[REDACTED:ACCOUNT]");
  assert.equal(value.iban, "[REDACTED:ACCOUNT]");
  assert.equal(value.cardLike, "[REDACTED:ACCOUNT]");
  assert.doesNotMatch(value.note, /ACCT-8842-9910|billing@northwind-demo\.example|555-019-2834/);
  assert.equal(findPii(value).length, 0);
  assert.doesNotThrow(() => assertNoPii(value, "redacted fixture"));
});

test("llmAgent redacts Hold Desk fixture PII before invoking the LLM", async () => {
  const base = fakes();
  const mcpWithPii = {
    call: async (tool, args) => {
      const res = await base.mcp.call(tool, args);
      if (tool === "get_hold") {
        return {
          ...res,
          notes: [{ author: "clerk@northwind-demo.example", text: PII_FIXTURE.note }],
          accountRef: PII_FIXTURE.bankAccount,
          contactPhone: PII_FIXTURE.backupPhone,
        };
      }
      return res;
    },
  };

  let seen = null;
  const llm = {
    complete: async (system, user) => {
      seen = { system, user };
      return JSON.stringify({ recommendation: "release", rationale: "within credit limit", evidence: [{ tool: "get_hold", summary: "H-1" }] });
    },
  };

  const out = await llmAgent({ mcp: mcpWithPii, llm, skills: skillSet }).recommend({ holdId: "H-1", stage: "credit" });
  assert.equal(out.recommendation, "release");
  assert.ok(seen, "LLM should have been called");
  assert.equal(findPii(seen.user).length, 0, "LLM user prompt must not contain unredacted PII");
  assert.match(seen.user, /\[REDACTED:ACCOUNT\]/);
  assert.match(seen.user, /\[REDACTED:EMAIL\]/);
  assert.match(seen.user, /\[REDACTED:PHONE\]/);
  assert.doesNotMatch(seen.user, /ACCT-8842-9910|northwind-demo\.example|12-345 6789/);
});

test("litellmClient redacts PII before HTTP egress to LiteLLM", async () => {
  let sentBody = null;
  const fetchImpl = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: "{}" } }] }) };
  };
  const client = litellmClient({ baseUrl: "http://litellm:4000", apiKey: "test-key", fetchImpl });
  await client.complete(
    "Contact ops@northwind-demo.example on escalation",
    "Review ACCT-7711-2233 phone +60 12-345 6789"
  );
  assert.equal(findPii(sentBody).length, 0);
  assert.match(sentBody.messages[0].content, /\[REDACTED:EMAIL\]/);
  assert.match(sentBody.messages[1].content, /\[REDACTED:ACCOUNT\]/);
  assert.match(sentBody.messages[1].content, /\[REDACTED:PHONE\]/);
});

test("service audit log redacts PII before persisting audit entries", async () => {
  const f = fakes();
  const service = createService({ agent: stubAgent(f.mcp), erp: f.erp, stages: ["credit"] });
  await service.recommend("H-1");
  await service.decide("H-1", { decision: "approve", by: "approver.one@northwind-demo.example" });
  service.killSwitch.set(1, {
    by: "sec.lead@northwind-demo.example",
    reason: "Freeze ACCT-8842-9910 after call from +60 12-345 6789",
  });

  const entries = service.audit();
  assert.equal(entries.length, 4);   // recommended, release_requested, decided, kill_switch
  assert.equal(findPii(entries).length, 0, "Audit trail must not contain unredacted PII");
  assert.equal(entries[1].by, "[REDACTED:EMAIL]");
  assert.equal(entries[2].by, "[REDACTED:EMAIL]");
  assert.deepEqual(entries[2].piiRedacted, ["email"]);
  assert.equal(entries[3].by, "[REDACTED:EMAIL]");
  assert.match(entries[3].reason, /\[REDACTED:ACCOUNT\]/);
  assert.match(entries[3].reason, /\[REDACTED:PHONE\]/);
  assert.deepEqual(entries[3].piiRedacted, ["account", "email", "phone"]);
});

test("negative: unredacted PII in Hold Desk fixtures fails assertNoPii check loudly", () => {
  assert.throws(
    () => assertNoPii(PII_FIXTURE, "hold-desk fixture"),
    /unredacted PII detected in hold-desk fixture: account, email, phone/
  );
  assert.throws(
    () => assertNoPii({ note: "Customer account ACCT-9900-1122" }, "prompt"),
    /unredacted PII detected in prompt: account/
  );
  assert.throws(
    () => assertNoPii({ actor: "clerk@northwind-demo.example" }, "audit"),
    /unredacted PII detected in audit: email/
  );
  assert.throws(
    () => assertNoPii({ note: "Call (555) 234-5678 immediately" }, "prompt"),
    /unredacted PII detected in prompt: phone/
  );
});

test("negative: redactText leaves non-string values safe and detects partial leaks if bypassed", () => {
  const raw = "Invoice INV-1001 paid via GB29NWBK60161331926819";
  assert.throws(() => assertNoPii(raw, "unfiltered payload"), /account/);
  const cleaned = redactText(raw).text;
  assert.match(cleaned, /INV-1001/);
  assert.doesNotThrow(() => assertNoPii(cleaned, "filtered payload"));
});

test("a UUID with all-digit middle groups is not an account number; a card number still is", () => {
  const uuid = "3f2a9c1e-1234-4567-8901-ab12cd34ef56";
  assert.deepEqual(findPii({ correlationId: uuid }), []);
  assert.equal(redactText(`ref ${uuid}`).text, `ref ${uuid}`);
  for (const s of ["1234-4567-8901", "4111-1111-1111-1111", "card 4111 1111 1111 1111", "3f2a9c1e-1234-4567-8901", "1234-4567-8901-ab12cd34ef56"]) assert.equal(findPii(s).length, 1, s);
});
