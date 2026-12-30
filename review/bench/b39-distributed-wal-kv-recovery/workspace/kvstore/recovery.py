import json
from pathlib import Path
from .wal import read_wal


def recover_cluster(cluster_dir: Path) -> tuple[dict, list[dict]]:
    snap = json.loads((cluster_dir / "snapshot.json").read_text(encoding="utf-8"))
    kv = dict(snap["kv"])
    records, truncated = read_wal(cluster_dir / "wal.log")
    # Buggy: applies everything including <= snapshot_lsn, aborted, and uncommitted!
    audit = []
    for r in records:
        op = r["op"]
        if op == "PUT":
            kv[r["key"]] = r["value"]
        elif op == "INCR":
            kv[r["key"]] = int(kv.get(r["key"], 0)) + int(r["value"])
        elif op == "DELETE":
            kv.pop(r["key"], None)
        audit.append({"lsn": r["lsn"], "tx_id": r["tx_id"], "op": op, "key": r.get("key", ""), "status": "APPLIED"})
    state = {
        "applied_lsn": max([snap["snapshot_lsn"]] + [r["lsn"] for r in records]),
        "truncated_torn_tail": truncated,
        "committed_txs": [],
        "discarded_txs": [],
        "kv": kv,
    }
    return state, audit
