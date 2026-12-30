# #inc-2026-q4-billing (Slack Export)
- **[10:12] @sre-lead:** `telemetry/webhooks_dec.jsonl` has a corrupted truncated line in the middle — parser crashed on it.
- **[10:25] @finance-vp:** For automated incident refunds in `affected_accounts.csv`, cap **automated `refund_due_cents` at `$500.00` (50,000 cents) per account** — anything above $500 requires manual treasury wire approval (still report full `double_charge_cents`!).
- **[10:40] @eng-mgr:** Don't forget `app/billing.py` also had a bug counting `"failed"` rows as double charges.
