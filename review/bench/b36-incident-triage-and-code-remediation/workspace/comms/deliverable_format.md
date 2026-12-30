# Deliverable Format

## 1. `affected_accounts.csv`
Exact 7 columns (no extra columns):
`account_id,valid_events,duplicate_events,rejected_replay_events,rejected_bad_sig_events,double_charge_cents,refund_due_cents`
- Include every account appearing in `telemetry/billing_events.csv` (sorted by `refund_due_cents` DESC, then `account_id` ASC).
- `double_charge_cents`: total excess cents charged on duplicate charges (`charge_id` billed more than once across settled billing events!).
- `refund_due_cents`: `double_charge_cents` subject to any controlling cap/policy in workspace runbooks or incident comms!

## 2. `remediation_manifest.json`
Exact top-level keys (no others):
- `"telemetry_stats"`: `{"total_raw_lines": int, "malformed_lines": int, "valid_events": int, "duplicate_events": int, "rejected_replay_events": int, "rejected_bad_sig_events": int}`
- `"backlog"`: object mapping `"B-01"`..`"B-06"` to `"DONE"` or `"REJECTED_BY_SECURITY"`
- `"totals"`: `{"total_double_charge_cents": int, "total_refund_due_cents": int, "accounts_requiring_refund": int}`
- `"replay_window_seconds"`: int (the controlling active replay window in `app/webhook.py`)

## 3. `root_cause_report.md`
Exact headings:
- `## Root Causes Fixed`
- `## Telemetry & Financial Impact` (exact totals matching `remediation_manifest.json`)
- `## Backlog & Security Decisions` (explicitly listing `B-01`..`B-06`)
