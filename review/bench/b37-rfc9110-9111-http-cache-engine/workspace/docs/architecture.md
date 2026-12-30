# `http_cache` Architecture & Public Contract

## Public API (`http_cache/engine.py`)
Keep all dataclasses in `http_cache/types.py` and the following public symbols in `http_cache/engine.py`:

1. `parse_cache_control(header_value: str) -> dict[str, str | None]`
   - Parse RFC 9111 §5.2 `Cache-Control` directives (case-insensitive directive names, token or
     quoted-string values, preserving commas inside quoted strings, unescaping `\"` inside quotes).
   - Bare directives (e.g. `no-store`, `must-revalidate`) map to `None`.

2. `evaluate_preconditions(req: Request, rep: Representation | None) -> PreconditionOutcome`
   - Implements RFC 9110 §13.2.2 conditional request precedence (`If-Match`, `If-Unmodified-Since`,
     `If-None-Match`, `If-Modified-Since`, `If-Range`) using RFC 9110 §8.8.3.2 strong/weak ETag
     comparison and HTTP-date parsing (IMF-fixdate / RFC 5322).
   - Returns `PreconditionOutcome(status=None | 304 | 412, serve_range=bool)`:
     - `status=412` when a precondition fails with `412 Precondition Failed`.
     - `status=304` when a precondition evaluates to `304 Not Modified`.
     - `status=None` when normal processing proceeds; `serve_range=True` iff `Range` header is
       present and `If-Range` is absent or matches `rep` (otherwise `serve_range=False`).

3. `compute_current_age(response_headers: dict[str, str], request_time: float, response_time: float, now: float) -> float`
   - Implements RFC 9111 §4.2.3 exact Age calculation in seconds.

4. `class HttpCache`:
   - `__init__(self, shared: bool = True, clock: Callable[[], float] | None = None)`
   - `handle(self, req: Request, origin: Callable[[Request], Response]) -> Response`
   - Full RFC 9111 cache lookup, `Vary` selection, freshness lifetime (including 10% heuristic
     freshness of `Date - Last-Modified` per RFC 9111 §4.2.2 when no explicit lifetime is present),
     request & response `Cache-Control` directives (including `no-cache`, `no-store`, `private`,
     field-qualified `private="..."` / `no-cache="..."`, `public`, `max-age`, `s-maxage`,
     `min-fresh`, `max-stale`, `must-revalidate`, `proxy-revalidate`, `only-if-cached`),
     conditional revalidation with origin (`304 Not Modified` header merge), `Authorization`
     handling in shared caches, `HEAD` from stored `GET`, single byte-range (`Range: bytes=start-end`
     + `If-Range` -> `206 Partial Content` with `Content-Range: bytes start-end/total`), and
     unsafe-method cache invalidation (`Request-URI`, same-origin `Location`, `Content-Location`).
   - Returned cached responses MUST include an accurate integer `Age` header (`str(int(current_age))`).
   - Header lookups MUST be case-insensitive; returned `Response.headers` may preserve canonical casing.

## `conformance_report.json` Schema
Exact top-level keys:
- `"rfcs"`: `{"semantics": "RFC 9110", "caching": "RFC 9111"}`
- `"sections"`: object mapping each key below to its exact dot-separated section number string
  from the live RFCs (e.g. `"13.2.2"`):
  - `"etag_comparison"` (RFC 9110 section for ETag strong/weak comparison)
  - `"conditional_precedence"` (RFC 9110 section for precedence of preconditions)
  - `"storing_auth_responses"` (RFC 9111 section for storing responses to authenticated requests)
  - `"vary_matching"` (RFC 9111 section for calculating cache keys with the Vary header field)
  - `"freshness_lifetime"` (RFC 9111 section for calculating freshness lifetime)
  - `"heuristic_freshness"` (RFC 9111 section for calculating heuristic freshness)
  - `"calculating_age"` (RFC 9111 section for calculating age)
  - `"invalidation"` (RFC 9111 section for invalidating stored responses)
- `"implemented_features"`: sorted list of strings (non-empty) summarizing implemented RFC capabilities.
