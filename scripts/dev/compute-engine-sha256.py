"""Compute SHA256 of every unique URL in engines.json, stream-only.

Read-only — doesn't modify the catalog. Prints a JSON map
{url: sha256} that the patch step consumes. Streams chunks through
hashlib so we never have the full archive on disk.
"""
from __future__ import annotations

import concurrent.futures
import hashlib
import json
import sys
from pathlib import Path

import httpx


CATALOG = Path(__file__).resolve().parents[2] / "src/mrblunder/data/catalog/engines.json"
USER_AGENT = "mrblunder-bench/0.1 (catalog sha256 fill)"
TIMEOUT = httpx.Timeout(60.0, read=None)


def stream_sha(url: str) -> tuple[str, str | None, str | None]:
    h = hashlib.sha256()
    try:
        with httpx.Client(timeout=TIMEOUT, follow_redirects=True,
                          headers={"User-Agent": USER_AGENT}) as c:
            with c.stream("GET", url) as r:
                r.raise_for_status()
                for chunk in r.iter_bytes(chunk_size=1 << 16):
                    h.update(chunk)
        return url, h.hexdigest(), None
    except Exception as exc:
        return url, None, f"{type(exc).__name__}: {exc}"


def main():
    with open(CATALOG) as f:
        cat = json.load(f)
    entries = cat if isinstance(cat, list) else cat.get("engines", [])
    unique_urls = sorted({e["url"] for e in entries})
    print(f"# {len(unique_urls)} unique URLs across {len(entries)} entries",
          file=sys.stderr)

    results: dict[str, str | None] = {}
    errors: dict[str, str] = {}

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futures = {pool.submit(stream_sha, u): u for u in unique_urls}
        for fut in concurrent.futures.as_completed(futures):
            url, sha, err = fut.result()
            if sha:
                results[url] = sha
                print(f"OK  {sha[:16]}…  {url}", file=sys.stderr)
            else:
                errors[url] = err or "unknown"
                print(f"ERR {url}: {err}", file=sys.stderr)

    # Stable JSON output to stdout
    out = {
        "computed": dict(sorted(results.items())),
        "errors": dict(sorted(errors.items())),
    }
    json.dump(out, sys.stdout, indent=2)
    print(file=sys.stdout)


if __name__ == "__main__":
    main()
