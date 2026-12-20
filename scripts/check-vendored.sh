#!/usr/bin/env bash
# Fails if the vendored platform-service library drifted from foundation-cluster main.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
git clone -q --depth 1 https://github.com/Platform-all-the-things/foundation-cluster "$tmp/fc"
diff -r -x VENDORED.md "$tmp/fc/charts/platform-service" charts/platform-service \
  && echo "ok   vendored platform-service matches foundation-cluster main"
