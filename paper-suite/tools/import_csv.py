"""Import a paper-relevance score CSV into Paper Suite's relevance.json.

Those CSVs were produced by the old paper-relevance skill, which called the Jev
Score primitive: every row already carries a probability-weighted score, a
confidence derived from the same distribution, the gate decision, and the frozen
rubric fingerprint. All of that is preserved here rather than flattened into a
single number, so imported rows stay comparable with newly scored ones and the
column can still show `c0.64` / 「待定」 exactly as before.

Usage:
    python import_csv.py <scores.csv> [--data-dir <zotero data dir>] [--dry-run]
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sys
import time


def default_data_dir() -> str:
    candidates = [
        os.path.join(os.environ.get("USERPROFILE", ""), "Zotero"),
        os.path.join(os.path.expanduser("~"), "Zotero"),
    ]
    for c in candidates:
        if c and os.path.isdir(c) and os.path.exists(os.path.join(c, "zotero.sqlite")):
            return c
    return candidates[0] if candidates else ""


def as_float(value: str):
    try:
        return float((value or "").strip())
    except ValueError:
        return None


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
            norm = as_float(row.get("score_normalized"))
            if not key or norm is None:
                skipped += 1
                continue

            decision = (row.get("decision") or "").strip()
            conf = as_float(row.get("confidence"))
            mode = (row.get("mode") or "").strip()
            cited = (row.get("already_cited") or "").strip().lower() == "true"

            notes = []
            if mode:
                notes.append(f"来源 {mode}")
            if cited:
                notes.append("已在正文引用")

            store["scores"][key] = {
                "score": round(norm, 1),
                "scoreRaw": as_float(row.get("score_raw")),
                "confidence": conf,
                "decision": decision,
                # `cited` stays a real field rather than prose: the cell draws a
                # "Cite" badge from it, and prose is the wrong thing to parse.
                "cited": cited,
                "reason": "；".join(notes),
                "model": (row.get("model") or "").strip(),
                # These rows came from the Jev Score primitive, so they must be
                # labelled as such — otherwise the column would present them as
                # comparable to a direct-chat integer.
                "backend": "jev",
                "rubricId": (row.get("rubric_id") or "").strip(),
                "rubricVersion": as_float(row.get("rubric_version")),
                "rubricSha": (row.get("rubric_sha256") or "").strip(),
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
