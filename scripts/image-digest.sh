#!/usr/bin/env bash
# Builds the image twice for the runner's own architecture as an OCI archive with fixed timestamps,
# prints its digest, and fails if the two builds differ. Nothing is pushed anywhere.
# Usage: image-digest.sh [out-file]     Needs docker with buildx (docker-container driver).
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-image-digest.txt}"
export SOURCE_DATE_EPOCH=0
docker buildx inspect digest-builder >/dev/null 2>&1 || docker buildx create --name digest-builder --driver docker-container >/dev/null
build() { docker buildx build --builder digest-builder --provenance=false --sbom=false \
  --output "type=oci,dest=$1,rewrite-timestamp=true" . >/dev/null; }
digest() { tar -xOf "$1" index.json | python3 -c 'import json,sys; print(json.load(sys.stdin)["manifests"][0]["digest"])'; }
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
build "$t/a.tar"; build "$t/b.tar"
a="$(digest "$t/a.tar")"; b="$(digest "$t/b.tar")"
case "$a" in sha256:????????????????????????????????????????????????????????????????) ;; *) echo "FAIL not a digest: $a"; exit 1 ;; esac
if [ "$a" != "$b" ]; then echo "FAIL build is not reproducible: $a != $b"; exit 1; fi
echo "$(uname -m) $a" | tee "$OUT"
echo "ok   reproducible image digest $a"
