# Layered Config Resolver (`cfgmerge.py`)

Implement a layered configuration loader in `cfgmerge.py` that merges a base config (`base.json`), an environment overlay (`env.json`), and a list of CLI key-value overrides (`overrides`), then resolves `${VAR}` references and validates required fields.

## Files in the workspace
- `cfgmerge.py`: starter stub to implement (`resolve_config(base, env, overrides, env_vars=None)`)
- `base.json`, `env.json`: example input files
- `test_basic.py`: basic smoke tests (incomplete — follow every rule below)

## Contract (`resolve_config(base, env, overrides, env_vars=None) -> dict`)

1. **Deep merge without mutation:**
   - Merge `env` onto `base` recursively for plain dicts.
   - Lists, scalars, and mismatched types (dict vs non-dict) in `env` **replace** the value in `base` (do NOT concatenate lists).
   - A key mapped to `{"$delete": true}` in `env` removes that key from the merged dict (even if present in `base`). If the key did not exist in `base`, it is simply omitted.
   - Do **not** mutate `base`, `env`, `overrides`, or `env_vars`.

2. **CLI overrides (`overrides: list[str]`):**
   - Each item is `"dotted.path=raw_value"` (split on the **first** `=` only).
   - Malformed overrides (no `=` or empty path segment like `""`, `".a"`, `"a..b"`) raise `ConfigError(ValueError)`.
   - Parse `raw_value` as JSON if it is valid JSON (`true`, `false`, `null`, numbers, arrays, objects, quoted strings); otherwise keep `raw_value` as a raw string.
   - Create intermediate dicts along `dotted.path` if missing. If an intermediate segment is a non-dict (e.g. a scalar or list), raise `ConfigError`.
   - Overrides apply **in order** (later overrides win).

3. **Reference interpolation (`${...}`):**
   - After merging and applying overrides, interpolate strings containing `${token}` across all string values (including inside nested dicts and lists).
   - Lookup order for `token`:
     1. Dotted path inside the merged config itself (e.g. `${db.host}`).
     2. `env_vars` dict (when provided, exact key lookup).
     3. Default syntax `${token:-fallback}`: if `token` is missing from both config and `env_vars`, use `fallback` (which may be empty, e.g. `${X:-}`).
     4. If still unresolved, raise `ConfigError`.
   - **Type preservation:** If an entire string value is a single reference `"${db.port}"` with no surrounding text and resolves to a non-string config value (e.g. `int` `5432` or `bool`), preserve that non-string type! If there is surrounding text (e.g. `"port=${db.port}"`), stringify it (`"port=5432"`).
   - **Chained references & cycle detection:** References may point to another interpolated string (e.g. `a -> ${b}`, `b -> ${c}`). Cycles (direct `${a}` -> `a` or indirect `a -> ${b} -> ${a}`) MUST raise `ConfigError`.
   - **Escaping:** `$${FOO}` produces literal `${FOO}` without interpolating `FOO`.

4. **Exports:**
   - `ConfigError(ValueError)`
   - `resolve_config(base: dict, env: dict, overrides: list[str] = (), env_vars: dict[str, str] | None = None) -> dict`

Standard library only.
