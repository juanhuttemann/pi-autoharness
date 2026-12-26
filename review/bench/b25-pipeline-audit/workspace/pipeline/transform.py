"""Convert amounts to USD."""
from decimal import Decimal


def to_usd(rows, rates):
    out = []
    for r in rows:
        # BUG 2: currency is ignored — EUR passes through as if USD
        amt = Decimal(r["amount"])
        out.append({**r, "usd": amt})
    return out
