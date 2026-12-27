#!/usr/bin/env bash
# Failure drill without Kubernetes: runs the real backend process against a real PostgreSQL, a fake ERP/tool server and a fake model gateway,
# then breaks the database, the model and the backend mid-approval. Needs: node 22, PostgreSQL 16 binaries, root or the postgres user.
# The Kubernetes parts (alerts, pod restarts, probes) are checked separately in CI.
set -u
cd "$(dirname "$0")/../.."
PGBIN=${PGBIN:-/usr/lib/postgresql/16/bin}; D=${DRILL_DIR:-/tmp/holddesk-drill}; PGPORT=15432; API=http://127.0.0.1:18090
DB="postgres://postgres@127.0.0.1:$PGPORT/holddesk"
pass=0; failn=0
check() { if [ "$2" = "$3" ]; then echo "  PASS $1"; pass=$((pass+1)); else echo "  FAIL $1 (got '$2', want '$3')"; failn=$((failn+1)); fi; }
asuser() { if [ "$(id -u)" = 0 ]; then su postgres -c "$*"; else sh -c "$*"; fi; }
pg_up() { asuser "$PGBIN/pg_ctl -D $D/pg -o '-p $PGPORT -k $D' -l $D/pg.log -w start" >/dev/null; }
pg_kill() { kill -9 "$(head -1 $D/pg/postmaster.pid)" 2>/dev/null; pkill -9 -u postgres postgres 2>/dev/null; sleep 1; rm -f $D/pg/postmaster.pid $D/.s.PGSQL.$PGPORT $D/.s.PGSQL.$PGPORT.lock; }
backend_up() {
  AGENT_MODE=llm AUTHZ_MODE=off PORT=18090 STAGES=credit ERP_URL=http://127.0.0.1:18080 MCP_URL=http://127.0.0.1:18080 LITELLM_URL=http://127.0.0.1:18081 \
  SKILL_PROMPTS_DIR=$D/skills LLM_TIMEOUT_MS=4000 AUDIT_DATABASE_URL=$DB node src/server.mjs >>$D/backend.log 2>&1 & BPID=$!
  for _ in $(seq 40); do curl -sf $API/healthz >/dev/null && return 0; sleep 0.5; done; echo "backend did not start"; tail -5 $D/backend.log; return 1
}
code() { curl -s -o /dev/null -w '%{http_code}' --max-time "${3:-20}" -X POST -H 'content-type: application/json' ${4:+-H "x-forwarded-user: $4"} -d "${2:-{\}}" "$API$1"; }
decide() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 -X POST -H 'content-type: application/json' -H 'x-forwarded-user: drill-approver' -d "$2" "$API/api/holds/$1/decision"; }
releases() { curl -s http://127.0.0.1:18080/_state | node -pe 'JSON.parse(require("fs").readFileSync(0)).releases'; }

pkill -f failure-drill/fake-deps.mjs 2>/dev/null; pkill -f "src/server.mjs" 2>/dev/null; pg_kill 2>/dev/null; rm -rf $D; mkdir -p $D/skills; chmod 777 $D
[ "$(id -u)" = 0 ] && chown postgres $D
asuser "$PGBIN/initdb -D $D/pg -A trust -U postgres" >/dev/null && pg_up && asuser "$PGBIN/createdb -h 127.0.0.1 -p $PGPORT -U postgres holddesk"
P="Decide whether to release a credit hold. Reply with JSON."; printf '%s' "$P" > $D/skills/credit.md
SUM=$(printf '%s' "$P" | sha256sum | cut -d' ' -f1)
echo "{\"promptSha256\":\"$SUM\",\"tools\":[\"get_hold\",\"get_order\",\"get_customer_credit\"],\"maxToolCalls\":4,\"context\":[{\"id\":\"hold\",\"tool\":\"get_hold\",\"args\":{\"holdId\":\"\$holdId\"}},{\"id\":\"customer\",\"tool\":\"get_customer_credit\",\"args\":{\"customerId\":\"\$hold.customerId\"}}]}" > $D/skills/credit.json
node scripts/failure-drill/fake-deps.mjs >$D/deps.log 2>&1 & sleep 1
backend_up || exit 1

echo "== Baseline"
check "recommend H-2 answers 200" "$(code /api/holds/H-2/recommend)" 200
echo "== Drill 1: database killed mid-approval"
check "recommend H-1 before the failure" "$(code /api/holds/H-1/recommend)" 200
pg_kill; S=$(date +%s)
check "metrics say the database is down" "$(curl -s --max-time 8 $API/metrics | grep '^holddesk_database_up ')" "holddesk_database_up 0"
check "approval while the database is down is refused (not 200)" "$([ "$(decide H-1 '{"decision":"approve","comment":"drill: customer paid"}')" != 200 ] && echo refused)" refused
echo "  refusal took $(( $(date +%s) - S ))s"
check "no ERP release happened while the database was down" "$(releases)" 0
check "backend process is still alive" "$(kill -0 $BPID 2>/dev/null && echo alive)" alive
check "healthz still answers" "$(curl -s -o /dev/null -w '%{http_code}' $API/healthz)" 200
pg_up; sleep 1
check "metrics say the database is back" "$(curl -s --max-time 8 $API/metrics | grep '^holddesk_database_up ')" "holddesk_database_up 1"
check "approval works again after the database is back" "$(decide H-1 '{"decision":"approve","comment":"drill: customer paid"}')" 200
check "exactly one ERP release" "$(releases)" 1
check "stored audit chain verifies" "$(curl -s $API/api/audit/stored | node -pe 'const j=JSON.parse(require("fs").readFileSync(0)); JSON.stringify(j).includes("\"ok\":false")?"broken":"ok"')" ok

echo "== Drill 2: model gateway failures"
i=10
for m in down error hang; do
  i=$((i+1))
  curl -s -X PUT -d "{\"model\":\"$m\"}" http://127.0.0.1:18080/_mode >/dev/null; S=$(date +%s)
  out=$(curl -s --max-time 20 -X POST $API/api/holds/H-$i/recommend)
  check "model $m: answer degrades to a human review" "$(echo "$out" | node -pe 'JSON.parse(require("fs").readFileSync(0)).recommendation')" escalate
  echo "  model $m answered in $(( $(date +%s) - S ))s"
done
curl -s -X PUT -d '{"model":"ok"}' http://127.0.0.1:18080/_mode >/dev/null
check "model back: recommend works" "$(code /api/holds/H-13/recommend)" 200

echo "== Drill 3: backend killed between recommendation and approval"
check "recommend H-2" "$(code /api/holds/H-2/recommend)" 200
kill -9 $BPID; sleep 1; backend_up
check "a new backend can take the approval of H-2 (rejecting)" "$(decide H-2 '{"decision":"reject","comment":"drill"}')" 200
check "stored audit chain still verifies" "$(curl -s $API/api/audit/stored | node -pe 'JSON.stringify(JSON.parse(require("fs").readFileSync(0))).includes("\"ok\":false")?"broken":"ok"')" ok

echo "== Load (first run: 40 fresh holds, so every call reaches the model path; second run: repeat calls answered from the shared store)"
node scripts/failure-drill/load.mjs $API H-100..H-139 40 10
node scripts/failure-drill/load.mjs $API H-100..H-139 300 20
echo "== Result: $pass passed, $failn failed"
kill $BPID 2>/dev/null; pkill -f failure-drill/fake-deps.mjs; pg_kill
[ "$failn" = 0 ]
