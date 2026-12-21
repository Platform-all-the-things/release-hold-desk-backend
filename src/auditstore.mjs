// Durable audit trail: one JSON line per chained entry, appended and fsynced. On startup the file is loaded and the hash chain
// verified; a broken chain stops startup (the service never continues a tampered trail). Mount AUDIT_FILE on a persistent volume.
import { appendFileSync, openSync, fsyncSync, closeSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { verifyChain } from "./auditchain.mjs";

export function fileAuditStore(path) {
  return {
    path,
    load() {
      if (!existsSync(path)) return [];
      const entries = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l, i) => {
        try { return JSON.parse(l); } catch { throw new Error(`audit file ${path} line ${i + 1} is not valid JSON`); }
      });
      const v = verifyChain(entries);
      if (!v.ok) throw new Error(`audit file ${path} failed chain verification at entry ${v.brokenAt}: ${v.reason}`);
      return entries;
    },
    append(entry) {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify(entry) + "\n");
      const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
    },
  };
}
