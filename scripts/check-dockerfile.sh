#!/usr/bin/env bash
# Every FROM must name its image by digest, and no tag may be latest. Usage: check-dockerfile.sh [Dockerfile ...]
set -uo pipefail
files=("$@"); [ ${#files[@]} -gt 0 ] || files=(Dockerfile)
fail=0
for f in "${files[@]}"; do
  while IFS= read -r line; do
    img="$(awk '{ for (i = 2; i <= NF; i++) if ($i !~ /^--/) { print $i; exit } }' <<<"$line")"
    [ "$img" = scratch ] && continue
    case "$img" in *@sha256:????????????????????????????????????????????????????????????????) ;; *) echo "FAIL $f: $img is not pinned by digest"; fail=1 ;; esac
    case "$img" in *:latest|*:latest@*) echo "FAIL $f: $img uses the latest tag"; fail=1 ;; esac
  done < <(grep -iE '^FROM[[:space:]]' "$f")
done
[ $fail = 0 ] && echo "ok   dockerfile pins"
exit $fail
