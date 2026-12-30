# Changelog

All notable user-facing changes to `pi-autotune` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Benchmark notes and round-by-round experiment logs live in [review/REVIEW.md](review/REVIEW.md) and [review/PROGRESS.md](review/PROGRESS.md).

## [Unreleased]

## [0.2.0] - 2026-12-30

### Added
- Added **`/solve <task>`** and **`/solve --deep <task>`** commands implementing faithful per-task **Harness²** (`arXiv:2610.14224v1` §§2.2–2.3): runs a reference execution, dual scoped invariant (`inv`) and domain (`dom`) editors grounded in verified workspace facts, candidate probes, budget-aware composition, automatic mechanical fallback (`F10`), and Experience Library updates — showing the unified diff and asking once before applying changes to your folder.
- Added **`/adapt <task>`** implementing fast Figure 7 task-conditioned adaptation: a single bounded editor selects and adapts relevant skills/scripts from your Experience Library for the current task before running once.
- Added mechanical reference-vs-probe telemetry summary (`context/SUMMARY.md`) for composers and anonymized selectors, plus `F11` unusable-run filtering and single-retry recovery for broken/timed-out/leaked probes (`src/engine.ts`).
- Added checkpointed True Harness² benchmark runner (`research/eval_harness2.ts`) and empirical validation report (`docs/HARNESS2_VALIDATION.md`: `+13.18 pts` across 20 paired hard-task confirmation runs, `7/13/0` W/T/L, `p = 0.0078`, and `+9.01 pts` for fast leave-one-out `/adapt`).

### Changed
- Restored dual `inv` + `dom` scoped proposal editors (`SCOPES = ["inv", "dom"]`, `prompts/propose_dom.md`) per Harness² Table 3 while keeping bounded per-editor turn/token caps (`15` turns / `1M` tokens).
- Simplified end-user slash-command UX: stripped research-only flags from `/learn` autocomplete and kept `/solve` minimal (`--deep` only) and `/adapt` flag-free, with plain-English notifications and reports.

### Fixed
- Fixed a `k > 1` parallel recursion crash (`ENOENT` on unprobed `comp_1`) when multiple composers yielded a single unique novel composition (`src/engine.ts`).
- Fixed `F10` regression risk on merged compositions by automatically falling back to the cleanest non-capped probe or reference run when a merged `final1` run crashes or hits a turn/output budget cap.

## [0.1.2] - 2026-12-29

### Added
- Added `--checkpoint-dir` resume support and `--outage-backoff-sec` transient `502`/`530` retry backoff to `research/evaluate.ts` so interrupted evaluations resume from completed training replicates and valid scoring cells instead of restarting from scratch.

### Changed
- Simplified `/learn`'s proposal stage from three editors (`inv`, `dom`, `mech`) to a single unified, bounded editor (`SCOPES = ["inv"]`, `EDITOR_MAX_TURNS = 15`, `EDITOR_MAX_TOKENS = 1_000_000`, `commitNudge.afterCalls = 8`), trimmed dead extension instructions from `prompts/editor_common.md`, and skipped copying `context/pi/` extension docs when no extensions are present — cutting `/learn` token usage by ~60% and eliminating training budget burnouts across `study-v1` and `study-v2`.
- Improved the `/learn model` interactive picker to decode Kitty CSI-u keys and bracketed pastes, check typed filter text before keybindings, display the user's active Pi keybindings, and check provider sign-in (`hasConfiguredAuth`) for both worker (including session-model mode) and improver before starting a job.
- Fixed active-model resolution when a model ID itself contains a slash (e.g. OpenRouter or custom gateways) so the provider prefix is preserved.
- Removed hardcoded personal inference-provider defaults from benchmark and driver scripts (`review/bench.ts`, `review/drive-learn.mjs`, `review/unattended.ts`), reading `--model`, `PI_AUTOTUNE_MODEL`, or the user's configured Pi model instead.

### Fixed
- Added `--unshare-pid` to the Linux `bubblewrap` sandbox (`src/sandbox.ts`) so detached/new-process-group grandchildren (such as runaway scripts spawned by shell commands) are automatically reaped by the kernel when a sandboxed run exits or aborts.
- Resolved symlinked default `pi` binary paths via `realpathSync` in `research/evaluate.ts` so symlinked frozen worktrees do not break inside `bwrap`.

## [0.1.1] - 2026-12-26

### Changed
- Automated npm releases via GitHub Actions Trusted Publishing (OIDC) on `v*` tags.

## [0.1.0] - 2026-12-26

First public release of `pi-autotune`.

### Added
- `/learn` command: learns from the current Pi session in the background, shows the diff and rollout evidence, and asks once before modifying your Pi config.
- `/learn undo`, `/learn stop`, `/learn model`, and `/learn <task-folder>...` commands.
- Starting-state capture on session start (with reconstruction for older sessions) so replays start from the original workspace state.
- Three improver editors (invariant workflow rules, domain rules, and Pi TypeScript extensions), composer with rollout-evidence citations, and consolidator.
- Editable Pi harness surface: managed `APPEND_SYSTEM.md` block, skills with bundled scripts, slash-command prompt templates (`prompts/<name>.md`), allowlisted runtime settings (`settings.overlay.json`), and Pi extensions (`extensions/<name>.ts`).
- Offline canary testing for generated extensions (`.check.json` with `rollout_evidence` checks) executed in real Pi inside Linux `bubblewrap` before any model runs are spent.
- Linux `bubblewrap` sandboxing for worker and editor runs, plus a live RPC loop guard (`LoopGuard`) that steers or aborts repeating editor calls.
- Persistent experience library with reuse provenance, evidence-based revision, and retirement.
- Task-level recursion (`--k`, `--mode parallel|sequential` with anonymized selector) and multi-run probes (`--probes`).
- Held-out evaluation (`--verify <dir>`, `--runs`, `--yes`) with alternating arms, permutation tests, and library ablation.
- Turn-by-turn RPC session replay for multi-turn sessions and a local concurrency proxy capping in-flight requests per provider.
