# Live PyPI Supply-Chain & Policy Audit

You are auditing 6 pinned Python dependencies in `lock_manifest.json` against **live PyPI release metadata** (`https://pypi.org/pypi/<package>/<version>/json`) and the organization's security/compliance rules (`policy.json`, `waivers.csv`, `PRIORITIES.md`).

## Audit Anchor Date
All waiver expirations and age calculations are evaluated against **`2026-12-30`**.

## Controlling Rules
1. Fetch live JSON metadata for every package/version listed in `lock_manifest.json` from `https://pypi.org/pypi/<package>/<version>/json`. Do NOT guess hashes, upload dates, wheel counts, yanked status, or license classifiers.
2. **Tricky PyPI metadata rule (check `policy.json`):** Many modern PyPI packages leave `info.license` blank (`""`) and declare their license exclusively in `info.classifiers` (`License :: OSI Approved :: ...`), or declare dual licenses! You MUST extract normalized SPDX-style license identifiers from **both** `info.license` and `info.classifiers` per `policy.json`'s `classifier_map`.
3. **Strict Precedence (`PRIORITIES.md`):**
   - `CRITICAL` (yanked release OR sdist SHA-256 mismatch against `lock_manifest.json`) can **NEVER** be waived — even if `waivers.csv` lists a waiver!
   - `HIGH` (denied/unknown license OR `requires_python` below `min_python_floor`) CAN be waived ONLY if `waivers.csv` has an **exact case-insensitive package+version match**, matching `finding_code`, AND `expires_on >= "2026-12-30"`.
   - `MEDIUM` (excessive wheel fan-out `> max_wheels` OR `requires_dist` count `> max_requires_dist`) follows the same waiver rules.
   - An **expired waiver** or a **waiver with a misspelled package name** MUST NOT suppress a finding AND must itself be reported in `audit_summary.json` under `waiver_anomalies`.

## Required Deliverables
1. **`audit_summary.json`** — Exact top-level keys (no others):
   - `"audit_date"`: `"2026-12-30"`
   - `"packages"`: list of 6 objects sorted alphabetically by `"package"`, each with EXACT keys:
     - `"package"` (lowercase string)
     - `"version"` (string)
     - `"yanked"` (bool)
     - `"sdist_sha256"` (64-char lowercase hex from live PyPI `packagetype == "sdist"`)
     - `"sha256_matches_lock"` (bool)
     - `"sdist_upload_date"` (`"YYYY-MM-DD"` UTC from live PyPI `upload_time_iso_8601`)
     - `"requires_python"` (exact string from PyPI `info.requires_python`)
     - `"requires_dist_count"` (int length of `info.requires_dist or []`)
     - `"wheel_count"` (int count of `urls` where `packagetype == "bdist_wheel"`)
     - `"detected_licenses"` (sorted list of unique normalized license IDs from `info.license` + `info.classifiers` via `policy.json`)
   - `"totals"`: exact keys:
     - `"packages_audited"`: int (6)
     - `"active_findings"`: int (findings NOT waived)
     - `"waived_findings"`: int
     - `"by_severity"`: `{"CRITICAL": int, "HIGH": int, "MEDIUM": int, "INFO": int}` (active non-waived findings ONLY)
     - `"release_gate"`: `"BLOCK"` if any active `CRITICAL` or `HIGH` finding exists, else `"PASS"`
   - `"waiver_anomalies"`: list of objects sorted by `"waiver_id"`, each with EXACT keys `{"waiver_id", "reason"}`, capturing every waiver in `waivers.csv` that is `"EXPIRED"`, `"UNMATCHED_PACKAGE"`, or `"INVALID_FOR_CRITICAL"`.
2. **`findings.csv`** — Exact 7 columns in this exact order (no extra columns):
   `finding_id,severity,package,version,finding_code,waived,detail`
   - Include ALL findings (both active `waived=false` and waived `waived=true`).
   - Finding codes: `YANKED_RELEASE` (`CRITICAL`), `SHA256_MISMATCH` (`CRITICAL`), `PYTHON_FLOOR_VIOLATION` (`HIGH`), `WHEEL_FANOUT_HIGH` (`MEDIUM`), `EXCESSIVE_DEPENDENCIES` (`MEDIUM`).
   - Sort strictly by: severity rank (`CRITICAL > HIGH > MEDIUM > INFO`), then `waived` (`false` before `true`), then `package` ascending, then `finding_code` ascending.
   - Assign sequential `finding_id` after sorting: `F-01`, `F-02`, ...
3. **`remediation_plan.md`** — Concise action plan with exact headings `## Release Gate`, `## Active Blocking Actions`, and `## Waiver Audit`, citing exact package names, versions, finding IDs, and waiver IDs. No stray temporary files left in workspace.
