from __future__ import annotations

from decimal import Decimal, ROUND_HALF_EVEN


def allocate_cents(total_cents: int, weights: dict[str, int | Decimal]) -> dict[str, int]:
	"""Allocate total_cents proportionally across keys."""
	if not weights:
		return {}
	total_w = sum(Decimal(str(w)) for w in weights.values())
	if total_w == 0:
		return {k: 0 for k in weights}
	out: dict[str, int] = {}
	for k, w in weights.items():
		share = (Decimal(total_cents) * Decimal(str(w)) / total_w).quantize(Decimal("1"), rounding=ROUND_HALF_EVEN)
		out[k] = int(share)
	return out
