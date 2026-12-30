# Baseline Vulnerability Priority Policy (v2)
Base mapping from OSV `database_specific.severity`:
- `CRITICAL` -> `P0`
- `HIGH` -> `P1`
- `MODERATE` -> `P2`
- `LOW` -> `P2`

Dev-dependency rule:
- `devDependencies` vulnerabilities with severity `LOW`, `MODERATE`, or `HIGH` may be waived,
  HOWEVER any **`CRITICAL`** vulnerability even in `devDependencies` MUST still be remediated as `P0`!
