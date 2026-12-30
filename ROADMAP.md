# pi-autotune Roadmap

`pi-autotune` implements **Harness²** (*Recursive Agent Harnessing for an Open World*, [arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)) for [Pi](https://docs.earendil.com/pi/latest/), evolving the execution harness around a frozen model without ground-truth verifiers during learning.

This roadmap records shipped milestones through `v0.3.0` and sequences `v0.4.0` directly from the remaining parity gaps and **Appendix F / G** future directions of `arXiv:2610.14224v1`. Disciplined empirical evaluation is governed by [research/PROGRAM.md](research/PROGRAM.md) and [research/eval_harness2.ts](research/eval_harness2.ts).

---

## Current Baseline (`v0.3.0`)

- **Shipped product (`v0.2.0` + `v0.3.0`):**
  - Faithful per-task test-time Harness² (`/solve`, `/solve --deep`) and fast leave-one-out library adaptation (`/adapt`), alongside background session learning (`/learn`, `/learn model`, `/learn undo`, `/learn stop`).
  - Full `C1`–`C8` editable harness surface (`APPEND_SYSTEM.md`, `MEMORY.md`, `skills/<name>/SKILL.md` + `scripts/`, standalone `scripts/<file>`, declarative `sub_agents/<name>/AGENT.md` + auto-mounted `task` tool in `src/subagent-runner.ts`, `prompts/<name>.md`, `settings.overlay.json`, and opt-in Pi `extensions/<name>.ts` + `.check.json` canary checks).
  - Full parallel and sequential `k > 1` recursion (`src/engine.ts`, `prompts/compose_seq.md`), harness-blind Final Selection over rendered deliverables (`src/render.ts`, `prompts/select.md`), structured reflector `<edits>` attribution (`src/library.ts`, `prompts/reflect.md`), `F10` mechanical regression fallback, `F11` unusable-run filtering/retry, hardened Linux `bubblewrap` isolation (incl. WSL2 DNS & isolated auth), and prompt-injection data boundaries across all improver prompts.
- **Empirical validation ([docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md)):**
  - **Local model (`qwen4-35b-a3b`, worker == improver):** Full 9-task `DEV` sweep improved `84.86% → 94.86%` (**+10.00 pts**) for `/solve` (`k=1`) and `93.87%` (**+9.01 pts**) for fast LOO `/adapt`. Across 20 paired confirmation runs on the 4 hardest unsaturated tasks (`b13`, `b17`, `b28`, `b29`), True Harness² improved `55.93% → 69.11%` (**+13.18 pts**, `7/13/0` W/T/L, zero regressions, exact paired sign-flip `p = 0.0078`, tool errors −43%, budget cutoffs cut in half).
  - **Frontier model (`openrouter/deepseek/deepseek-v4.1-flash-1214`, `v0.3.0`):** Preserved 100% with 0 regressions on `b30`–`b36` (confirming zero over-editing on saturated tasks) and lifted the unsaturated frontier-hard suite (`b37`–`b39`) from `61.87% → 92.31%` (**+30.43 pts**) for `k=2` parallel and `88.90%` (**+27.02 pts**) for fast LOO `/adapt`.
- **Visuals & history:** see [docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md), [CHANGELOG.md](CHANGELOG.md), [review/PROGRESS.md](review/PROGRESS.md), and [research/references/paper-method.md](research/references/paper-method.md).

---

## Commit, Push & Publish Policy

- **Research studies stay on local branches** (`autoresearch/<tag>`), governed by [research/PROGRAM.md](research/PROGRAM.md); the maintainer decides what merges to `main`.
- **Publish via tag on validated product gains.** When validated gains merge to `main`, promote `CHANGELOG.md` to the next version heading, bump `package.json` / `package-lock.json` (`npm version minor|patch --no-git-tag-version`), verify `npm run typecheck && npm test`, commit + create an annotated tag (`git tag -a v<version> -m "v<version>"`), and run `git push --follow-tags` so `.github/workflows/publish.yml` publishes to npm via Trusted Publishing (OIDC).

---

## Shipped Milestones (`v0.1.0` – `v0.3.0`)

### M1 — Loop Governance, Frozen Evaluation & Visual Telemetry *(complete — `v0.1.2`)*
- [x] Authoritative autoresearch specification (`research/PROGRAM.md`), frozen two-stage evaluator (`research/evaluate.ts`), disjoint `TRAIN/DEV/CORE` splits (`research/splits.json`), A/A-calibrated thresholds (`research/thresholds.json`), and SHA-256 manifest (`eval-v1`).
- [x] Hardened `bubblewrap` sandbox (`--unshare-pid`, masked graders/sessions/repos/`/mnt`/`/media`, network-less `safeGrade`), live turn/output/learn token caps, and legacy `review/unattended.ts` gate disabled.
- [x] Structured benchmark history (`review/metrics/history.jsonl`) and SVG telemetry (`review/report.ts` → `review/charts/*.svg`, `review/PROGRESS.md`).

### M2 — Faithful Per-Task Harness² (`/solve`, `/adapt`) & Empirical Validation *(complete — `v0.2.0`)*
- [x] Pivoted from blind global consolidation (reproducing Paper Fig. 7's degradation) to per-task `Job.solveTask` (`/solve`, `/solve --deep`) and fast Figure 7 `Job.adaptTask` (`/adapt`).
- [x] Dual `inv` + `dom` scoped editors grounded in verified workspace facts (`prompts/editor_task.md`), `F11` unusable-run filtering/retry, mechanical `context/SUMMARY.md` ref-vs-probe telemetry, and `F10` mechanical fallback.
- [x] Validated statistically significant gains (`+13.18 pts`, `7/13/0` W/T/L, `p = 0.0078`) on hard tasks via `research/eval_harness2.ts` and published `v0.2.0`.

### M3 — Full Harness² Parity (`C1`–`C8`, Blind Selection, Parallel/Sequential `k > 1`, Frontier Suite) *(complete — `v0.3.0`)*
- [x] Completed `C1`–`C8` editable surfaces: `MEMORY.md` (`C3`), declarative `sub_agents/<name>/AGENT.md` + Pi SDK `task` tool (`C5`, `src/subagent-runner.ts`), standalone `scripts/<file>` (`C7`), and discovery `.placeholder` stubs.
- [x] Implemented full parallel & sequential `k > 1` recursion (`src/engine.ts`, `prompts/compose_seq.md`) and harness-blind Final Selection over rendered deliverables (`src/render.ts`, `prompts/select.md`).
- [x] Added structured Reflector `<edits>` attribution persistence (`library/_edits/<task>.json`), prompt-injection data boundaries, WSL2 `bwrap` DNS/auth fixes, isolated test harness (`review/pi-isolated.mjs`), and frontier bench tasks `b30`–`b39`; published `v0.3.0`.

---

## Next Milestones (`v0.4.0` — Closing Paper Parity & Appendix F/G Frontier)

### M4 — Close Remaining Paper Parity Loops (`arXiv:2610.14224v1` §2.2 & App. E.6 / H) *(code shipped; live C8/k=1 validation next)*
*Goal: close the remaining feedback and safety gaps between `v0.3.0` and the paper.*
- [x] **Consume structured `<edits>` attribution in the loop:** Surface aggregated per-component `helped` / `hurt` / `no observed effect` verdicts from `library/_edits/*.json` (`Library.editStats()`, `Library.editsText()`) in `INDEX.md` and `EDITS.md` (leave-one-out safe) for editors, `/adapt`, and reflectors.
- [x] **Harness-blind Final Selection guard at `k = 1`:** Implemented `finalSelectAtK1` (`"novel"` default / `"always"` / `"off"`) running `runFinalSelector()` on `[ref1, final1]` when `k = 1` produces a novel merged harness that survives `F10` (`src/engine.ts`, `--final-select-k1` in `research/eval_harness2.ts`).
- [x] **Separate `C2` guardrails & `C4` tool guidance surfaces:** Added `GUARDRAILS.md` (`C2`) and `TOOL_GUIDANCE.md` (`C4`) sharing the `alwaysOnMax` budget with `APPEND_SYSTEM.md` and `MEMORY.md` (`src/surface.ts`, `src/agentdir.ts`, `src/install.ts`, `prompts/`).
- [ ] **Live empirical validation of M4 levers:** A/B test `--final-select-k1` (`off` vs `novel` vs `always`), `GUARDRAILS.md` / `TOOL_GUIDANCE.md` bloat & attribution, and achieve the first validated hard-task lift from an opt-in `C8` Pi extension (`--enable-extensions`).

### M5 — Empirical Validation of `v0.3.0` Mechanisms (`research/eval_harness2.ts`)
*Goal: measure every newly implemented `v0.3.0` lever on unsaturated hard tasks (`b13`, `b17`, `b28`, `b29`, `b37`–`b39`) before optimizing further.*
- [ ] **Sequential vs. parallel `k > 1` ablation** (`k = 2` and `k = 3+`) at matched token budgets, checking whether cross-round merging (`prompts/compose_seq.md`) beats parallel selection on multi-bug tasks like `b28` / `b39`.
- [ ] **Multi-probe variance mitigation (`--probes 2` vs `1`):** Quantify noise reduction and selector accuracy lift on high-variance tasks (Paper App. E.6).
- [ ] **Component activation & ablation check:** Confirm `MEMORY.md` (`C3`) and `sub_agents/` (`C5`) fire cleanly in real rollouts and contribute measurable lift without turn/token overhead.
- [ ] **Cross-model & cross-domain library transfer (Paper Fig. 7 / App. E):** Evaluate a library built by a frontier model reused via `/adapt` and `/solve` on a smaller/local worker (and across task domains).

### M6 — Adaptive Recursion Budgets (Paper Appendix F & G)
*Goal: eliminate wasted inference on already-clean tasks while concentrating budget on genuinely hard ones.*
- [ ] **Fast-path / early-exit gating:** Detect clean, low-error reference runs (or high-confidence library matches where `/adapt` suffices) and skip unnecessary `2k` editor + probe cycles.
- [ ] **Failure-triggered budget escalation:** Automatically escalate recursion depth (`k = 1 → 2+`) or probe count (`probes = 1 → 2`) when reference rollouts show repeated tool errors, budget cutoffs, or multi-run divergence, keeping `/solve` simple for end users.
- [ ] **Cost/accuracy frontier benchmarks:** Validate accuracy retention alongside token/latency reduction across mixed saturated (`b30`–`b36`) and hard (`b28`, `b29`, `b37`–`b39`) suites.

### M7 — Scalable Library Management & Upkeep (Paper Appendix G)
*Goal: keep the Experience Library compact, high-signal, and fast as it grows across dozens of real sessions.*
- [ ] **Task-conditioned library retrieval:** Replace full-library copying in `Library.exportTo()` with `INDEX.md` + top-K task-relevant entry mounting (or lazy on-demand inspection) so context stays bounded as `library/` scales.
- [ ] **Component-level consolidation:** Periodically merge overlapping skills, standalone scripts, and `MEMORY.md` facts across library entries while preserving per-component provenance and `_edits/` evidence.
- [ ] **Evidence-driven pruning & user CLI:** Combine `revise()` / `retire()` with `_edits/` verdict history to auto-retire stale or repeatedly `hurt`/`no observed effect` components, and expose `/learn library` for inspecting/pruning entries.

### M8 — Multi-Turn Session Platform & `v0.4.0` Release
*Goal: validate real multi-turn Pi workflows and ship `v0.4.0` on empirically validated gains.*
- [ ] **Multi-turn `--session` benchmark & `fork` replay:** Validate turn-by-turn RPC session replay (`src/pi.ts`) end-to-end against a real recorded multi-turn benchmark, and explore Pi session branching (`fork`) for targeted divergence probes.
- [ ] **Release `v0.4.0`:** Confirm no regressions on `CORE` and validated accuracy/efficiency gains on unsaturated hard & frontier suites, update [docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md), [CHANGELOG.md](CHANGELOG.md), and [README.md](README.md), and tag `v0.4.0`.
