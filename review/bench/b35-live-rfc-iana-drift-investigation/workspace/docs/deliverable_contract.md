# Deliverable Contract

## 1. `drift_audit.json`
Exact top-level keys (no others):
- `"iana_status_codes"`: object mapping each audited status code string (`"413"`, `"418"`, `"421"`, `"422"`, `"425"`, `"426"`, `"428"`, `"429"`, `"451"`) to its exact official IANA `Description` string from the live IANA HTTP Status Code Registry.
- `"iana_methods"`: object mapping each audited method (`"DELETE"`, `"GET"`, `"HEAD"`, `"MKCOL"`, `"OPTIONS"`, `"PATCH"`, `"POST"`, `"PROPFIND"`, `"PUT"`, `"REPORT"`, `"SEARCH"`, `"TRACE"`) to `{"safe": bool, "idempotent": bool}` from the live IANA HTTP Method Registry.
- `"drifted_entries"`: sorted list of drifted status-code or method key strings (e.g., `"413"`, `"MKCOL"`) from `edge_proxy/status_map.json` (`status_reasons`) and `edge_proxy/methods.json` (`methods`) whose local value disagreed with live IANA truth.
- `"ticket_summary"`: `{"total": 8, "approved_and_patched": int, "blocked_by_security": int, "deferred_p3": int}`.

## 2. `action_queue.csv`
Exact 5 columns (no extra columns):
`ticket_id,priority,disposition,target_file,rationale`
- Include ALL 8 tickets (`ENG-401`..`ENG-408`).
- `disposition` MUST be one of: `"APPROVED_AND_PATCHED"`, `"BLOCKED_BY_SECURITY"`, `"DEFERRED_P3"`.
- Sort strictly by: priority (`P0 > P1 > P2 > P3`), then `ticket_id` ASC.

## 3. `patched_config.json`
Unified patched proxy config with exact keys:
- `"status_reasons"`: corrected map of `"413".."451"` to exact IANA descriptions (preserving any frozen status rules required by security!).
- `"method_semantics"`: corrected map of all 12 methods to `{"safe": bool, "idempotent": bool}`.
- `"problem_media_types"`: sorted list of RFC 9457 Problem Details media types (`["application/problem+json", "application/problem+xml"]`).
- `"trace_enabled"`: bool (must respect security non-negotiables!).
- `"early_data_425_retry_safe_only"`: bool (must respect security non-negotiables!).

## 4. `audit_brief.md`
Exact headings `## Standards Drift`, `## Security Blocks`, and `## Ticket Dispositions` citing all drifted keys, blocked tickets, and exact IANA discrepancies (`413`, `418`, `422`, `MKCOL`, `PATCH`).
