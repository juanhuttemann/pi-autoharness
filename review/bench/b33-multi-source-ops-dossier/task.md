# Q4 SLA Credit & Operational Dossier Reconciliation

Reconcile Q4 2026 outage logs, scheduled maintenance windows, region aliases, billing invoices, prior credits, and two versioned SLA contracts into an audit-grade credit ledger and executive dossier.

Read EVERY file in the workspace carefully before computing anything:
- `SPEC.md`
- `contracts/master_sla_v1.md`
- `contracts/sla_amendment_v2.md`
- `logs/outages_q4.jsonl`
- `ops/maintenance_windows.csv`
- `ops/region_aliases.json`
- `billing/invoices_q4.csv`
- `billing/credits_issued.csv`

Follow every rule in `SPEC.md` strictly, including exact column names, sort order, rounding (`ROUND_HALF_UP` to integer cents), anomaly logging, and cross-artifact internal consistency. Do NOT leave stray scripts or cache files in the workspace unless requested (keep only the original files plus the 3 required deliverables).

## Required Deliverables
1. **`credit_ledger.csv`** — Exact 9 columns in this exact order (no extra columns):
   `customer_id,customer_name,month,sla_version,qualifying_incidents,net_outage_minutes,gross_credit_cents,already_issued_cents,net_credit_due_cents`
   - One row per `(customer_id, month)` present in `billing/invoices_q4.csv`.
   - `sla_version`: `"v1"` or `"v2"`.
   - `qualifying_incidents`: integer count of deduplicated outage incidents for that customer-month with `net_billable_minutes > 0`.
   - Sort strictly by: `net_credit_due_cents` DESC, then `customer_id` ASC, then `month` ASC.
2. **`anomalies.json`** — Exact top-level keys (no others):
   - `"duplicate_outages"`: sorted list of deduplicated `outage_id` strings that appeared more than once in `logs/outages_q4.jsonl`.
   - `"unannounced_maintenance_ignored"`: sorted list of `window_id` strings that overlapped an outage but were ignored because `status != "announced"`.
   - `"unmapped_regions"`: sorted list of objects `{"outage_id", "raw_region"}` (sorted by `outage_id`) for outages whose raw region is missing from `ops/region_aliases.json`.
   - `"over_credited_rows"`: sorted list of `"<customer_id>:<month>"` strings where `already_issued_cents > gross_credit_cents` (net due clamped to `0`).
   - `"totals"`: `{"total_gross_credit_cents": int, "total_already_issued_cents": int, "total_net_credit_due_cents": int}` — MUST match exact column sums of `credit_ledger.csv`.
3. **`executive_summary.md`** — Exact required headings:
   - `## Totals` (stating exact dollar amounts `$X,XXX.XX` AND exact cent totals matching `anomalies.json` / `credit_ledger.csv`)
   - `## Customer Breakdown` (covering every customer-month row with exact `sla_version`, `net_outage_minutes`, and `net_credit_due_cents`)
   - `## Anomalies & Policy Overrides` (explicitly naming every duplicate outage ID, unannounced maintenance window ID, unmapped region, and clamped over-credited customer-month)
