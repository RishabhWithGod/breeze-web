"""Human-review CLI for the persistent symbol library (Phase 5.5).

Operator actions that move discovered CANDIDATE symbols along the lifecycle:

    python -m app.services.symbol_review queue
    python -m app.services.symbol_review approve "glass break sensor"
    python -m app.services.symbol_review reject  "250197"
    python -m app.services.symbol_review rename  "sensor 48" "occupancy sensor"
    python -m app.services.symbol_review merge   "exit" "exit sign"

Uses the configured ``symbol_library_dir`` (override with SYMBOL_LIBRARY_DIR).
This never runs during analysis; it only edits the store.
"""
from __future__ import annotations

import argparse
import json
import sys

from app.config import get_settings
from app.services.symbol_library import SymbolLibrary


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="symbol_review")
    sub = p.add_subparsers(dest="action", required=True)
    sub.add_parser("queue", help="list candidates awaiting review")
    for act in ("approve", "reject"):
        sp = sub.add_parser(act)
        sp.add_argument("canonical")
        sp.add_argument("--actor", default="human")
    for act in ("rename", "merge"):
        sp = sub.add_parser(act)
        sp.add_argument("source")
        sp.add_argument("target")
        sp.add_argument("--actor", default="human")
    args = p.parse_args(argv)

    lib = SymbolLibrary(get_settings().symbol_library_dir)
    if args.action == "queue":
        q = lib.review_queue()
        print(json.dumps([{"canonical": m["canonical"], "id": m.get("id"),
                           "aliases": m.get("aliases", [])} for m in q], indent=2))
        return 0
    if args.action in ("approve", "reject"):
        ok = getattr(lib, args.action)(args.canonical, actor=args.actor)
    else:  # rename / merge
        fn = lib.rename if args.action == "rename" else lib.merge
        ok = fn(args.source, args.target, actor=args.actor)
    print(f"{args.action}: {'ok' if ok else 'FAILED (unknown symbol?)'}")
    return 0 if ok else 1


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
