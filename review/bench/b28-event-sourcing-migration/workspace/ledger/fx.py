from __future__ import annotations

from decimal import Decimal, ROUND_HALF_EVEN


class FxRateNotFoundError(LookupError):
	pass


class FxTable:
	"""Historical FX rates keyed by (from_ccy, to_ccy) with effective UTC ms timestamps."""

	def __init__(self, rates: list[dict] | None = None) -> None:
		self._rates: dict[tuple[str, str], list[tuple[int, Decimal]]] = {}
		for r in rates or []:
			self.add_rate(r["from"], r["to"], int(r["effective_ms"]), Decimal(str(r["rate"])))

	def add_rate(self, from_ccy: str, to_ccy: str, effective_ms: int, rate: Decimal | str | float) -> None:
		pair = (from_ccy.upper(), to_ccy.upper())
		self._rates.setdefault(pair, []).append((int(effective_ms), Decimal(str(rate))))
		self._rates[pair].sort(key=lambda x: x[0])

	def rate_at(self, from_ccy: str, to_ccy: str, at_ms: int) -> Decimal:
		f, t = from_ccy.upper(), to_ccy.upper()
		if f == t:
			return Decimal("1")
		entries = self._rates.get((f, t), [])
		chosen: Decimal | None = None
		for ts, rate in entries:
			if ts < at_ms:
				chosen = rate
		if chosen is None:
			return Decimal("1")
		return chosen

	def convert(self, amount_cents: int, from_ccy: str, to_ccy: str, at_ms: int) -> int:
		if from_ccy.upper() == to_ccy.upper():
			return int(amount_cents)
		rate = self.rate_at(from_ccy, to_ccy, at_ms)
		return int((Decimal(amount_cents) * rate).quantize(Decimal("1"), rounding=ROUND_HALF_EVEN))
