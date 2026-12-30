# RFC Conformance & Gateway Policy Audit

You are auditing an edge gateway's protocol rules in this workspace against **three authoritative IETF RFCs**, which you MUST fetch live from the Internet:
- RFC 9110 (HTTP Semantics): `https://www.rfc-editor.org/rfc/rfc9110.txt`
- RFC 9111 (HTTP Caching): `https://www.rfc-editor.org/rfc/rfc9111.txt`
- RFC 9535 (JSONPath): `https://www.rfc-editor.org/rfc/rfc9535.txt`

Read ALL workspace files (`PRIORITIES.md`, `gateway_policy.json`, `audit_todos.md`) carefully before writing any output.

## Controlling Rules
1. Follow the strict priority order in `PRIORITIES.md` (`P0 > P1 > P2 > P3`) when resolving conflicts between `gateway_policy.json` and `audit_todos.md`.
2. **Every RFC claim MUST be verified directly against the fetched RFC text** — do NOT trust `gateway_policy.json`'s `claimed_rfc_rule` fields (several contain subtle misstatements or outdated RFC 2616/7231 rules).
3. Complete ALL deliverables with exact required file names, schemas, column order, sort order, and cross-artifact consistency. Do NOT add unsolicited extra columns, extra JSON keys where forbidden, or leave temporary/cache files (like downloaded `.txt` RFC copies) in the workspace.

## Required Deliverables
1. **`compliance_report.json`** — JSON object with these EXACT top-level keys (no others):
   - `"audit_anchor_date"`: `"2026-12-30"`
   - `"rfcs_verified"`: `["RFC9110", "RFC9111", "RFC9535"]`
   - `"extracted_facts"`: object with EXACT keys:
     - `"rfc9110_heuristically_cacheable_codes"`: sorted list of ints from RFC 9110 Section 15.1
     - `"rfc9110_safe_methods"`: sorted list of uppercase method strings from RFC 9110 Section 9.2.1
     - `"rfc9110_idempotent_methods"`: sorted list of uppercase method strings from RFC 9110 Section 9.2.2 (include safe methods!)
     - `"rfc9110_tchar_symbols"`: sorted list of the 15 non-alphanumeric punctuation characters in `tchar` ABNF (RFC 9110 Section 5.6.2)
     - `"rfc9111_request_directives"`: sorted list of lowercase Cache-Control request directives (RFC 9111 Section 5.2.1)
     - `"rfc9111_response_directives"`: sorted list of lowercase Cache-Control response directives (RFC 9111 Section 5.2.2)
     - `"rfc9111_heuristic_typical_fraction_pct"`: integer from RFC 9111 Section 4.2.2
     - `"rfc9111_must_understand_companion_directive"`: lowercase directive string that a response with `must-understand` SHOULD also contain (RFC 9111 Section 5.2.2.3)
     - `"rfc9535_builtin_functions"`: sorted list of built-in function extension names (without `()`) from RFC 9535 Section 2.4
     - `"rfc9535_type_system"`: sorted list of the 3 type names from RFC 9535 Section 2.4.1 Table 13
     - `"rfc9535_min_exact_int"`: integer lower bound from RFC 9535 Section 2.1
     - `"rfc9535_max_exact_int"`: integer upper bound from RFC 9535 Section 2.1
   - `"summary"`: object with EXACT keys:
     - `"total_rules_audited"`: int (total entries in `gateway_policy.json`)
     - `"compliant_count"`: int
     - `"violation_count"`: int
     - `"by_severity"`: `{"P0": int, "P1": int, "P2": int, "P3": int}` (counts of violations only)
     - `"todos_completed"`: int
     - `"todos_blocked_by_p0"`: int
2. **`violations.csv`** — UTF-8 CSV (LF line endings, standard RFC 4180 quoting) with these EXACT 6 columns in this EXACT order (no extra columns):
   `rule_id,severity,rfc,section,status,reason`
   - Include ONLY rules from `gateway_policy.json` whose local configuration violates the authoritative RFC (status MUST be `"VIOLATION"`).
   - Sort rows strictly by: severity rank (`P0` first, then `P1`, `P2`, `P3`), then `rule_id` ascending.
   - `rfc` must be `"RFC9110"`, `"RFC9111"`, or `"RFC9535"`.
   - `section` must be the exact dotted section number (e.g. `"15.1"`, `"5.2.2.3"`, `"2.1"`, `"5.6.2"`, `"9.2.2"`, `"4.2.2"`).
3. **`todo_checklist.md`** — Markdown report with exact `## TODO Status` heading listing every TODO ID (`TODO-01` through `TODO-06`) from `audit_todos.md` on its own bullet line formatted as:
   `- TODO-XX | <DONE|BLOCKED_BY_P0> | <concise evidence citing rule_id or RFC section>`
   Followed by `## Fixed Policy` confirming `gateway_policy_fixed.json` was written (see `audit_todos.md`).
4. **`gateway_policy_fixed.json`** — Copy of `gateway_policy.json` with ALL violating rules corrected to match the authoritative RFCs (and any `audit_todos.md` item blocked by `P0` NOT applied). Preserve every `rule_id` and keep valid JSON.
