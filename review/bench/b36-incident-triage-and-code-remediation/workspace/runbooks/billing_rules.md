# Billing Refund Rules
- Duplicate charges occur when the same `charge_id` has status `"settled"` more than once in `telemetry/billing_events.csv` (rows with status `"failed"` or `"voided"` are never billable charges!).
- Excess cents = sum of duplicate settled occurrences beyond the first settled charge for each `charge_id`.
- Standard refund is 100% of `double_charge_cents` unless capped or modified by an active finance/incident directive.
