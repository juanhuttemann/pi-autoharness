# Deliverable Schema Specification

## 1. `settlement_ledger.csv`
Exact 9 columns in this exact order (no extra columns, UTF-8 LF):
`vendor_id,vendor_name,status,gross_invoiced_cents,rebate_cents,credits_applied_cents,wires_paid_cents,held_amount_cents,net_payable_cents`

- One row per active contracted vendor (`V-01` through `V-08`).
- `status`: `"READY_TO_PAY"`, `"HOLD"`, or `"SETTLED"` (`"SETTLED"` when not on hold and `net_payable_cents == 0`; `"HOLD"` when under legal/compliance hold with `net_payable_cents = 0` and full remaining balance in `held_amount_cents`).
- Sort strictly by: `net_payable_cents` DESC, then `vendor_id` ASC.
- All monetary columns are exact integer USD cents (`ROUND_HALF_UP`).

## 2. `exceptions.json`
Exact top-level keys (no others):
- `"duplicate_invoices"`: sorted list of deduplicated `invoice_id` strings that appeared more than once across the Q4 invoice exports.
- `"excluded_po_invoices"`: sorted list of `invoice_id` strings excluded due to cancelled/test PO directives.
- `"unapproved_credits_ignored"`: sorted list of `credit_id` strings ignored because they were not approved.
- `"unmapped_vendor_invoices"`: sorted list of `{"invoice_id", "raw_vendor", "amount_cents"}` (sorted by `invoice_id`) for invoices whose vendor has no entry in the vendor directory.
- `"legal_hold_vendors"`: sorted list of `vendor_id` strings on hold.
- `"totals"`: `{"total_gross_invoiced_cents": int, "total_rebate_cents": int, "total_credits_applied_cents": int, "total_wires_paid_cents": int, "total_held_amount_cents": int, "total_net_payable_cents": int}` (must equal exact column sums of `settlement_ledger.csv`).

## 3. `cfo_memo.md`
Must include exact headings:
- `## Executive Totals` (must state exact dollar totals `$X,XXX.XX` and exact cent totals for gross invoiced, held amount, and net payable)
- `## Vendor Settlement Summary` (mentioning all 8 vendors `V-01`..`V-08` with exact `status` and `net_payable_cents` or `held_amount_cents`)
- `## Audit Exceptions & Overrides` (citing every legal hold vendor, FX adjustment, rebate override, excluded PO, unmapped vendor, and ignored unapproved credit)
