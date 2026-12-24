// Small load test: N recommend calls, C at a time. Prints throughput, latency percentiles and error counts.
const [base, holdSpec = "H-2", n = "200", c = "20"] = process.argv.slice(2);   // holdSpec "H-100..H-139" spreads calls over many holds
const [from, to] = holdSpec.split("..");
const holdAt = (i) => (to ? `H-${Number(from.slice(2)) + (i % (Number(to.slice(2)) - Number(from.slice(2)) + 1))}` : from);
const lat = [], codes = {};
let next = 0;
const t0 = Date.now();
await Promise.all(Array.from({ length: Number(c) }, async () => {
  while (next < Number(n)) {
    const i = next++;
    const s = performance.now();
    const r = await fetch(`${base}/api/holds/${holdAt(i)}/recommend`, { method: "POST" }).catch(() => ({ status: "fail" }));
    await r.arrayBuffer?.();
    lat.push(performance.now() - s); codes[r.status] = (codes[r.status] || 0) + 1;
  }
}));
lat.sort((a, b) => a - b);
const p = (q) => lat[Math.min(lat.length - 1, Math.floor(q * lat.length))].toFixed(0);
console.log(JSON.stringify({ requests: lat.length, seconds: ((Date.now() - t0) / 1000).toFixed(1), rps: (lat.length / ((Date.now() - t0) / 1000)).toFixed(0), p50_ms: p(0.5), p95_ms: p(0.95), p99_ms: p(0.99), codes }));
