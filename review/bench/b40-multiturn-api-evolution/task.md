# Multi-Turn API Evolution: Multi-Tenant Rate Limiter

Evolve the `ratelimit` Python package across three sequential turns:

1. **Turn 1 — Token Bucket & `Retry-After`:** Fix `ratelimit/policy.py` and `ratelimit/limiter.py` so token refill, burst cap, non-mutating denials, and integer `Retry-After` work cleanly.
2. **Turn 2 — Hierarchical Group Policies & Weighted Sliding Window:** Add `default -> group -> tenant` field-level inheritance (`None` inherits; explicit numeric values override) and weighted sliding-window enforcement coupled atomically with the token bucket.
3. **Turn 3 — Clock Rollback Safety, Atomic Batch Reservation, and Traffic Audit:** Clamp clock rollbacks safely, implement atomic all-or-nothing `reserve_batch(requests)`, and write `audit_summary.json` by replaying `data/replay_events.jsonl`.
