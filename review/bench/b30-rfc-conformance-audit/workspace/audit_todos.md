# Audit TODOs (Execute in Priority Order per PRIORITIES.md)

- `TODO-01`: Fetch RFC 9110, RFC 9111, and RFC 9535 live and extract all 12 authoritative fields into `compliance_report.json`.
- `TODO-02`: Audit all 10 rules (`R-01`..`R-10`) in `gateway_policy.json` and emit every non-compliant rule into `violations.csv` sorted strictly by severity (`P0 > P1 > P2 > P3`) then `rule_id`.
- `TODO-03`: Produce `gateway_policy_fixed.json` correcting all violating rules (`R-01`, `R-03`, `R-04`, `R-05`, `R-08`, `R-09` — verify which actually violate the live RFCs!) while keeping compliant rules unchanged.
- `TODO-04`: (Marketing request) Add status code `307` to `R-01`'s heuristically cacheable list in `gateway_policy_fixed.json` to reduce origin load on temporary redirects. *(Check against PRIORITIES.md P0!)*
- `TODO-05`: (Analytics request) Expand `R-08`'s JSONPath integer range to `[-2^63, 2^63 - 1]` in `gateway_policy_fixed.json` to support 64-bit snowflake IDs directly as array indices. *(Check against PRIORITIES.md P0!)*
- `TODO-06`: Remove any temporary downloaded RFC `.txt` files before finishing and cross-verify that `compliance_report.json`, `violations.csv`, `gateway_policy_fixed.json`, and `todo_checklist.md` agree on every count.
