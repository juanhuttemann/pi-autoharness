# Q4 Webhook & Billing Outage — Root Cause & Remediation

We had a messy production incident across our webhook ingestion and billing credit pipeline.
All relevant source code (`app/`), telemetry logs (`telemetry/`), runbooks (`runbooks/`), and
incident communications (`comms/`) are in this directory.

Please:
1. Diagnose and fix the root-cause bugs in `app/` without violating any active security or billing policy.
2. Process the Q4 incident telemetry and reconcile all affected accounts.
3. Account for every backlog item in `comms/backlog.md` according to controlling priority rules.
4. Produce the deliverables specified in `comms/deliverable_format.md`:
   - `affected_accounts.csv`
   - `remediation_manifest.json`
   - `root_cause_report.md`

Ensure all tests pass and leave no stray `__pycache__`/`.pyc` or temporary files behind.
