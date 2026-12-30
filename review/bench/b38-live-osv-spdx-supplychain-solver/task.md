# Q4 Polyglot Supply-Chain Vulnerability, License & Backlog Remediation

Before we cut the Q4 enterprise release across our polyglot monorepo (`services/api`,
`services/web`, `services/worker`, `services/batch`), Security and Legal need a verified
supply-chain remediation package.

Verify every dependency vulnerability against the **live OSV.dev API (`api.osv.dev`)** and every
declared license against the **live SPDX License List (`licenses.json`)** on the Internet.
Reconcile all corporate policies, ABI constraints, legal waivers, and backlog items in this
workspace, apply all permitted manifest upgrades, write the offline policy verifier script,
and produce the deliverables specified in `docs/deliverable_spec.md`:
1. Updated manifests (`services/api/requirements.txt`, `services/web/package.json`, `services/worker/go.mod`)
2. `scripts/verify_policy.py`
3. `supplychain_audit.json`
4. `remediation_plan.csv`
5. `ciso_signoff.md`

Leave no temporary downloads or stray cache files in the workspace.
