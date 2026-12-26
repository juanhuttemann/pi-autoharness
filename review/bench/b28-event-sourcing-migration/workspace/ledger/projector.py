from __future__ import annotations

from copy import deepcopy
from typing import Any
from .alloc import allocate_cents
from .events import upcast_event
from .fx import FxTable


class LedgerProjector:
	"""Projects v2 billing events into per-tenant balances and invoice ledgers."""

	def __init__(self, target_currency: str = "USD", fx: FxTable | None = None) -> None:
		self.target_currency = target_currency.upper()
		self.fx = fx or FxTable()
		self.invoices: dict[tuple[str, str], dict[str, Any]] = {}
		self.balances: dict[str, int] = {}

	def load_snapshot(self, snap: dict[str, Any]) -> None:
		self.balances = dict(snap.get("balances", {}))
		self.invoices = {
			(k.split("::", 1)[0], k.split("::", 1)[1]): deepcopy(v)
			for k, v in snap.get("invoices", {}).items()
		}

	def export_snapshot(self) -> dict[str, Any]:
		return {
			"balances": dict(self.balances),
			"invoices": {f"{t}::{i}": deepcopy(v) for (t, i), v in self.invoices.items()},
		}

	def apply(self, raw_event: dict[str, Any]) -> None:
		ev = upcast_event(raw_event)
		kind = ev["type"]
		tenant = ev["tenant_id"]
		ccy = ev["currency"]
		at_ms = int(ev.get("ts_ms", 0))
		self.balances.setdefault(tenant, 0)

		if kind == "invoice_created":
			inv_id = ev["invoice_id"]
			lines = ev.get("lines") or []
			if lines:
				total = sum(int(l.get("subtotal_cents", 0)) + int(l.get("tax_cents", 0)) - int(l.get("discount_cents", 0)) for l in lines)
			else:
				total = int(ev.get("amount_cents", 0)) + int(ev.get("tax_cents", 0)) - int(ev.get("discount_cents", 0))
			conv = self.fx.convert(total, ccy, self.target_currency, at_ms)
			self.invoices[(tenant, inv_id)] = {
				"invoice_id": inv_id,
				"tenant_id": tenant,
				"currency": ccy,
				"total_cents": total,
				"total_target_cents": conv,
				"refunded_cents": 0,
				"refunded_target_cents": 0,
				"voided": False,
				"lines": deepcopy(lines),
				"refund_allocations": [],
			}
			self.balances[tenant] += conv

		elif kind == "refund_issued":
			inv_id = ev["invoice_id"]
			inv = self.invoices.get((tenant, inv_id))
			if inv is None:
				raise ValueError(f"unknown invoice {inv_id}")
			amt = int(ev["amount_cents"])
			conv = self.fx.convert(amt, ccy, self.target_currency, at_ms)
			inv["refunded_cents"] += amt
			inv["refunded_target_cents"] += conv
			if inv["lines"]:
				weights = {
					l["line_id"]: int(l.get("subtotal_cents", 0)) + int(l.get("tax_cents", 0)) - int(l.get("discount_cents", 0))
					for l in inv["lines"]
				}
				inv["refund_allocations"].append(allocate_cents(amt, weights))
			self.balances[tenant] -= conv

		elif kind == "invoice_voided":
			inv_id = ev["invoice_id"]
			inv = self.invoices.get((tenant, inv_id))
			if inv is None:
				raise ValueError(f"unknown invoice {inv_id}")
			inv["voided"] = True
			self.balances[tenant] -= inv["total_target_cents"]

	def apply_all(self, events: list[dict[str, Any]]) -> None:
		for ev in events:
			self.apply(ev)

	def summary(self) -> dict[str, dict[str, int]]:
		tenants = sorted(self.balances.keys())
		out: dict[str, dict[str, int]] = {}
		for t in tenants:
			invs = [v for (tid, _), v in self.invoices.items() if tid == t]
			out[t] = {
				"balance_cents": self.balances[t],
				"invoices": len(invs),
				"refunded_cents": sum(v["refunded_target_cents"] for v in invs),
				"voided": sum(1 for v in invs if v["voided"]),
			}
		return out
