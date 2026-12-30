# ADR-004: MVCC Snapshot Isolation Semantics
1. Each transaction starts at `start_ts = store.version` and sees committed versions with `commit_ts <= start_ts`.
2. **Read-Your-Own-Writes:** `tx.get(k)` and `tx.scan(prefix)` MUST reflect uncommitted local `put`, `incr`, and `delete` writes (a locally deleted key MUST return `None` and be absent from `scan`, never falling through to older committed values).
3. **First-Committer-Wins (Write-Write Conflict):** At `tx.commit()`, if ANY key in `tx`'s write-set has a newer committed version (`latest_commit_ts > tx.start_ts`), `commit()` MUST abort and raise `WriteConflictError` without mutating store state.
4. **Snapshot Scan Consistency:** `tx.scan(prefix)` MUST return sorted `(key, value)` pairs visible at `tx.start_ts` merged with `tx`'s own uncommitted writes (immune to concurrent commits after `start_ts`!).
