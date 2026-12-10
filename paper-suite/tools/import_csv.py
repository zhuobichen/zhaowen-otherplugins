"""Import a paper-relevance score CSV into Paper Suite's relevance.json.

The old pipeline (the paper-relevance skill) wrote one row per item with a
normalised score, a confidence and a gate decision. Paper Suite stores a smaller
shape: score + a human-readable reason. This maps one to the other so an
existing library of scores does not have to be recomputed.

Usage:
    python import_csv.py <scores.csv> [--data-dir <zotero data dir>]

Writes <data dir>/paper-suite/relevance.json, merging with what is already
there (CSV rows win).
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sys
import time


def default_data_dir() -> str:
    """Best-effort Zotero data directory for this user."""
    candidates = [
        os.path.join(os.environ.get("USERPROFILE", ""), "Zotero"),
        os.path.join(os.path.expanduser("~"), "Zotero"),
    ]
    for c in candidates:
        if c and os.path.isdir(c) and os.path.exists(os.path.join(c, "zotero.sqlite")):
            return c
    return candidates[0] if candidates else ""


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("csv_path")
    ap.add_argument("--data-dir", default=None)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    data_dir = args.data_dir or default_data_dir()
    if not data_dir:
        print("cannot determine the Zotero data directory; pass --data-dir", file=sys.stderr)
        return 2

    suite_dir = os.path.join(data_dir, "paper-suite")
    out_path = os.path.join(suite_dir, "relevance.json")

    store = {"version": 1, "scores": {}}
    if os.path.exists(out_path):
        try:
            with open(out_path, encoding="utf-8") as f:
                existing = json.load(f)
            if isinstance(existing, dict) and isinstance(existing.get("scores"), dict):
                store = existing
        except Exception as exc:  # noqa: BLE001
            print(f"existing {out_path} unreadable, starting fresh: {exc}", file=sys.stderr)

    now = int(time.time() * 1000)
    imported = skipped = 0

    with open(args.csv_path, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            key = (row.get("key") or "").strip()
            raw = (row.get("score_normalized") or "").strip()
            if not key or not raw:
                skipped += 1
                continue
            try:
                score = float(raw)
            except ValueError:
                skipped += 1
                continue

            conf = (row.get("confidence") or "").strip()
            decision = (row.get("decision") or "").strip()
            cited = (row.get("already_cited") or "").strip().lower() == "true"
            rubric = (row.get("rubric_id") or "").strip()
            mode = (row.get("mode") or "").strip()

            bits = []
            if decision:
                bits.append(f"判定 {decision}")
            if conf:
                bits.append(f"置信度 {conf}")
            if cited:
                bits.append("已在正文引用")
            if mode:
                bits.append(f"来源 {mode}")
            reason = "；".join(bits) or "由旧版 paper-relevance 导入"

            store["scores"][key] = {
                "score": round(score),
                "reason": reason,
                "model": f"paper-relevance/{rubric or 'legacy'}",
                "ts": now,
                "importedFrom": os.path.basename(args.csv_path),
            }
            imported += 1

    print(f"imported {imported}, skipped {skipped}, total now {len(store['scores'])}")
    print(f"target: {out_path}")

    if args.dry_run:
        print("dry run, nothing written")
        return 0

    os.makedirs(suite_dir, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(store, f, ensure_ascii=False, indent=1)
    print("written")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
