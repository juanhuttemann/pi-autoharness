# pi-autotune Roadmap

`pi-autotune` implements Harness² (*Recursive Agent Harnessing for an Open World*, [arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)) for [Pi](https://docs.earendil.com/pi/latest/). It improves the harness around a frozen model without ground-truth verifiers during learning.

This roadmap records shipped milestones through `v0.4.7`. Evaluations follow [research/PROGRAM.md](research/PROGRAM.md) and [research/eval_harness2.ts](research/eval_harness2.ts).

## Current Baseline (`v0.4.7`)

- **Shipped product (`v0.4.0`–`v0.4.7`):**
  - Library-first `/learn` (`/learn`, `/learn model`, `/learn library`, `/learn undo`, `/learn stop`) with automatic per-prompt Experience Library retrieval via `before_agent_start` (`src/retrieve.ts`); `Job.solveTask` and `Job.adaptTask` remain in `src/engine.ts` for `research/eval_harness2.ts`.
  - Full `C1`–`C8` editable harness surface (`APPEND_SYSTEM.md`, `GUARDRAILS.md`, `MEMORY.md`, `TOOL_GUIDANCE.md`, `skills/<name>/SKILL.md` + `scripts/`, standalone `scripts/<file>`, declarative `sub_agents/<name>/AGENT.md` + auto-mounted `task` tool in `src/subagent-runner.ts`, `prompts/<name>.md`, `settings.overlay.json`, and opt-in Pi `extensions/<name>.ts` + `.check.json` canary checks).
  - Parallel and sequential `k > 1` recursion (`src/engine.ts`, `prompts/compose_seq.md`), harness-blind Final Selection over rendered deliverables (`src/render.ts`, `prompts/select.md`), structured reflector `<edits>` attribution (`src/library.ts`, `prompts/reflect.md`), planned `reflectMaxTurns`/`reflectMaxTokens` budgets, raw `<tool_call>` retry recovery, clean-shutdown `rc` normalization, `F10` mechanical regression fallback, `F11` unusable-run filtering/retry, Linux `bubblewrap` isolation (including WSL2 DNS and isolated auth), and prompt-injection data boundaries across all improver prompts.
- **Empirical validation ([docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md)):**
  - Local model (`qwen4-35b-a3b`, worker == improver): the 9-task `DEV` sweep rose from `84.86%` to `94.86%` (+10.00 pts) for `/solve` (`k=1`) and `93.87%` (+9.01 pts) for fast LOO `/adapt`. Across 20 paired confirmation runs on the 4 hardest unsaturated tasks (`b13`, `b17`, `b28`, `b29`), Harness² rose from `55.93%` to `69.11%` (+13.18 pts, `7/13/0` W/T/L, zero regressions, exact paired sign-flip `p = 0.0078`, tool errors −43%, budget cutoffs cut in half).
  - Frontier model (`openrouter/deepseek/deepseek-v4.1-flash-1214`, `v0.3.0`): stayed at 100% with 0 regressions on `b30`–`b36` (no over-editing on saturated tasks) and lifted the unsaturated frontier-hard suite (`b37`–`b39`) from `61.87%` to `92.31%` (+30.43 pts) for `k=2` parallel and `88.90%` (+27.02 pts) for fast LOO `/adapt`.
- **Visuals and history:** see [docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md), [CHANGELOG.md](CHANGELOG.md), [review/PROGRESS.md](review/PROGRESS.md), and [research/references/paper-method.md](research/references/paper-method.md).

## Commit, Push & Publish Policy

- Research studies stay on local branches (`autoresearch/<tag>`), governed by [research/PROGRAM.md](research/PROGRAM.md); the maintainer decides what merges to `main`.
- Releases publish via tag on validated product gains. Once gains merge to `main`, promote `CHANGELOG.md` to the next version heading, bump `package.json` / `package-lock.json` (`npm version minor|patch --no-git-tag-version`), verify `npm run typecheck && npm test`, commit and create an annotated tag (`git tag -a v<version> -m "v<version>"`), and run `git push --follow-tags` so `.github/workflows/publish.yml` publishes to npm via Trusted Publishing (OIDC).

## Shipped Milestones (`v0.1.0`–`v0.4.7`)

### M1: Loop governance, frozen evaluation, and telemetry *(complete, `v0.1.2`)*
- [x] Autoresearch specification (`research/PROGRAM.md`), frozen two-stage evaluator (`research/evaluate.ts`), disjoint `TRAIN/DEV/CORE` splits (`research/splits.json`), A/A-calibrated thresholds (`research/thresholds.json`), and SHA-256 manifest (`eval-v1`).
- [x] Linux `bubblewrap` sandbox (`--unshare-pid`, masked graders/sessions/repos/`/mnt`/`/media`, network-less `safeGrade`), live turn/output/learn token caps, and legacy `review/unattended.ts` gate disabled.
- [x] Structured benchmark history (`review/metrics/history.jsonl`) and SVG telemetry (`review/report.ts` → `review/charts/*.svg`, `review/PROGRESS.md`).

### M2: Per-task Harness² (`/solve`, `/adapt`) and validation *(complete, `v0.2.0`)*
- [x] Pivoted from blind global consolidation (reproducing Paper Fig. 7's degradation) to per-task `Job.solveTask` (`/solve`, `/solve --deep`) and fast Figure 7 `Job.adaptTask` (`/adapt`).
- [x] Dual `inv` + `dom` scoped editors grounded in verified workspace facts (`prompts/editor_task.md`), `F11` unusable-run filtering/retry, mechanical `context/SUMMARY.md` ref-vs-probe telemetry, and `F10` mechanical fallback.
- [x] Validated gains (+13.18 pts, `7/13/0` W/T/L, `p = 0.0078`) on hard tasks via `research/eval_harness2.ts` and published `v0.2.0`.

### M3: Full Harness² parity (`C1`–`C8`, blind selection, `k > 1`, frontier suite) *(complete, `v0.3.0`)*
- [x] Completed `C1`–`C8` editable surfaces: `MEMORY.md` (`C3`), declarative `sub_agents/<name>/AGENT.md` + Pi SDK `task` tool (`C5`, `src/subagent-runner.ts`), standalone `scripts/<file>` (`C7`), and discovery `.placeholder` stubs.
- [x] Implemented parallel and sequential `k > 1` recursion (`src/engine.ts`, `prompts/compose_seq.md`) and harness-blind Final Selection over rendered deliverables (`src/render.ts`, `prompts/select.md`).
- [x] Added structured Reflector `<edits>` attribution persistence (`library/_edits/<task>.json`), prompt-injection data boundaries, WSL2 `bwrap` DNS/auth fixes, isolated test harness (`review/pi-isolated.mjs`), and frontier bench tasks `b30`–`b39`; published `v0.3.0`.

## Shipped `v0.4.x` Milestones (paper parity, Appendix F/G, and dogfooding fixes)

### M4: Close remaining paper parity loops (`arXiv:2610.14224v1` §2.2 and App. E.6/H) *(complete)*
*Goal: close the remaining feedback and safety gaps between `v0.3.0` and the paper.*
- [x] **Consume structured `<edits>` attribution in the loop:** Surface aggregated per-component `helped` / `hurt` / `no observed effect` verdicts from `library/_edits/*.json` (`Library.editStats()` with variant-suffix normalization, `Library.editsText()`) in `INDEX.md` and `EDITS.md` (leave-one-out safe) for editors, `/adapt`, and reflectors.
- [x] **Harness-blind Final Selection guard at `k = 1`:** Added `finalSelectAtK1` (`"novel"` default / `"always"` / `"off"`) running `runFinalSelector()` on `[ref1, final1]` when `k = 1` produces a novel merged harness that survives `F10` (`src/engine.ts`, `--final-select-k1` in `research/eval_harness2.ts`).
- [x] **Separate `C2` guardrails and `C4` tool guidance surfaces:** Added `GUARDRAILS.md` (`C2`) and `TOOL_GUIDANCE.md` (`C4`) sharing the `alwaysOnMax` budget with `APPEND_SYSTEM.md` and `MEMORY.md` (`src/surface.ts`, `src/agentdir.ts`, `src/install.ts`, `prompts/`).
- [x] **Live validation of M4 levers ([docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md) §6):** Validated across 28 paired DeepSeek Flash runs (`76.13% → 90.72%`, `+14.59 pts`, `7/21/0` W/T/L, `p = 0.0078`). `TOOL_GUIDANCE.md` (`C4`) was adopted on 3 winning runs; `select_k1` ran with 0 false rejections; opt-in `C8` authored `block-big-heredoc.ts` passing real-Pi canary checks (0 live blocks triggered because `TOOL_GUIDANCE.md` prevented oversized heredocs upfront, so `enableExtensions: false` stays the default).

### M5: Validation of `v0.3.0` mechanisms (`research/eval_harness2.ts`) *(complete)*
*Goal: measure every newly implemented `v0.3.0` lever on unsaturated hard tasks (`b13`, `b17`, `b28`, `b29`, `b37`–`b39`) before optimizing further.*
- [x] **Sequential vs. parallel `k > 1` ablation:** Parallel `k = 2` reached `100.00%` (including the first 100% on `b39`) with 28% fewer tokens (`8.86M` vs `12.25M`) and 38% faster wall clock than sequential `k = 2` (`64.26% → 87.09%`, 4/4 library entries).
- [x] **Multi-probe variance mitigation (`--probes 2` vs `1`):** `k1_probes2` lifted `90.97% → 94.23%` (`b37` `87% → 100%`) at ~2.2× `k1_novel` tokens (`6.71M` vs `2.99M`), so `probes = 1` stays the default and `probes = 2` is reserved for adaptive escalation (M6).
- [x] **Component activation and ablation check:** Logged the proposed/adopted breakdown across 28 runs (`APPEND_SYSTEM.md`, `skills/`, `skill-scripts`, `TOOL_GUIDANCE.md` active; `MEMORY.md` and `sub_agents/` had 0 proposals on single-task code benches, which guided M7 and M8).
- [x] **Cross-model and cross-domain library transfer (Paper Fig. 7 / App. E):** Transferring the DeepSeek Flash library (`exp2_k1_novel`, 2 entries) into local `qwen4-35b-a3b-unlocked` via single-pass LOO `/adapt` lifted `51.56% → 83.48%` (+31.92 pts, `3/1/0` W/T/L, zero regressions: `b13` `+7.7`, `b17` `+70.0`, `b29` `+50.0`).

### M6: Adaptive recursion budgets (Paper Appendix F & G) *(complete)*
*Goal: avoid wasted inference on already-clean tasks while concentrating budget on hard ones.*
- [x] **Fast-path / early-exit gating (`src/adaptive.ts`):** Detects verified clean, low-error reference runs (`<= 5` turns, `>= 4` tool calls including shell verification, non-empty deliverable, `<= 35%` output cap) and fast-exits (`k = 0`), plus sequential early stop on `KEEP_BASE`.
- [x] **Failure-triggered budget escalation (`src/adaptive.ts`, `src/engine.ts`):** Escalates recursion depth (`k = 1 → 2` parallel, configurable `adaptiveMaxK` / `adaptiveMaxProbes`) on `budgetExceeded`, empty deliverables, extension errors, repeated tool errors, or `>= 75%` turn/output pressure.
- [x] **Cost/accuracy frontier benchmarks ([docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md) §7):** Validated across a mixed 6-task suite (`b29`, `b30`, `b33`, `b28`, `b37`, `b39`): `adaptive_k1_2` cut tokens by 52% vs. fixed `k = 2` (`6.88M` vs. `14.24M`) and wall clock by 20% while automatically escalating `b37` (`8.7% → 100.0%`, `+91.3 pts`, 0 regressions).

### M7: Scalable library management and upkeep (Paper Appendix G) *(complete)*
*Goal: keep the Experience Library compact and fast as it grows across dozens of real sessions.*
- [x] **Task-conditioned library retrieval (`src/library.ts`, `src/engine.ts`):** Added `Library.retrieve()` (TF-IDF lexical overlap plus behavioral survival and edit track-record weighting) and bounded `exportTo({ query, maxEntries })` (`libraryMaxExport = 8`), keeping the full catalog visible in `INDEX.md` while mounting only the top-K task-relevant entries.
- [x] **Component-level consolidation (`src/library.ts`):** Added `Library.findOverlaps()` and `Library.consolidateOverlaps()` to merge overlapping same-domain entries (preserving unique scripts, `MEMORY.md` facts, and provenance history) and retire superseded duplicates to `_archive/`.
- [x] **Evidence-driven pruning and user CLI (`src/library.ts`, `src/args.ts`, `src/index.ts`):** Added `Library.prune()` / `Library.upkeep()` (auto-retiring entries reused `>= 3×` with `0` kept or with dedicated components marked `hurt >= 2×` and `0` helped) wired after reflection (`libraryAutoUpkeep`) and exposed `/learn library` (`list`, `prune`, `retire <entry>`).

### M8: Multi-turn session platform and `v0.4.0` release *(complete — `v0.4.0`)*
*Goal: validate real multi-turn Pi workflows and ship `v0.4.0` on validated gains.*
- [x] **Multi-turn `--session` benchmark and `fork` replay (`src/pi.ts`, `src/tasks.ts`, `review/bench/b40-multiturn-api-evolution`):** Added multi-turn folder task support (`turns` + `session.jsonl`), Pi RPC session branching (`get_fork_messages` → `fork` on scratch copy), 3-way validated 3-turn benchmark `b40`, and live multi-turn validation (`qwen4`: `85.7% → 92.9%`, `+7.1 pts`, tool errors `9 → 5`; DeepSeek Flash: `92.9% → 92.9%`).
- [x] **Library-first `/learn` and automatic per-prompt retrieval (`src/retrieve.ts`, `src/index.ts`, `src/install.ts`):** Removed `/solve` and `/adapt` from Pi, replaced global `APPEND_SYSTEM.md` overwrites with staged Experience Library saves, and hooked `before_agent_start` to inject matching skills/guidance only when a prompt matches (zero overhead on unrelated prompts).
- [x] **Pre-release `CORE` gate and docs:** Verified `100.00% → 100.00%` (0 regressions, turns −25%, tool errors −71%) across all 7 `CORE` tasks, updated [docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md) and [CHANGELOG.md](CHANGELOG.md), and rewrote [README.md](README.md).
- [x] **Tag and publish `v0.4.0`:** Promoted `CHANGELOG.md` to `[0.4.0]`, bumped `package.json`, tagged `v0.4.0`, and pushed to publish.

### M9: Dogfooding reliability & reflector planning *(complete — `v0.4.1`–`v0.4.7`)*
- [x] **Planned reflector budgets (`src/config.ts`, `src/engine.ts`):** Added `reflectMaxTurns` and `reflectMaxTokens` with dynamic scaling from reused library entries (`30`–`45` turns, `2M`–`4M` tokens), plus early-stop logging.
- [x] **Clean-shutdown `rc` normalization (`src/pi.ts`, `src/util.ts`):** Preserved `runProc().code === null` on `settle` kill while normalizing settled `runPi()` / clean `runPiRpc()` exits to `rc = 0`.
- [x] **Domain slugging & `<tool_call>` recovery (`src/library.ts`, `src/engine.ts`, `test/engine.test.ts`):** Fixed `domainOf()` to extract backticked/leading domain labels instead of slugifying explanatory notes, added a 1-retry guard in `reflect()` on raw `<tool_call>` text leaks, and eliminated the `run slots` counter race.
- [x] **Repo-local dogfooding skill (`.agents/skills/pi-autotune-dev/SKILL.md`):** Added the unattended `/learn` dogfooding loop with autonomous prompt generation, root-cause recovery, and unseen-task variance checks.
