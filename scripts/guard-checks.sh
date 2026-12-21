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
# Shared kill switch: more than one replica outside local must have it; enabling it renders the store, a one-ConfigMap Role and the env.
expect_fail "2 replicas in production without the shared kill switch" -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-production.yaml --set killSwitch.shared.enabled=false
expect_fail "bad kill switch ConfigMap name" -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml --set killSwitch.shared.enabled=true --set 'killSwitch.shared.configMap=Bad_Name'
expect_fail "authz off outside local"            -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-staging.yaml --set authz.mode=off
expect_fail "no gateway secret outside local"    -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-staging.yaml --set authz.gatewaySecret.existingSecret=
expect_fail "unknown authz mode"                 -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml --set authz.mode=maybe
expect_fail "audit volume and database together" -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-production.yaml --set audit.persistence.enabled=true --set replicaCount=1
expect_fail "audit file with several replicas"   -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-production.yaml --set audit.persistence.enabled=true --set audit.database.existingSecret=
expect_fail "retention without the shared database" -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml --set audit.retentionDays=365
if helm template pos charts/hold-desk-backend -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-production.yaml --set audit.retentionDays=2555 2>&1 | grep -A1 "AUDIT_RETENTION_DAYS" | grep -q '"2555"'; then echo "ok   render    retention days reach the pod with the database store"; else echo "FAIL render    retention days"; fail=1; fi
ks="$(helm template pos charts/hold-desk-backend -f "$A/gke/values.yaml" -f charts/hold-desk-backend/values-production.yaml 2>&1)"
if echo "$ks" | grep -q "KILL_SWITCH_CONFIGMAP" && echo "$ks" | grep -q 'resourceNames: \["hold-desk-killswitch"\]' && echo "$ks" | grep -q "kind: RoleBinding" && ! echo "$ks" | grep -E 'verbs:.*(create|delete|list|watch|update|\*)' >/dev/null; then echo "ok   render    shared kill switch: ConfigMap, Role limited to get/patch on one name, env"; else echo "FAIL render    shared kill switch"; fail=1; fi
if helm template pos charts/hold-desk-backend -f "$A/local/values.yaml" -f charts/hold-desk-backend/values-local.yaml 2>&1 | grep -q "kind: Role"; then echo "FAIL render    local renders RBAC without the shared kill switch"; fail=1; else echo "ok   render    local has no kill switch RBAC"; fi
echo "guard-checks: $([ $fail = 0 ] && echo ok || echo FAIL)"
exit $fail
