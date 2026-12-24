import test from "node:test";
import assert from "node:assert/strict";
import { openPool } from "../src/pgpool.mjs";

test("a dropped database connection is logged, not thrown, so the process stays up", async () => {
  const lines = [];
  const pool = await openPool("postgresql://u:p@127.0.0.1:1/none", { log: (m) => lines.push(m) });
  try {
    assert.doesNotThrow(() => pool.emit("error", new Error("terminating connection due to administrator command")));
    assert.equal(lines.length, 1);
    assert.match(lines[0].error, /administrator command/);
  } finally { await pool.end(); }
});

test("a query against an unreachable database fails fast", async () => {
  const pool = await openPool("postgresql://u:p@127.0.0.1:1/none", { log: () => {} });
  const t0 = Date.now();
  try { await assert.rejects(pool.query("SELECT 1")); } finally { await pool.end(); }
  assert.ok(Date.now() - t0 < 5000);
});
