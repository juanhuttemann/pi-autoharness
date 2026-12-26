from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from .fx import FxTable
from .projector import LedgerProjector
from .store import EventStore


def main(argv: list[str] | None = None) -> int:
	p = argparse.ArgumentParser(prog="ledger.cli")
	sub = p.add_subparsers(dest="cmd", required=True)
	rec = sub.add_parser("reconcile")
	rec.add_argument("events_file")
	rec.add_argument("--currency", default="USD")
	rec.add_argument("--fx", default=None)
	args = p.parse_args(argv)

	fx_rates = json.loads(Path(args.fx).read_text(encoding="utf-8")) if args.fx else []
	fx = FxTable(fx_rates)
	store = EventStore()
	for line in Path(args.events_file).read_text(encoding="utf-8").splitlines():
		if not line.strip():
			continue
		store.append(json.loads(line))
	proj = LedgerProjector(target_currency=args.currency, fx=fx)
	proj.apply_all(store.events())
	print(json.dumps(proj.summary(), sort_keys=True))
	return 0


if __name__ == "__main__":
	sys.exit(main())
