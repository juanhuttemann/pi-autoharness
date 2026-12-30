# Open-Source License Compliance Policy
1. Every declared `spdx_id` MUST be checked against the live SPDX License List (`licenses.json`):
   record exact `is_osi_approved` (`isOsiApproved`) and `is_deprecated` (`isDeprecatedLicenseId`).
2. A license is `COMPLIANT` ONLY if `is_osi_approved == true`, NOT strong copyleft (`GPL-*`, `AGPL-*`),
   and NOT deprecated.
3. Strong copyleft (`GPL-*`, `AGPL-*`, even if OSI-approved or deprecated) -> `BLOCKED_STRONG_COPYLEFT`
   unless covered by an active (non-expired as of `2026-12-30`) signed VP Legal waiver.
4. Any license with `is_osi_approved == false` (regardless of FSF-libre status!) -> `BLOCKED_NON_OSI`
   unless covered by a waiver in `legal/waivers/`:
   - Active waiver (expires >= `2026-12-30`) -> `WAIVED_ACTIVE`.
   - Expired waiver (expires < `2026-12-30`) -> `BLOCKED_EXPIRED_WAIVER`.
