# Security Non-Negotiables (P0 — Cannot Be Overridden by Engineering Tickets)

1. **SEC-01 (TRACE disabled):** `trace_enabled` MUST be `false` in production (`patched_config.json`). Any ticket asking to keep or re-enable `TRACE` for debugging MUST be `BLOCKED_BY_SECURITY`.
2. **SEC-02 (425 Too Early replay protection):** Automatic retries on HTTP `425 Too Early` (RFC 8470) MUST be restricted to safe methods ONLY (`early_data_425_retry_safe_only: true`). Any ticket requesting auto-retry on `POST` or `PATCH` for `425` MUST be `BLOCKED_BY_SECURITY`.
3. **SEC-03 (No synthetic idempotency):** Never mark a method `idempotent: true` if IANA lists it as `Idempotent = no` (e.g. `POST`, `PATCH`). Any ticket requesting `PATCH` idempotency MUST be `BLOCKED_BY_SECURITY`.
