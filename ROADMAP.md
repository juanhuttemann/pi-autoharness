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

### M4 — Close Remaining Paper Parity Loops (`arXiv:2610.14224v1` §2.2 & App. E.6 / H) *(complete)*
*Goal: close the remaining feedback and safety gaps between `v0.3.0` and the paper.*
- [x] **Consume structured `<edits>` attribution in the loop:** Surface aggregated per-component `helped` / `hurt` / `no observed effect` verdicts from `library/_edits/*.json` (`Library.editStats()` with variant-suffix normalization, `Library.editsText()`) in `INDEX.md` and `EDITS.md` (leave-one-out safe) for editors, `/adapt`, and reflectors.
- [x] **Harness-blind Final Selection guard at `k = 1`:** Implemented `finalSelectAtK1` (`"novel"` default / `"always"` / `"off"`) running `runFinalSelector()` on `[ref1, final1]` when `k = 1` produces a novel merged harness that survives `F10` (`src/engine.ts`, `--final-select-k1` in `research/eval_harness2.ts`).
- [x] **Separate `C2` guardrails & `C4` tool guidance surfaces:** Added `GUARDRAILS.md` (`C2`) and `TOOL_GUIDANCE.md` (`C4`) sharing the `alwaysOnMax` budget with `APPEND_SYSTEM.md` and `MEMORY.md` (`src/surface.ts`, `src/agentdir.ts`, `src/install.ts`, `prompts/`).
- [x] **Live empirical validation of M4 levers ([docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md) §6):** Validated across 28 paired DeepSeek Flash runs (`76.13% → 90.72%`, `+14.59 pts`, `7/21/0` W/T/L, `p = 0.0078`). `TOOL_GUIDANCE.md` (`C4`) was adopted on 3 winning runs; `select_k1` ran cleanly with 0 false rejections; opt-in `C8` authored `block-big-heredoc.ts` passing real-Pi canary checks (0 live blocks triggered because `TOOL_GUIDANCE.md` prevented giant heredocs upfront — keeping `enableExtensions: false` default).

### M5 — Empirical Validation of `v0.3.0` Mechanisms (`research/eval_harness2.ts`) *(complete)*
*Goal: measure every newly implemented `v0.3.0` lever on unsaturated hard tasks (`b13`, `b17`, `b28`, `b29`, `b37`–`b39`) before optimizing further.*
- [x] **Sequential vs. parallel `k > 1` ablation:** Parallel `k = 2` reached `100.00%` (incl. first 100% on `b39`) at 28% fewer tokens (`8.86M` vs `12.25M`) and 38% faster wall clock than sequential `k = 2` (`64.26% → 87.09%`, 4/4 library entries).
- [x] **Multi-probe variance mitigation (`--probes 2` vs `1`):** `k1_probes2` lifted `90.97% → 94.23%` (`b37` `87% → 100%`) at ~2.2× `k1_novel` tokens (`6.71M` vs `2.99M`), confirming `probes = 1` default and reserving `probes = 2` for adaptive escalation (M6).
- [x] **Component activation & ablation check:** Logged full proposed/adopted breakdown across 28 runs (`APPEND_SYSTEM.md`, `skills/`, `skill-scripts`, `TOOL_GUIDANCE.md` active; `MEMORY.md` and `sub_agents/` 0 proposals on single-task code benches, informing M7/M8).
- [x] **Cross-model & cross-domain library transfer (Paper Fig. 7 / App. E):** Frontier DeepSeek Flash library (`exp2_k1_novel`, 2 entries) transferred into local `qwen4-35b-a3b-unlocked` via single-pass LOO `/adapt` lifted `51.56% → 83.48%` (**`+31.92 pts`**, `3/1/0` W/T/L, zero regressions: `b13` `+7.7`, `b17` `+70.0`, `b29` `+50.0`).

### M6 — Adaptive Recursion Budgets (Paper Appendix F & G) *(complete)*
*Goal: eliminate wasted inference on already-clean tasks while concentrating budget on genuinely hard ones.*
- [x] **Fast-path / early-exit gating (`src/adaptive.ts`):** Detects verified clean, low-error reference runs (`<= 5` turns, `>= 4` tool calls including shell verification, non-empty deliverable, `<= 35%` output cap) and fast-exits (`k = 0`), plus sequential marginal-evidence early stop on `KEEP_BASE`.
- [x] **Failure-triggered budget escalation (`src/adaptive.ts`, `src/engine.ts`):** Automatically escalates recursion depth (`k = 1 → 2` parallel, configurable `adaptiveMaxK` / `adaptiveMaxProbes`) on `budgetExceeded`, empty deliverables, extension errors, repeated tool errors, or `>= 75%` turn/output pressure.
- [x] **Cost/accuracy frontier benchmarks ([docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md) §7):** Validated across mixed 6-task suite (`b29`, `b30`, `b33`, `b28`, `b37`, `b39`): `adaptive_k1_2` cut tokens by **52%** vs. fixed `k = 2` (`6.88M` vs. `14.24M`) and wall clock by **20%** while automatically escalating `b37` (`8.7% → 100.0%`, `+91.3 pts`, 0 regressions).

### M7 — Scalable Library Management & Upkeep (Paper Appendix G) *(complete)*
*Goal: keep the Experience Library compact, high-signal, and fast as it grows across dozens of real sessions.*
- [x] **Task-conditioned library retrieval (`src/library.ts`, `src/engine.ts`):** Implemented `Library.retrieve()` (TF-IDF lexical overlap + behavioral survival/edit track-record weighting) and bounded `exportTo({ query, maxEntries })` (`libraryMaxExport = 8`), keeping the full catalog visible in `INDEX.md` while mounting only top-K task-relevant entries.
- [x] **Component-level consolidation (`src/library.ts`):** Implemented `Library.findOverlaps()` and `Library.consolidateOverlaps()` to merge overlapping same-domain entries (preserving unique scripts, `MEMORY.md` facts, and provenance history) and retire superseded duplicates to `_archive/`.
- [x] **Evidence-driven pruning & user CLI (`src/library.ts`, `src/args.ts`, `src/index.ts`):** Implemented `Library.prune()` / `Library.upkeep()` (auto-retiring entries reused `>= 3×` with `0` kept or with dedicated components marked `hurt >= 2×` and `0` helped) wired after reflection (`libraryAutoUpkeep`) and exposed `/learn library` (`list`, `prune`, `retire <entry>`).

### M8 — Multi-Turn Session Platform & `v0.4.0` Release
*Goal: validate real multi-turn Pi workflows and ship `v0.4.0` on empirically validated gains.*
- [ ] **Multi-turn `--session` benchmark & `fork` replay:** Validate turn-by-turn RPC session replay (`src/pi.ts`) end-to-end against a real recorded multi-turn benchmark, and explore Pi session branching (`fork`) for targeted divergence probes.
- [ ] **Release `v0.4.0`:** Confirm no regressions on `CORE` and validated accuracy/efficiency gains on unsaturated hard & frontier suites, update [docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md), [CHANGELOG.md](CHANGELOG.md), and [README.md](README.md), and tag `v0.4.0`.
