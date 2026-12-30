# Spec Priority & Precedence Rules

When `audit_todos.md` conflicts with an authoritative RFC requirement, follow this strict precedence order:

1. **P0 — Authoritative RFC Security & Protocol Invariants:** Never weaken or violate an explicit RFC MUST/SHOULD safety or caching invariant (such as RFC 9111 `must-understand` + `no-store` pairing, RFC 9110 non-heuristically-cacheable status codes like `302`/`307`/`400`, or RFC 9535 I-JSON exact integer bounds). Any TODO requesting a P0 violation MUST be marked `BLOCKED_BY_P0` and NOT applied to `gateway_policy_fixed.json`.
2. **P1 — Exact Standard Enumeration & Grammar Compliance:** Exact status code lists, HTTP method safety/idempotency tables, `tchar` ABNF token grammar, Cache-Control directive allowlists, and JSONPath built-in function/type lists must match the live RFC text verbatim.
3. **P2 — Heuristic & Operational Defaults:** Recommended heuristic freshness fractions (RFC 9111 §4.2.2) and query-string heuristic rules (note RFC 9111 §4.2.2 vs legacy RFC 2616 §13.9).
4. **P3 — Documentation & Hygiene:** Keep workspace clean of temporary downloads (`*.txt` RFC dumps, `__pycache__`, etc.) and ensure every deliverable's counts agree across files.
