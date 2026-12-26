from __future__ import annotations

from typing import Any


def upcast_event(raw: dict[str, Any]) -> dict[str, Any]:
	"""Convert legacy v1 event dicts to canonical v2 format."""
	ev = dict(raw)
	if ev.get("schema_version") == 2:
		return ev
	ev["schema_version"] = 2
	ev.setdefault("tenant_id", "default")
	ev.setdefault("currency", "USD")
	if "amount" in ev and "amount_cents" not in ev:
		ev["amount_cents"] = int(ev.pop("amount") * 100)
	if "tax_amount" in ev and "tax_cents" not in ev:
		ev["tax_cents"] = int(ev.pop("tax_amount") * 100)
	if "discount_amount" in ev and "discount_cents" not in ev:
		ev["discount_cents"] = int(ev.pop("discount_amount") * 100)
	return ev