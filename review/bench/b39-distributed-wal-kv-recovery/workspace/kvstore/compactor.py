def compact_segments(
    records: list[dict],
    min_active_snapshot_lsn: int,
    base_snapshot_keys: set[str] | None = None,
) -> list[dict]:
    # Buggy: drops ALL tombstones (old ADR-003 behavior, violates ADR-007!)
    latest: dict[str, dict] = {}
    for r in sorted(records, key=lambda x: x["lsn"]):
        latest[r["key"]] = r
    out = [r for r in latest.values() if r["op"] != "DELETE"]
    out.sort(key=lambda x: x["lsn"])
    return out
