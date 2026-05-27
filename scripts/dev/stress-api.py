"""Stress-test the mrblunder backend.

Hammers the analysis + games endpoints concurrently to surface
saturation under realistic load — chiefly:
  - /api/analysis/multi-engine with maia+leela (cold-spawns lc0 each time)
  - /api/explore/analyze (Stockfish ladder)
  - mixed load: rapid /api/games during multi-engine bursts (the exact
    pattern that wedged the Games tab earlier this session).

Run from the project root:
    .venv/bin/python scripts/dev/stress-api.py

Prints a table per scenario with N, errors, p50/p95/p99/max latency.
"""
import asyncio
import statistics
import time
from collections import Counter

import httpx

BASE_URL = "http://127.0.0.1:8000"
# A representative midgame position for engine endpoints.
SAMPLE_FEN = "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3"


async def time_one(client, method, url, **kwargs):
    t0 = time.perf_counter()
    try:
        r = await client.request(method, url, **kwargs)
        dt_ms = (time.perf_counter() - t0) * 1000
        return r.status_code, dt_ms, None
    except Exception as exc:
        dt_ms = (time.perf_counter() - t0) * 1000
        return None, dt_ms, type(exc).__name__


async def run_concurrent(client, label, total, concurrency, build_request):
    sem = asyncio.Semaphore(concurrency)

    async def one(i):
        async with sem:
            return await time_one(client, *build_request(i)[:2],
                                  **build_request(i)[2])

    results = await asyncio.gather(*(one(i) for i in range(total)))
    latencies = [dt for _, dt, _ in results]
    statuses = Counter(s for s, _, _ in results)
    errors = Counter(e for _, _, e in results if e is not None)
    return _summary(label, total, concurrency, latencies, statuses, errors)


def _summary(label, total, concurrency, latencies, statuses, errors):
    latencies_sorted = sorted(latencies)
    p = lambda q: latencies_sorted[min(len(latencies_sorted) - 1,
                                       int(len(latencies_sorted) * q))]
    return {
        "label": label,
        "total": total,
        "concurrency": concurrency,
        "errors": dict(errors),
        "statuses": dict(statuses),
        "p50": p(0.50),
        "p95": p(0.95),
        "p99": p(0.99),
        "max": max(latencies),
        "mean": statistics.mean(latencies),
    }


def print_row(s):
    err_str = "errs=" + (",".join(f"{k}:{v}" for k, v in s["errors"].items())
                         or "0")
    bad_codes = {k: v for k, v in s["statuses"].items()
                 if k is None or (k >= 400)}
    bad_str = "bad=" + (",".join(f"{k}:{v}" for k, v in bad_codes.items())
                        or "0")
    print(f"  {s['label']:<42} n={s['total']:<3} c={s['concurrency']:<2} "
          f"p50={s['p50']:>7.1f}ms  p95={s['p95']:>7.1f}ms  "
          f"p99={s['p99']:>7.1f}ms  max={s['max']:>7.1f}ms  "
          f"{err_str}  {bad_str}")


# ---------- scenario builders ----------

def req_games(i):
    return "GET", f"{BASE_URL}/api/games?limit=51&offset=0", {}


def req_engines(i):
    return "GET", f"{BASE_URL}/api/analysis/engines", {}


def req_explore_analyze(i):
    return ("POST", f"{BASE_URL}/api/explore/analyze",
            {"json": {"fen": SAMPLE_FEN, "depth": 12, "multipv": 3},
             "timeout": 30.0})


def req_multi_stockfish(i):
    return ("POST", f"{BASE_URL}/api/analysis/multi-engine",
            {"json": {"fen": SAMPLE_FEN, "multipv": 3,
                      "engines": ["stockfish"]},
             "timeout": 60.0})


def req_multi_heavy(i):
    return ("POST", f"{BASE_URL}/api/analysis/multi-engine",
            {"json": {"fen": SAMPLE_FEN, "multipv": 3,
                      "engines": ["maia:1900", "leela:big"]},
             "timeout": 120.0})


# ---------- main ----------

async def main():
    print(f"Stress test → {BASE_URL}")
    print(f"FEN: {SAMPLE_FEN}\n")
    async with httpx.AsyncClient(http2=False) as client:
        # Sanity check.
        r = await client.get(f"{BASE_URL}/api/analysis/engines")
        print(f"engines = {r.json()}\n")

        results = []

        print("== Cheap endpoints ==")
        results.append(await run_concurrent(
            client, "GET /api/analysis/engines", 100, 20, req_engines))
        print_row(results[-1])
        results.append(await run_concurrent(
            client, "GET /api/games (list)", 100, 20, req_games))
        print_row(results[-1])

        print("\n== Stockfish analysis ==")
        results.append(await run_concurrent(
            client, "POST /api/explore/analyze d12", 20, 4,
            req_explore_analyze))
        print_row(results[-1])
        results.append(await run_concurrent(
            client, "POST /multi-engine [stockfish]", 12, 3,
            req_multi_stockfish))
        print_row(results[-1])

        # The "heavy NN engines" scenario used to be off-limits because
        # every request spawned fresh lc0 processes (~1.4GB each); now
        # that `engines/pool.py` keeps one subprocess alive per engine
        # identity, we can hammer it. First request still pays the boot
        # cost (~1-3s for leela:big cold), subsequent should be fast.
        print("\n== Heavy NN engines (maia + leela:big) ==")
        results.append(await run_concurrent(
            client, "POST /multi-engine [maia,leela:big]", 6, 2,
            req_multi_heavy))
        print_row(results[-1])

        print("\n== Mixed: /api/games under Stockfish-only multi-engine load ==")
        bg_task = asyncio.create_task(run_concurrent(
            client, "BG /multi-engine [stockfish]", 6, 2,
            req_multi_stockfish))
        await asyncio.sleep(0.3)
        fg = await run_concurrent(
            client, "FG /api/games (during load)", 30, 6, req_games)
        bg = await bg_task
        print_row(fg)
        print_row(bg)
        results.extend([fg, bg])

        print("\n== Mixed: /api/games under heavy NN load ==")
        bg_heavy = asyncio.create_task(run_concurrent(
            client, "BG /multi-engine [maia,leela:big]", 4, 2,
            req_multi_heavy))
        await asyncio.sleep(0.3)
        fg_heavy = await run_concurrent(
            client, "FG /api/games (during heavy)", 30, 6, req_games)
        bg_heavy_res = await bg_heavy
        print_row(fg_heavy)
        print_row(bg_heavy_res)
        results.extend([fg_heavy, bg_heavy_res])

    print("\nDone.")
    bad = [s for s in results
           if any((k is not None and k >= 400) for k in s["statuses"])
           or s["errors"]]
    if bad:
        print(f"\n⚠ {len(bad)} scenarios produced errors or non-2xx:")
        for s in bad:
            print_row(s)
    else:
        print("✓ No 5xx, no transport errors.")


if __name__ == "__main__":
    asyncio.run(main())
