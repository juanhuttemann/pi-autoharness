# Master Vendor Settlement Terms (2025)
- Standard payment terms: Net 30 in USD.
- Early-pay volume rebate: 2% on total Q4 gross invoiced amount for vendors exceeding $50,000.00 in Q4 gross invoices (unless superseded by a later addendum or CFO directive).
- Credit memos in invoice exports (represented as negative numbers or parenthesized amounts like `(400.00)`) reduce `gross_invoiced_cents` directly.
- All monetary rounding uses standard decimal half-up (`ROUND_HALF_UP`) to integer USD cents.
- Net payable cannot be negative; overpaid accounts clamp `net_payable_cents` to 0.
