#!/usr/bin/env bash
# Sign an image, attach an SBOM and an AI-BOM as attestations, then verify, and prove the refusals.
# Key-based cosign against a local registry: no GHCR, no public transparency log, no cloud.
# Env: IMAGE_A, IMAGE_B  digest-pinned refs of two different images already in a registry reachable from here
#      AI_BOM             path of the AI-BOM JSON (default /tmp/ai-bom.json)
#      COSIGN, SYFT       binaries (default from PATH)
set -euo pipefail
COSIGN="${COSIGN:-cosign}"; SYFT="${SYFT:-syft}"; AI_BOM="${AI_BOM:-/tmp/ai-bom.json}"
: "${IMAGE_A:?}" "${IMAGE_B:?}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export COSIGN_PASSWORD=""
SBOM_TYPE=cyclonedx
AIBOM_TYPE=https://platform-all-the-things.dev/ai-bom/v1
ok()   { echo "ok   $*"; }
bad()  { echo "FAIL $*"; exit 1; }
must_fail() { local why="$1"; shift; if "$@" >"$T/out" 2>&1; then echo "FAIL $why was accepted"; cat "$T/out"; exit 1; fi; ok "refused $why"; }

(cd "$T" && "$COSIGN" generate-key-pair >/dev/null 2>&1 && mv cosign.key a.key && mv cosign.pub a.pub && "$COSIGN" generate-key-pair >/dev/null 2>&1 && mv cosign.key b.key && mv cosign.pub b.pub)
VERIFY=("$COSIGN" verify --insecure-ignore-tlog --private-infrastructure)
VATT=("$COSIGN" verify-attestation --insecure-ignore-tlog --private-infrastructure)

"$SYFT" "registry:$IMAGE_A" -o cyclonedx-json="$T/sbom.json" -q
python3 -c "import json,sys; d=json.load(open('$T/sbom.json')); assert d['bomFormat']=='CycloneDX' and d['components'], 'empty SBOM'"
ok "SBOM generated for the image (CycloneDX, has components)"

"$COSIGN" sign --yes --key "$T/a.key" --tlog-upload=false "$IMAGE_A" >/dev/null 2>&1
"$COSIGN" attest --yes --key "$T/a.key" --tlog-upload=false --type "$SBOM_TYPE" --predicate "$T/sbom.json" "$IMAGE_A" >/dev/null 2>&1
"$COSIGN" attest --yes --key "$T/a.key" --tlog-upload=false --type "$AIBOM_TYPE" --predicate "$AI_BOM" "$IMAGE_A" >/dev/null 2>&1
ok "signed and attested (SBOM, AI-BOM)"

"${VERIFY[@]}" --key "$T/a.pub" "$IMAGE_A" >/dev/null 2>&1 || bad "signed image failed verification"
ok "signature verifies with the release key"
"${VATT[@]}" --key "$T/a.pub" --type "$SBOM_TYPE" "$IMAGE_A" >/dev/null 2>&1 || bad "SBOM attestation failed verification"
"${VATT[@]}" --key "$T/a.pub" --type "$AIBOM_TYPE" "$IMAGE_A" >"$T/att.json" 2>/dev/null || bad "AI-BOM attestation failed verification"
python3 - "$T/att.json" "$AI_BOM" <<'PY' || bad "attested AI-BOM differs from the file"
import base64, json, sys
env = json.loads(open(sys.argv[1]).read().splitlines()[0])
pred = json.loads(base64.b64decode(env["payload"]))["predicate"]
assert pred == json.load(open(sys.argv[2])), "payload differs"
PY
ok "SBOM and AI-BOM attestations verify and carry the exact documents"

must_fail "unsigned image"                            "${VERIFY[@]}" --key "$T/a.pub" "$IMAGE_B"
must_fail "signature made by another key"             "${VERIFY[@]}" --key "$T/b.pub" "$IMAGE_A"
must_fail "image without an SBOM attestation"         "${VATT[@]}" --key "$T/a.pub" --type "$SBOM_TYPE" "$IMAGE_B"
must_fail "image without an AI-BOM attestation"       "${VATT[@]}" --key "$T/a.pub" --type "$AIBOM_TYPE" "$IMAGE_B"
must_fail "attestation verified with another key"     "${VATT[@]}" --key "$T/b.pub" --type "$SBOM_TYPE" "$IMAGE_A"
must_fail "attestation of a type nobody attested"     "${VATT[@]}" --key "$T/a.pub" --type slsaprovenance "$IMAGE_A"
echo "sign-verify: ok"
