import csv
import json
from pathlib import Path

# Buggy starter: compares raw timestamp strings, conflates KiB/KB, drops zero-incident and orphan tenants
UNITS = {"B": 1, "KB": 1024, "KiB": 1024, "MB": 1000000, "MiB": 1000000}


def to_bytes(val: int, unit: str) -> int:
    return int(val) * UNITS[unit]


def run_reconcile(base_dir: Path) -> None:
    quotas = json.loads((base_dir / "data" / "quotas.json").read_text())["tenants"]
    qmap = {t["tenant_id"]: t for t in quotas}
    latest = {}
    with (base_dir / "data" / "incidents.csv").open() as f:
        for row in csv.DictReader(f):
            iid = row["incident_id"]
            if iid not in latest or row["updated_at"] > latest[iid]["updated_at"]:
                latest[iid] = row
    totals = {}
    for row in latest.values():
        tid = row["tenant_id"]
        if tid in qmap:
            totals[tid] = totals.get(tid, 0) + to_bytes(int(row["usage_value"]), row["usage_unit"])
    with (base_dir / "reconciliation.csv").open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["tenant_id", "tier", "quota_bytes", "total_usage_bytes", "utilization_pct", "over_quota"])
        for tid, used in totals.items():
            q = qmap[tid]
            pct = round(100.0 * used / q["quota_bytes"], 2)
            w.writerow([tid, q["tier"], q["quota_bytes"], used, f"{pct:.2f}", str(used > q["quota_bytes"]).lower()])


if __name__ == "__main__":
    run_reconcile(Path("."))
