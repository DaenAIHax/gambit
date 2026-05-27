"""Apply computed SHA256 values back into engines.json.

Reads the JSON produced by compute-engine-sha256.py from stdin or a
path, then writes the catalog in-place with sha256 filled. Refuses
to run if any URL is missing from the input — partial fills mean
the verification gate stays disabled for some engines.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path


CATALOG = Path(__file__).resolve().parents[2] / "src/mrblunder/data/catalog/engines.json"


def main():
    if len(sys.argv) > 1:
        src = Path(sys.argv[1]).read_text()
    else:
        src = sys.stdin.read()
    payload = json.loads(src)
    computed = payload.get("computed") or {}
    errors = payload.get("errors") or {}

    with CATALOG.open() as f:
        cat = json.load(f)
    is_list = isinstance(cat, list)
    entries = cat if is_list else cat["engines"]

    missing = [e["id"] for e in entries if e["url"] not in computed]
    if missing:
        print(f"REFUSING: {len(missing)} entries have no SHA — partial fill "
              f"would leave the gate disabled for: {missing[:5]}…", file=sys.stderr)
        if errors:
            print(f"compute-step errors: {errors}", file=sys.stderr)
        sys.exit(1)

    changed = 0
    for e in entries:
        new_sha = computed[e["url"]]
        if e.get("sha256") != new_sha:
            e["sha256"] = new_sha
            changed += 1

    with CATALOG.open("w") as f:
        json.dump(cat if is_list else cat, f, indent=2)
        f.write("\n")
    print(f"OK: updated {changed}/{len(entries)} entries", file=sys.stderr)


if __name__ == "__main__":
    main()
