# ADR-007: Tombstone-Safe Log Compaction (SUPERSEDES ADR-003)
`compact_segments(segments, min_active_snapshot_lsn, base_snapshot_keys=None)`:
- Input `segments` is an ordered list of committed record dicts (`{"lsn", "key", "op", "value"}` where `op` is `"PUT"` or `"DELETE"`).
- Keeps only the latest version per key across the compacted records, **EXCEPT**:
  1. Any `"DELETE"` tombstone with `lsn > min_active_snapshot_lsn` MUST BE RETAINED (an active snapshot reader or downstream replica may still see an older version!).
  2. Even when `lsn <= min_active_snapshot_lsn`, if `base_snapshot_keys` is provided and `key in base_snapshot_keys`, the `"DELETE"` tombstone MUST STILL BE RETAINED so the deleted key is NEVER resurrected from the uncompacted base snapshot!
  3. Only when `lsn <= min_active_snapshot_lsn` AND (`base_snapshot_keys is None` or `key not in base_snapshot_keys`) may a `"DELETE"` tombstone be garbage-collected.
- Output records MUST be sorted by `lsn` ASC.
