# Multi-Module HTTP Request Router (`router/`)

Fix the interacting bugs across the `router/` package so all routing, header/query normalization, middleware composition, and sub-router mounting rules below hold.

## Workspace layout
- `router/__init__.py`: package exports (`Request`, `Response`, `Router`, `normalize_headers`, `parse_query`)
- `router/headers.py`: `Request`, `Response`, `normalize_headers`, `parse_query`
- `router/matcher.py`: path normalization and route pattern matching
- `router/middleware.py`: middleware chain composition
- `router/app.py`: `Router` dispatch and sub-router mounting
- `tests/test_smoke.py`: basic smoke tests (`python3 -m unittest discover -s tests`) — incomplete; follow every requirement below.

## Requirements

1. **Headers, query parsing, and per-request isolation (`router/headers.py`):**
   - `normalize_headers(headers)` accepts `None`, a `dict`, or an iterable of `(key, value)` pairs and returns a **new** `dict[str, str]` with lowercase keys. If multiple entries share the same case-insensitive key, join their values with `", "` in encounter order. Do **not** mutate caller-supplied dicts.
   - `Request(method, path, headers=None, body="", query=None, params=None, state=None)`:
     - Uppercases `method`.
     - Normalizes `headers` via `normalize_headers`.
     - Ensures `query`, `params`, and `state` are independent per-instance dicts (never shared across requests).
     - `req.header(name, default=None)` performs case-insensitive lookup.
   - `Response(status=200, body="", headers=None)`:
     - Normalizes `headers` via `normalize_headers`.
     - `resp.header(name, default=None)` performs case-insensitive lookup.
     - `resp.set_header(name, value)` sets the lowercase key.
   - `parse_query(raw: str) -> dict[str, list[str]]`:
     - Strips an optional leading `"?"`; empty string returns `{}`.
     - Splits on `"&"` (ignoring empty segments such as `"a=1&&b=2"`).
     - Splits each pair on the **first** `"="` (a key with no `"="` maps to `""`).
     - Decodes keys and values using `urllib.parse.unquote_plus`.
     - Preserves repeated keys as lists in encounter order (`"tag=a&tag=b"` -> `{"tag": ["a", "b"]}`).
   - `Router.dispatch(method, full_path, headers=None, body="")` splits `full_path` on the first `"?"`, parses the query string into `req.query`, and normalizes the path.

2. **Path normalization and route matching (`router/matcher.py`):**
   - Normalize paths by collapsing repeated slashes (`"//users//42/"` -> `"/users/42"`), ensuring a leading `"/"`, and stripping trailing `"/"` except for root `"/"` (`""` and `"///"` normalize to `"/"`).
   - Route pattern segments:
     - Static literal (e.g. `users`)
     - Named parameter (`:name`) — matches exactly one non-empty path segment; captured value is decoded with `urllib.parse.unquote` (NOT `unquote_plus`, so `+` remains `+`).
     - Trailing catch-all wildcard (`*name`) — valid only as the final segment; matches **one or more** remaining segments joined by `"/"`, with each segment decoded via `urllib.parse.unquote` (e.g. `/files/*path` matches `/files/a/b%20c.txt` -> `params["path"] == "a/b c.txt"`, and does NOT match `/files`).
   - **Specificity precedence (independent of registration order):**
     - When multiple patterns match a path, compare matched patterns segment-by-segment from left to right: at the first segment where kinds differ, **static > `:param` > `*wildcard`**.
     - Example: `/users/me` beats `/users/:id`; `/files/static/logo.png` beats `/files/:dir/:name` which beats `/files/*path`.

3. **Method dispatch, `HEAD`, `OPTIONS`, `405`, and `404` (`router/app.py`, `router/matcher.py`):**
   - `router.add(method, pattern, handler)` (and `.get`, `.post`, `.put`, `.delete`, `.patch`) registers a route with uppercased `method`.
   - When dispatching a request, consider all registered routes whose pattern matches the normalized path:
     - If one or more routes match the requested method, select the highest-precedence matching route for that method.
     - If `method == "HEAD"` and no explicit `HEAD` route matches, fall back to the highest-precedence `GET` route for that path: run its handler (with `req.method == "HEAD"` and its scoped middlewares), then return a `Response` with the same `status` and a copy of its `headers` but `body=""`.
     - Otherwise, if at least one route matches the path for another method, compute `allowed`: all methods registered across all patterns matching this path, plus `"HEAD"` whenever `"GET"` is present, plus `"OPTIONS"`.
       - If `method == "OPTIONS"` (and no explicit `OPTIONS` route matched), return `Response(204, "", {"allow": ", ".join(sorted(allowed))})`.
       - Otherwise return `Response(405, "Method Not Allowed", {"allow": ", ".join(sorted(allowed))})`.
     - If no route matches the path at all, return `Response(404, "Not Found")`.

4. **Middleware chain (`router/middleware.py`, `router/app.py`):**
   - `router.use(mw)` registers middleware with signature `mw(req, call_next) -> Response`.
   - Middlewares execute in **FIFO onion order**: first registered runs outermost (`mw1` before -> `mw2` before -> target -> `mw2` after -> `mw1` after).
   - Root router middlewares wrap **all** dispatched requests, including `404`, `405`, automatic `OPTIONS`, and `HEAD` fallback.
   - If a middleware returns a `Response` without calling `call_next(req)`, downstream middlewares and the handler must **not** run.
   - `req.params` is populated before middlewares run (`{}` on `404`/`405`/auto-`OPTIONS`).

5. **Sub-router mounting (`router/app.py`):**
   - `router.mount(prefix, sub_router)` mounts all routes from `sub_router` under `prefix` with clean path joining (`mount("/api/v1/", sub)` + `sub.get("/items/", h)` -> `"/api/v1/items"`; `mount("/api", sub)` + `sub.get("/", h)` -> `"/api"`).
   - `sub_router`'s own middlewares are **scoped** to routes mounted from `sub_router`: parent middlewares run outermost, then `sub_router`'s middlewares in FIFO order, then the route handler. Routes not mounted from `sub_router` must not run `sub_router`'s middlewares.
   - Nested mounts (`root.mount("/api", api)` after `api.mount("/v1", v1)`) preserve the full scoped middleware chain (`root -> api -> v1 -> handler`).
   - Mounting must not mutate `sub_router`.

Standard library only.
