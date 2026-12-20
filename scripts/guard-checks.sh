#!/usr/bin/env bash
# Negative checks for the hold-desk-backend chart: the library guards must refuse these.
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
helm dependency build charts/hold-desk-backend >/dev/null
expect_fail() {
  local why="$1"; shift
  if helm template neg charts/hold-desk-backend "$@" >/dev/null 2>&1; then echo "FAIL guard     $why (rendered, should be refused)"; fail=1
  else echo "ok   guard     $why"; fi
}
A="${ADAPTERS:-../foundation-cluster/adapters}"
[ -d "$A" ] || A=.foundation-cluster/adapters
expect_fail "no adapter file"    -f charts/hold-desk-backend/values-local.yaml
expect_fail "no environment"     -f "$A/local/values.yaml"
expect_fail "latest tag"         -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml --set image.tag=latest
expect_fail "unpinned image"     -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml --set image.digest=
expect_fail "sandbox to staging" -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-staging.yaml --set global.org.profile=sandbox
# Positive check: skill prompts render a ConfigMap and the mount values reach the Deployment.
out="$(helm template pos charts/hold-desk-backend -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml \
  --set skillPrompts.credit="prompt text" --set-string skillManifests.credit='{"tools":["get_hold"]}' \
  --set 'extraVolumes[0].name=skills' --set 'extraVolumes[0].configMap.name=hold-desk-skills' \
  --set 'extraVolumeMounts[0].name=skills' --set 'extraVolumeMounts[0].mountPath=/skills' --set 'extraVolumeMounts[0].readOnly=true' 2>&1)"
if echo "$out" | grep -q "credit.md" && echo "$out" | grep -q "credit.json" && echo "$out" | grep -q "mountPath: /skills"; then echo "ok   render    skill prompts ConfigMap and mount"; else echo "FAIL render    skill prompts ConfigMap and mount"; fail=1; fi
expect_fail "default role outside local" -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-staging.yaml --set defaultUserRole=approver
expect_fail "unknown default role"       -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml --set defaultUserRole=root
if helm template pos charts/hold-desk-backend -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml 2>&1 | grep -q "DEFAULT_USER_ROLE"; then echo "ok   render    local default role reaches the pod"; else echo "FAIL render    local default role"; fail=1; fi
echo "guard-checks: $([ $fail = 0 ] && echo ok || echo FAIL)"
exit $fail
