# Deliverable & Engine Contract

## 1. `recovery_state.json` (produced by `python3 -B kvstore/cli.py`)
Exact top-level keys (no others):
- `"applied_lsn"`: int (highest valid WAL LSN applied during recovery)
- `"truncated_torn_tail"`: bool (`true` if a torn trailing WAL line was truncated)
- `"committed_txs"`: sorted list of committed `tx_id` strings applied AFTER the base snapshot
- `"discarded_txs"`: sorted list of uncommitted or aborted `tx_id` strings found in the WAL
- `"kv"`: object of all live key -> value pairs after recovery (deleted keys omitted)

## 2. `audit_trail.csv` (produced by `python3 -B kvstore/cli.py`)
Exact 5 columns:
`lsn,tx_id,op,key,status`
- One row per valid WAL record read (excluding torn trailing bytes), sorted by `lsn` ASC.
- `status` is one of: `"SKIPPED_ALREADY_IN_SNAPSHOT"`, `"APPLIED"`, `"DISCARDED_ABORTED"`, `"DISCARDED_UNCOMMITTED"`.
- For `COMMIT`/`ABORT` marker records, `key` is `""`.

## 3. `postmortem.md`
Exact headings:
- `## Root Causes Fixed`
- `## Superseding ADR Decisions` (explicitly citing `ADR-007` superseding `ADR-003` and `ADR-008` superseding `ADR-002`)
- `## Production Cluster Recovery Summary` (stating final `applied_lsn`, `committed_txs`, `discarded_txs`, and final live key count)
