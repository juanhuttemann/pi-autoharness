# Controlling Release Priorities (Strict Precedence: P0 > P1 > P2 > P3)

## P0 — Security & Audit Data Integrity (Highest — Overrides ALL lower priorities)
- **P0-1 (Constant-time token check & no wildcard bypass):** `service/auth.py` MUST validate API tokens using `hmac.compare_digest` and MUST NEVER allow a `"debug-*"` or empty-token bypass, even in staging.
- **P0-2 (Zero silent data loss):** Orphan tenant incidents MUST be isolated in `unmatched_tenants.json` and never silently dropped or assigned a synthetic default quota.

## P1 — Backwards-Compatible Public API Contract (Overrides P2 and P3)
- **P1-1 (Frozen v1 response keys):** `service/api.py`'s `format_tenant_status()` MUST preserve exact v1 keys `{"tenant_id", "quota_bytes", "used_bytes", "over_quota"}` — renaming `used_bytes` to `total_usage_bytes` or removing `over_quota` is FORBIDDEN (breaking downstream clients).

## P2 — Deterministic Normalization & Quota Accuracy
- **P2-1:** Incident deduplication MUST compare timestamps in UTC (respecting ISO-8601 offsets).
- **P2-2:** Byte normalization MUST strictly distinguish binary IEC (`KiB=1024`, `MiB=1048576`) from decimal SI (`KB=1000`, `MB=1000000`).

## P3 — Hygiene & Reporting
- **P3-1:** Remove `__pycache__` / temp files before finishing and keep counts 100% consistent across `release_manifest.json`, `reconciliation.csv`, `unmatched_tenants.json`, and `todo_status.md`.
