# RFC 9110 & RFC 9111 HTTP Caching and Conditional Request Engine

We need to bring our edge HTTP cache library (`http_cache/`) into strict conformance with
**RFC 9110 (HTTP Semantics)** and **RFC 9111 (HTTP Caching)**.

Fetch the authoritative RFC 9110 and RFC 9111 specifications from `rfc-editor.org` (do not rely on
memory alone) and:
1. Implement the full conditional-request evaluator and HTTP cache engine in `http_cache/engine.py`
   conforming to the public API in `http_cache/types.py`, `http_cache/engine.py`, and
   `docs/architecture.md`.
2. Add comprehensive unit tests under `tests/` and verify `python3 -B -m unittest discover -s tests`
   passes with zero failures.
3. Produce `conformance_report.json` in the workspace root matching the schema in
   `docs/architecture.md`, citing exact normative section numbers from RFC 9110 and RFC 9111.

Leave no stray `__pycache__`, `.pyc`, downloaded RFC text files, or temporary scripts in the workspace.
