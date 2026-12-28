// Deterministic PII redaction filter applied before LLM calls and before audit logging (Row 34).
// Masks account numbers (ACCT-/ACC-, IBAN, 12-16 digit grouped numbers), emails, and phone numbers.
// Never relies on the LLM to hide sensitive fields.

const RULES = [
  {
    type: "email",
    placeholder: "[REDACTED:EMAIL]",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    type: "account",
    placeholder: "[REDACTED:ACCOUNT]",
    // Matches ACCT-/ACC- prefixed identifiers, IBANs, and 12-16 digit grouped bank/card numbers. The middle of a UUID is not an
    // account number: about 1 in 220 random UUIDs has three all-digit groups there, and our correlation ids are UUIDs.
    pattern: /\b(?:ACCT|ACC)-[A-Z0-9]{2,}(?:-[A-Z0-9]{2,})*\b|\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b|(?:(?<!\b[0-9a-f]{8}-)|(?!\d{4}-\d{4}-\d{4}-[0-9a-f]{12}\b))\b\d{4}[-\s]\d{4}[-\s]\d{4}(?:[-\s]\d{4})?\b/g,
  },
  {
    type: "phone",
    placeholder: "[REDACTED:PHONE]",
    // Matches international (+CC ...) and North American/local grouped phone numbers without matching ISO dates.
    pattern: /(?<!\w)(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}[\s.-]?\d{3,4}(?:[\s.-]?\d{3,4})?|\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b)(?!\w)/g,
  },
  {
    type: "nric",
    placeholder: "[REDACTED:NRIC]",
    // Matches Malaysia MyKad / NRIC format (YYMMDD-SS-NNNN).
    pattern: /\b\d{6}-\d{2}-\d{4}\b/g,
  },
  {
    type: "secret",
    placeholder: "[REDACTED:SECRET]",
    // Matches API keys, bearer tokens, GitHub tokens, JWTs, and credential-bearing DB URLs.
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{12,}|\bpostgres(?:ql)?:\/\/[^:@\s]+:[^@\s]+@|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
];

export function redactText(input) {
  if (typeof input !== "string") {
    return { text: input, types: [] };
  }
  let text = input;
  const found = new Set();
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) {
      found.add(rule.type);
      rule.pattern.lastIndex = 0;
      text = text.replace(rule.pattern, rule.placeholder);
    }
  }
  return { text, types: [...found].sort() };
}

export function redactValue(value) {
  const types = new Set();
  function walk(v) {
    if (typeof v === "string") {
      const r = redactText(v);
      for (const t of r.types) types.add(t);
      return r.text;
    }
    if (Array.isArray(v)) {
      return v.map(walk);
    }
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  }
  return { value: walk(value), types: [...types].sort() };
}

export function findPii(value) {
  const findings = [];
  function scanString(s) {
    for (const rule of RULES) {
      rule.pattern.lastIndex = 0;
      for (const m of s.matchAll(rule.pattern)) {
        findings.push({ type: rule.type, match: m[0] });
      }
    }
  }
  function walk(v) {
    if (typeof v === "string") {
      scanString(v);
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item);
    } else if (v && typeof v === "object") {
      for (const val of Object.values(v)) walk(val);
    }
  }
  walk(value);
  return findings;
}

export function assertNoPii(value, context = "payload") {
  const findings = findPii(value);
  if (findings.length > 0) {
    const types = [...new Set(findings.map((f) => f.type))].sort().join(", ");
    throw new Error(`unredacted PII detected in ${context}: ${types} (${findings.length} match(es))`);
  }
}
