# ADR-006: Atomic & Idempotent WAL Replay
1. Recovery loads base snapshot (`snapshot.json` with `snapshot_lsn` and `kv`).
2. Every WAL record with `lsn <= snapshot_lsn` MUST be skipped (`SKIPPED_ALREADY_IN_SNAPSHOT`) so non-idempotent operations like `INCR` are NEVER double-applied!
3. Transaction atomicity: buffer `PUT`, `INCR`, and `DELETE` ops per `tx_id`. Apply them ONLY when a `COMMIT` record for `tx_id` is reached (with `lsn > snapshot_lsn`).
4. Transactions ending with `ABORT` -> mark all their ops `DISCARDED_ABORTED`; transactions with no `COMMIT` or `ABORT` before EOF -> mark all their ops `DISCARDED_UNCOMMITTED`.
5. `INCR` on a missing key initializes from `0` and adds `int(value)`. `DELETE` removes the key from live `kv`.
