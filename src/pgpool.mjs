// One way to open a PostgreSQL pool. An idle pooled connection that the server drops (restart, failover, "terminating connection
// due to administrator command") emits 'error' on the pool; with no listener Node throws it and the whole process exits. A database
// outage must instead leave the pod up and refuse approvals with a 503 until the database is back, so the error is logged and the
// pool opens a new connection on the next query. The timeouts make a query against an unreachable database fail in seconds, not hang.
export async function openPool(url, { max = 3, log = (m) => console.log(JSON.stringify(m)) } = {}) {
  const { default: pg } = await import("pg");
  let ssl;
  try {
    const u = new URL(url);
    const localHost = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1";
    const sslmode = (u.searchParams.get("sslmode") || "").toLowerCase();
    if (!localHost && sslmode !== "disable") {
      ssl = { rejectUnauthorized: true };
    }
  } catch { /* fall through to pg URL parsing */ }
  const pool = new pg.Pool({ connectionString: url, ...(ssl ? { ssl } : {}), max, connectionTimeoutMillis: 3000, query_timeout: 8000, idleTimeoutMillis: 30000 });
  pool.on("error", (err) => log({ msg: "postgres pool error (connection dropped; will reconnect on next query)", error: err.message }));
  return pool;
}
