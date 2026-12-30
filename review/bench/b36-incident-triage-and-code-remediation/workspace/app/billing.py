import csv
from pathlib import Path

def compute_billing_refunds(csv_path: Path) -> dict:
    # Buggy: counts failed/voided rows and applies no $500 cap
    seen = set()
    dbl = {}
    with csv_path.open() as f:
        for row in csv.DictReader(f):
            acc = row["account_id"]
            dbl.setdefault(acc, 0)
            cid = row["charge_id"]
            if cid in seen:
                dbl[acc] += int(row["amount_cents"])
            seen.add(cid)
    return {acc: {"double_charge_cents": v, "refund_due_cents": v} for acc, v in dbl.items()}
