#!/usr/bin/env bash
# Shared kill switch with two real replicas on kind. Builds the backend image from this checkout, serves it from a
# registry the nodes can pull from (no GHCR, no pull secret), installs the chart with two replicas and the shared
# switch, then proves: a change through one pod reaches the other, a helm upgrade keeps the engaged tier, and when the
# pods lose access to the store both fail closed to halt and recover afterwards.
# Env: ADAPTERS (path of foundation-cluster adapters, default .foundation-cluster/adapters). Needs kind, helm, kubectl, docker, curl.
set -euo pipefail
cd "$(dirname "$0")/.."
A="${ADAPTERS:-.foundation-cluster/adapters}"
NS=hold-desk
REL=hd
ADMIN=(-H "x-forwarded-user: sec-oncall" -H "x-forwarded-groups: platform-security" -H "content-type: application/json")
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
ok()  { echo "ok   $1"; }
die() { echo "FAIL $1"; kubectl -n "$NS" get pods -o wide || true; kubectl -n "$NS" logs -l app.kubernetes.io/instance=$REL --tail=40 --prefix || true; exit 1; }

# 1. Registry the nodes can reach, on the kind network, addressed as localhost:5001 from the host and from the nodes.
docker run -d --restart=always -p 127.0.0.1:5001:5000 --network bridge --name kind-registry registry:2 >/dev/null
docker network connect kind kind-registry
for node in $(kind get nodes --name "${KIND_CLUSTER:-kill-switch}"); do
  docker exec "$node" mkdir -p /etc/containerd/certs.d/localhost:5001
  printf '[host."http://kind-registry:5000"]\n' | docker exec -i "$node" tee /etc/containerd/certs.d/localhost:5001/hosts.toml >/dev/null
done
for i in $(seq 1 20); do curl -fs http://localhost:5001/v2/ >/dev/null && break; sleep 1; done

# 2. Image from this checkout, pushed, pinned by the digest the registry reports.
docker build -q -t localhost:5001/hold-desk-backend:ci . >/dev/null
docker push -q localhost:5001/hold-desk-backend:ci >/dev/null
DIGEST="$(docker inspect --format '{{index .RepoDigests 0}}' localhost:5001/hold-desk-backend:ci | sed 's/.*@//')"
[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "no digest for the pushed image: $DIGEST"
ok "image built and pushed: $DIGEST"

# The nodes must be able to pull it before the chart is involved.
node="$(kind get nodes --name "${KIND_CLUSTER:-kill-switch}" | head -1)"
docker exec "$node" crictl pull "localhost:5001/hold-desk-backend:ci@$DIGEST" >/tmp/crictl.out 2>&1 || { cat /tmp/crictl.out; docker exec "$node" sh -c 'grep -n "config_path\|registry" /etc/containerd/config.toml | head -20; ls -R /etc/containerd/certs.d'; die "node cannot pull from the local registry"; }
ok "node pulls from the local registry"

# 3. Chart, two replicas, shared kill switch.
helm dependency build charts/hold-desk-backend >/dev/null
install() {
  helm upgrade --install "$REL" charts/hold-desk-backend -n "$NS" --create-namespace -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml \
    --set image.repository=localhost:5001/hold-desk-backend --set image.tag=ci --set "image.digest=$DIGEST" --set replicaCount=2 --set killSwitch.shared.enabled=true --wait --timeout 4m
}
install >/dev/null || die "chart did not install"
kubectl -n "$NS" rollout status deploy --timeout=180s >/dev/null || die "pods not ready"
mapfile -t PODS < <(kubectl -n "$NS" get pods -l app.kubernetes.io/instance=$REL -o jsonpath='{.items[*].metadata.name}' | tr ' ' '\n')
[ "${#PODS[@]}" = 2 ] || die "expected 2 pods, got ${#PODS[@]}"
ok "two replicas running with the shared kill switch"
n=0; PORTS=(18081 18082)
for p in "${PODS[@]}"; do kubectl -n "$NS" port-forward "pod/$p" "${PORTS[$n]}:8080" >/dev/null 2>&1 & PIDS+=($!); n=$((n+1)); done
for port in "${PORTS[@]}"; do for i in $(seq 1 30); do curl -fs "http://localhost:$port/healthz" >/dev/null && break; sleep 1; done; done

tier() { curl -s "http://localhost:$1/api/admin/killswitch" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tier"])'; }
code_recommend() { curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$1/api/holds/H-1/recommend"; }
wait_tier() { # port want seconds
  for i in $(seq 1 "$3"); do [ "$(tier "$1" 2>/dev/null || echo x)" = "$2" ] && return 0; sleep 1; done; return 1
}
[ "$(tier 18081)" = 0 ] && [ "$(tier 18082)" = 0 ] || die "switch not off at start"
[ "$(code_recommend 18082)" != 503 ] || die "recommend blocked while the switch is off"

# 4. A change through one pod reaches the other.
curl -fs -X PUT "${ADMIN[@]}" -d '{"tier":2,"reason":"live drill"}' http://localhost:18081/api/admin/killswitch >/dev/null || die "engaging the switch failed"
wait_tier 18082 2 15 || die "the other replica never saw tier 2"
[ "$(code_recommend 18082)" = 503 ] || die "the other replica still served a recommendation at tier 2"
ok "engaged on one pod, refused on the other"
# A caller outside the security group cannot change it.
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H 'x-forwarded-user: kb' -H 'x-forwarded-groups: approver' -H 'content-type: application/json' -d '{"tier":0}' http://localhost:18082/api/admin/killswitch)" = 403 ] || die "non-security caller could change the switch"
ok "non-security caller refused"

# 5. A helm upgrade keeps the engaged tier.
install >/dev/null || die "helm upgrade failed"
kubectl -n "$NS" rollout status deploy --timeout=180s >/dev/null
[ "$(kubectl -n "$NS" get cm hold-desk-killswitch -o jsonpath='{.data.state}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["tier"])')" = 2 ] || die "helm upgrade reset the engaged tier"
ok "helm upgrade kept the engaged tier"

# 6. Lift it on the other pod; the first one follows.
curl -fs -X PUT "${ADMIN[@]}" -d '{"tier":0}' http://localhost:18082/api/admin/killswitch >/dev/null || die "lifting the switch failed"
wait_tier 18081 0 15 || die "the first replica never saw the switch lifted"
ok "lifted on one pod, lifted on the other"

# 7. Lose access to the store: both pods fail closed, then recover.
kubectl -n "$NS" delete rolebinding hold-desk-killswitch >/dev/null
wait_tier 18081 3 40 && wait_tier 18082 3 40 || die "pods did not fail closed after losing the store"
[ "$(code_recommend 18081)" = 503 ] || die "a pod that lost the store still served a recommendation"
ok "store access lost: both pods halted"
install >/dev/null || die "restoring access failed"
wait_tier 18081 0 40 && wait_tier 18082 0 40 || die "pods did not recover after the store came back"
ok "store access restored: both pods recovered"
echo "kill-switch-kind test: ok"
