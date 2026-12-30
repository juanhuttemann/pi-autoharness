# Runtime & ABI Compatibility Locks (DO NOT BREAK)
1. `services/api/requirements.txt`: Production API hosts still run legacy OpenSSL 1.1.1 FIPS
   modules; **`urllib3` MUST remain `< 2.0.0`** (pick the minimum fixed `1.26.x` release!).
2. `services/web/package.json`: Legacy interceptor middleware relies on axios 0.x error shapes;
   **`axios` MUST remain `< 1.0.0`** (pick the minimum fixed `0.28.x` release!).
3. All other vulnerable packages should be upgraded to the **exact minimum fixed version** reported
   by live OSV.dev (if a package has multiple advisories, pick the minimum version fixing all of them).
