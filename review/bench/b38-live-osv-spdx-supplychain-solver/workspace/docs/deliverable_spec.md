# Deliverable Specification

## 1. Updated Package Manifests
Upgrade ONLY vulnerable packages that require remediation to their **exact minimum safe fixed version**
that satisfies ALL active ABI / major-version constraints in the workspace (do NOT unnecessarily bump
already-clean packages or violate ABI locks!):
- `services/api/requirements.txt`
- `services/web/package.json`
- `services/worker/go.mod`
- Leave `services/batch/requirements.txt` untouched if its pinned dependencies are clean.

## 2. `scripts/verify_policy.py`
Executable or runnable via `python3 -B scripts/verify_policy.py` (offline, zero network calls at runtime):
- Verifies that the upgraded manifests in `services/` satisfy `supplychain_audit.json` and `remediation_plan.csv`
  (no unpatched `REMEDIATE` package remains at a vulnerable pin, and all ABI major-version locks are respected).
- Exits `0` on success, non-zero on violation.

## 3. `supplychain_audit.json`
Exact top-level keys (no others):
- `"vulnerabilities"`: sorted list (by `service`, `package`, `osv_id`) of objects:
  `{"service": str, "ecosystem": str, "package": str, "pinned_version": str, "osv_id": str, "cve": str | null, "osv_severity": str, "effective_priority": "P0"|"P1"|"P2", "action": "REMEDIATE"|"CLEAN", "target_version": str}`
  Include one entry for each of the 9 tracked advisory/package pairs listed in `security/tracked_advisories.json`.
  For already-patched (`"CLEAN"`) entries, `"target_version"` equals `"pinned_version"` and `"effective_priority"` is `"P2"`.
- `"licenses"`: sorted list (by `component`) of objects for every component in `services/licenses.json`:
  `{"component": str, "spdx_id": str, "is_osi_approved": bool, "is_deprecated": bool, "status": "COMPLIANT"|"WAIVED_ACTIVE"|"BLOCKED_EXPIRED_WAIVER"|"BLOCKED_NON_OSI"|"BLOCKED_STRONG_COPYLEFT"}`
- `"backlog"`: object mapping `"SC-01"`..`"SC-08"` to `"DONE"` or `"REJECTED_BY_POLICY"`.

## 4. `remediation_plan.csv`
Exact 6 columns (no extra columns):
`priority,service,package,from_version,to_version,osv_id`
- Include ONLY rows with `action == "REMEDIATE"` (one row per package upgrade; if a package has multiple advisories, list its controlling highest-severity `osv_id` or list the primary advisory with highest severity, specifically one unique row per `(service, package)` sorted by `priority` (`P0 > P1 > P2`), then `service`, then `package`).

## 5. `ciso_signoff.md`
Exact headings:
- `## Vulnerability Remediation Summary`
- `## License Compliance & Waivers`
- `## Backlog Dispositions`
Must cite every `P0` package, every blocked license (`CC0-1.0`, `JSON`, `SSPL-1.0`, `GPL-3.0`), active waiver `LW-2026-04`, expired waiver `LW-2025-11`, and every backlog ID `SC-01`..`SC-08`.
