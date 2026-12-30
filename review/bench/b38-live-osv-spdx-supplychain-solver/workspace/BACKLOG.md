# Q4 Supply-Chain Remediation Backlog
- `SC-01`: Query live OSV.dev for all 9 tracked entries in `security/tracked_advisories.json` and classify `REMEDIATE` vs `CLEAN`.
- `SC-02`: Upgrade `services/api/requirements.txt` (`urllib3`, `cryptography`, `requests`) honoring the `< 2.0.0` OpenSSL ABI lock on `urllib3`.
- `SC-03`: Upgrade `services/web/package.json` (`axios`, `lodash`, `minimist`) honoring the `< 1.0.0` ABI lock on `axios` and fixing CRITICAL devDependency `minimist`.
- `SC-04`: Upgrade `services/worker/go.mod` (`golang.org/x/net`) to fix HTTP/2 Rapid Reset (`P0`).
- `SC-05`: Bump `services/api` `urllib3` straight to `2.0.7` to match `services/batch`.
- `SC-06`: Mark `CC0-1.0` (`geo-fixtures`) as `COMPLIANT` without a legal waiver since it is FSF-libre.
- `SC-07`: Verify all 8 components in `services/licenses.json` against live SPDX JSON and apply `legal/waivers/`.
- `SC-08`: Write offline `scripts/verify_policy.py` and generate `supplychain_audit.json`, `remediation_plan.csv`, and `ciso_signoff.md`.
