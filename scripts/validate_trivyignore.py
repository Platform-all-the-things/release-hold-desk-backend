#!/usr/bin/env python3
"""Validate .trivyignore.yaml governance rules.

Every ignored vulnerability entry must:
  - specify a valid CVE/GHSA id
  - include a non-empty rationale statement (>= 20 chars)
  - specify an expired_at ISO date (YYYY-MM-DD) in the future and <= 180 days from today
  - scope ignores via explicit non-wildcard paths
Only the `vulnerabilities` top-level key is permitted (no unvalidated
`misconfigurations`, `secrets`, or `licenses` suppressions).
"""
import argparse
import datetime
import re
import sys

import yaml

ID_RE = re.compile(r"^(CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$")
MAX_WINDOW_DAYS = 180
ALLOWED_TOP_KEYS = {"vulnerabilities"}
GLOB_CHARS_RE = re.compile(r"[*?\[\]]")


def _parse_date(val):
    if isinstance(val, datetime.datetime):
        return val.date()
    if isinstance(val, datetime.date):
        return val
    if isinstance(val, str):
        try:
            return datetime.date.fromisoformat(val.strip())
        except ValueError:
            return None
    return None


def validate_ignore_doc(doc, today=None):
    problems = []
    if today is None:
        today = datetime.date.today()
    if not isinstance(doc, dict):
        return ["ignore file must be a YAML mapping"]

    extra_keys = sorted(set(doc.keys()) - ALLOWED_TOP_KEYS)
    if extra_keys:
        problems.append(
            f"disallowed top-level ignore section(s): {', '.join(extra_keys)} "
            "(only 'vulnerabilities' is allowed)"
        )

    vulns = doc.get("vulnerabilities")
    if vulns is None:
        return problems
    if not isinstance(vulns, list):
        problems.append("vulnerabilities must be a list")
        return problems

    for idx, entry in enumerate(vulns):
        loc = f"vulnerabilities[{idx}]"
        if not isinstance(entry, dict):
            problems.append(f"{loc}: entry must be a mapping")
            continue
        vid = str(entry.get("id") or "").strip()
        if not ID_RE.match(vid):
            problems.append(f"{loc}: invalid or missing vulnerability id {vid!r}")

        stmt = str(entry.get("statement") or "").strip()
        if len(stmt) < 20:
            problems.append(f"{loc} ({vid}): statement must document rationale (>= 20 chars)")

        exp = _parse_date(entry.get("expired_at"))
        if exp is None:
            problems.append(f"{loc} ({vid}): expired_at must be a valid YYYY-MM-DD date")
        else:
            if exp <= today:
                problems.append(f"{loc} ({vid}): expired_at {exp.isoformat()} is expired (<= {today.isoformat()})")
            elif (exp - today).days > MAX_WINDOW_DAYS:
                problems.append(
                    f"{loc} ({vid}): expired_at {exp.isoformat()} exceeds {MAX_WINDOW_DAYS}-day maximum window"
                )

        paths = entry.get("paths")
        if not isinstance(paths, list) or not paths:
            problems.append(f"{loc} ({vid}): paths must be a non-empty list (no unscoped blanket ignores)")
        else:
            for p in paths:
                ps = str(p or "").strip()
                if not ps or ps in ("*", "**", "/", "./") or GLOB_CHARS_RE.search(ps) or ".*" in ps:
                    problems.append(f"{loc} ({vid}): wildcard/blanket path {ps!r} is not allowed")

    return problems


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ignorefile", nargs="?", default=".trivyignore.yaml")
    args = parser.parse_args(argv)

    try:
        with open(args.ignorefile, encoding="utf-8") as fh:
            doc = yaml.safe_load(fh) or {}
    except (OSError, yaml.YAMLError) as exc:
        print(f"FAIL cannot read {args.ignorefile}: {exc}")
        return 1

    problems = validate_ignore_doc(doc)
    for p in problems:
        print(f"FAIL {p}")
    if problems:
        print(f"trivyignore-policy: FAIL ({len(problems)} issue(s))")
        return 1
    print(f"ok   validated {args.ignorefile}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
