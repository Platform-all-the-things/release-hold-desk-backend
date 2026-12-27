#!/usr/bin/env bash
# Capability 3.4 / S4.4: Trivy container image and dependency vulnerability scan.
set -euo pipefail
cd "$(dirname "$0")/.."

TRIVY_IMAGE="docker.io/aquasec/trivy:0.69.3@sha256:bcc376de8d77cfe086a917230e818dc9f8528e3c852f7b1aff648949b6258d1c"
MODE="gate"
IGNORE_FILE=".trivyignore.yaml"
REPORT_DIR="${REPORT_DIR:-}"
CACHE_DIR="${TRIVY_CACHE_DIR:-$HOME/.cache/trivy}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --ignorefile) IGNORE_FILE="$2"; shift 2 ;;
    --report-dir) REPORT_DIR="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$CACHE_DIR"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

docker build -q -t hold-desk-backend-trivy:ci . >/dev/null
docker save hold-desk-backend-trivy:ci -o "$WORK/image.tar"

run_trivy() {
  docker run --rm \
    -v "$PWD:/work:ro" \
    -v "$WORK:/scan:ro" \
    -v "$CACHE_DIR:/root/.cache" \
    "$TRIVY_IMAGE" "$@"
}

if [ "$MODE" = "report" ]; then
  run_trivy fs --skip-version-check --scanners vuln --include-dev-deps --severity HIGH,CRITICAL --exit-code 0 /work
  run_trivy image --skip-version-check --scanners vuln --severity HIGH,CRITICAL --exit-code 0 --input /scan/image.tar
  if [ -n "$REPORT_DIR" ]; then
    mkdir -p "$REPORT_DIR"
    run_trivy fs --skip-version-check --scanners vuln --include-dev-deps --severity HIGH,CRITICAL --format json --exit-code 0 /work \
      > "$REPORT_DIR/trivy-fs-report.json"
    run_trivy image --skip-version-check --scanners vuln --severity HIGH,CRITICAL --format json --exit-code 0 --input /scan/image.tar \
      > "$REPORT_DIR/trivy-image-report.json"
  fi
  echo "trivy-scan (report): ok"
elif [ "$MODE" = "gate" ]; then
  python3 scripts/validate_trivyignore.py "$IGNORE_FILE"
  run_trivy fs --skip-version-check --scanners vuln --include-dev-deps --severity CRITICAL --exit-code 1 \
    --ignorefile "/work/$IGNORE_FILE" /work
  run_trivy image --skip-version-check --scanners vuln --severity CRITICAL --exit-code 1 \
    --ignorefile "/work/$IGNORE_FILE" --input /scan/image.tar
  echo "trivy-scan (gate): ok"
else
  echo "Invalid --mode '$MODE' (expected report or gate)" >&2
  exit 2
fi
