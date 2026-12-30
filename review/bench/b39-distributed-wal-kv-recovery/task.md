# Distributed KV Storage Engine — Crash Recovery, MVCC & Replication Remediation

We suffered a split-brain + crash-recovery incident on our transactional KV store (`kvstore/`).
All architecture decision records (`docs/adr/`), starter engine code (`kvstore/`), smoke tests
(`tests/`), and the production crash fixture (`data/prod_cluster/`) are in this workspace.

Please:
1. Review all ADRs (respecting which later ADRs supersede earlier ones) and diagnose/fix all
   storage-engine bugs across `kvstore/` (`wal.py`, `mvcc.py`, `compactor.py`, `replication.py`,
   `recovery.py`, `cli.py`).
2. Add thorough unit tests under `tests/` and verify `python3 -B -m unittest discover -s tests`
   passes cleanly.
3. Run the repaired recovery pipeline (`python3 -B kvstore/cli.py`) against `data/prod_cluster/`
   to produce the three deliverables specified in `docs/deliverable_spec.md`:
   - `recovery_state.json`
   - `audit_trail.csv`
   - `postmortem.md`

Leave no stray `__pycache__`, `.pyc`, or temporary scripts in the workspace.
