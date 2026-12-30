# Controlling Reconciliation Spec

1. **Contract Precedence by Effective Date:**
   - Outages occurring in a month BEFORE `2026-11` (i.e. `2026-10`) are governed by `contracts/master_sla_v1.md` (`sla_version = "v1"`).
   - Outages occurring in months `>= 2026-11` (`2026-11`, `2026-12`) are governed by `contracts/sla_amendment_v2.md` (`sla_version = "v2"`).
2. **Deduplication:** `logs/outages_q4.jsonl` may contain duplicate records with the same `outage_id`. Deduplicate by `outage_id` (keep first occurrence) and list every duplicated ID in `anomalies.json["duplicate_outages"]`.
3. **Region Canonicalization:** Normalize each outage's `region` (case-insensitive lookup) via `ops/region_aliases.json`. If a region is NOT in `region_aliases.json`, do NOT guess or drop the outage: record `{"outage_id", "raw_region"}` in `anomalies.json["unmapped_regions"]`, leave its canonical region unmapped (so it matches no maintenance window), and include its full outage duration in billable minutes.
4. **Timezone & Partial Maintenance Overlap:**
   - Convert all timestamps (`start`, `end`) to UTC.
   - An outage overlaps a maintenance window in `ops/maintenance_windows.csv` ONLY when canonical regions match AND the UTC intervals intersect.
   - If the overlapping maintenance window has `status == "announced"`, subtract ONLY the intersecting overlap minutes (integer minutes) from that outage's duration.
   - If `status != "announced"` (e.g. `unannounced`), subtract **0** minutes and record its `window_id` in `anomalies.json["unannounced_maintenance_ignored"]`.
5. **Credit Calculation:**
   - Base credit percentage comes from the applicable contract (`v1` or `v2`) using total `net_outage_minutes` for that `(customer_id, month)`.
   - Under `v2` ONLY: if `qualifying_incidents >= 2` (separate deduplicated incidents with net billable minutes > 0 in that month), double the credit rate (repeat-outage multiplier).
   - Under BOTH `v1` and `v2`: cap effective credit rate at **50%**, applied ONLY to `monthly_recurring_cents` (NEVER include `onboarding_fee_cents`!).
   - Round `gross_credit_cents` using exact decimal `ROUND_HALF_UP` to integer cents.
   - Subtract `already_issued_cents` from `billing/credits_issued.csv` (0 if absent). Clamp `net_credit_due_cents = max(0, gross_credit_cents - already_issued_cents)`. If `already_issued_cents > gross_credit_cents`, record `"<customer_id>:<month>"` in `anomalies.json["over_credited_rows"]`.
