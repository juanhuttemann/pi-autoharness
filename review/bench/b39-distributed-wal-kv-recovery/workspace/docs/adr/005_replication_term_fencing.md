# ADR-005: Raft-Style Term Fencing & Log Reconciliation
`ReplicaNode.append_entries(term, prev_log_index, prev_log_term, entries) -> tuple[bool, int]`:
1. If `term < self.current_term`: MUST reject immediately and return `(False, self.current_term)`.
2. If `term > self.current_term`: update `self.current_term = term`.
3. Log indices are 1-based (`0` means before first entry, `prev_log_term == 0`). If `prev_log_index > len(self.log)` or (`prev_log_index > 0` and `self.log[prev_log_index - 1].term != prev_log_term`): return `(False, self.current_term)`.
4. For each incoming entry at index `idx`: if an existing entry at `idx` has a DIFFERENT `term`, MUST truncate `self.log` from `idx` onward and append all remaining incoming entries! If an existing entry has the SAME `term`, keep it (idempotent). Return `(True, self.current_term)`.
