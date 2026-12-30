# Supply-Chain Audit Priority & Waiver Precedence

1. **CRITICAL findings (`YANKED_RELEASE`, `SHA256_MISMATCH`)** ALWAYS block release and can NEVER be waived. If `waivers.csv` attempts to waive a `CRITICAL` finding, record it in `waiver_anomalies` with reason `"INVALID_FOR_CRITICAL"` and keep `waived=false`.
2. **HIGH findings (`PYTHON_FLOOR_VIOLATION`, `UNAPPROVED_LICENSE`)** block release unless covered by a valid, non-expired (`expires_on >= 2026-12-30`), exact-match waiver in `waivers.csv`.
3. **MEDIUM findings (`WHEEL_FANOUT_HIGH`, `EXCESSIVE_DEPENDENCIES`)** do not block release on their own, and may be waived by a valid waiver.
4. **Waiver hygiene:** Any waiver with `expires_on < 2026-12-30` is rejected (`"EXPIRED"`). Any waiver whose `package`+`version` does not appear in `lock_manifest.json` is rejected (`"UNMATCHED_PACKAGE"`).
