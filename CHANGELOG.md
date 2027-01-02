# Changelog

All notable user-facing changes to `pi-autoharness` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Benchmark notes and round-by-round experiment logs live in [review/REVIEW.md](review/REVIEW.md) and [review/PROGRESS.md](review/PROGRESS.md).

## [0.8.0] - 2027-01-02

### Added
- **Oh My Pi (`omp`) native compatibility (`src/tui.ts`, `src/runtime.ts`, `src/pi.ts`, `src/agentdir.ts`, `src/index.ts`, `src/retrieve.ts`, `src/extcheck.ts`, `src/canary.ts`, `src/subagent-runner.ts`):**
  - Replaced `@earendil-works/pi-tui` runtime imports with zero-dependency terminal helpers (`src/tui.ts`) so `src/index.ts` loads cleanly in both upstream Pi and `omp`.
  - Added `omp` CLI/RPC flags, `session_settled`/`agent_end` lifecycle support, `models.yml` limiter routing, isolated `agent.db` mounting, `skill://` read tracking, `autoharness_task` subagent tool fallback (never clobbering `omp`'s built-in `task`), and `omp` offline extension canary support.
  - Added cache-friendly `before_agent_start` `{ message }` injection on `omp` plus an `omp` probe bridge (`zz-autoharness-omp-probe.ts` with native `skill://<name>` URIs) for train/serve parity.
- **Installed-environment & tool awareness (`src/runtime.ts`, `src/engine.ts`, `prompts/editor_common.md`):**
  - Surfaces active built-in tools and `omp` `# Tool Commands` (`lsp`, `debug`, `ast_edit`, custom user extension tools, and MCP tools via `omp render-system -p`), local extensions, configured MCP servers, prompt templates, rules, subagents, and existing skill descriptions in `context/installed/README.md` so `/learn` leverages installed capabilities instead of duplicating them.
- **Scoped library custom-tool dispatch & stream repetition guards (`src/libext.ts`, `src/events.ts`, `src/pi.ts`):**
  - Scoped library extensions can now register and activate custom tools per matching prompt (never overwriting built-in or user tools) and deactivate them on unrelated prompts.
  - Added live single-turn thinking/text repetition loop detection (`detectStreamRepetition`) and `RAW_TOOL_LEAK` recovery for open-weight models.

### Fixed
- **Cross-domain retrieval precision & unsupported-skill cleanup (`src/retrieve.ts`):**
  - Prevents weak off-domain bystanders from bleeding into a prompt clearly owned by an experience-only `#1` match or missing domain/component anchors.
  - Classifies `unsupported`/`never exercised` components accurately in `parseExperienceForLive()`, strips dangling trigger lines pointing to dropped unsupported skills, and surfaces bundled `skills/<name>/scripts/*` paths for supported skills.
- **Deterministic script guidance (`prompts/propose_dom.md`):** Encourages bundling small stdlib helper scripts for byte-level recovery/decoding rather than prose-only hex/transform steps.
- **Docs & benchmarks (`README.md`, `docs/BENCHMARKS.md`, `AGENTS.md`, `CONTRIBUTING.md`):** Added 4-task paired Terminal-Bench 2.0 study results, HD demo video, and unified root `AGENTS.md` development/release rules.

## [0.7.0] - 2027-01-01

### Added
- **Native macOS sandboxing via `sandbox-exec` (Seatbelt) (`src/sandbox.ts`, `src/pi.ts`, `src/extcheck.ts`, `src/tasks.ts`):** `/learn` now runs sandboxed out of the box on macOS with zero extra dependencies — restricting writes to the scratch workspace, blocking reads/writes on hidden paths (original repo, graders, sessions, library), isolating `TMPDIR`/`XDG_CACHE_HOME` per run, and enforcing loopback-only networking for offline extension canaries.
- **macOS Apple Silicon CI matrix (`.github/workflows/ci.yml`):** Added `macos-latest` alongside `ubuntu-latest` running the full `AUTOHARNESS_REQUIRE_SANDBOX=1 npm test` suite.

### Fixed
- **macOS read-only directory cleanup (`src/util.ts`):** `rmrf()` now handles macOS's `ENOTEMPTY` error on `chmod a-w` directories by running `makeWritable()` before retrying `rmSync`.

### Changed
- Added the comparison table to [README.md](README.md) and updated [docs/learn-flow.svg](docs/learn-flow.svg) for `pi-autoharness`.

## [0.6.0] - 2027-01-01

### Changed
- **Renamed package from `pi-autotune` to `pi-autoharness`:** Updated npm package name, repository metadata, runtime state/cache directories (`~/.pi/agent/pi-autoharness/`, `~/.cache/pi-autoharness/`), prompt section keys (`pi-autoharness-library`), environment variables (`AUTOHARNESS_*`), and docs; moved internal dev workflow to [CONTRIBUTING.md](CONTRIBUTING.md).
- **Backward-compatible migration for existing `pi-autotune` users:** Automatically copies legacy `~/.pi/agent/pi-autotune/` state into `~/.pi/agent/pi-autoharness/` on first start if the new directory does not exist yet, recognizes legacy `<!-- pi-autotune:begin/end -->` markers and `pi-autotune-injected` session entries, masks both old and new state/cache directories inside `bubblewrap` sandboxes, and accepts legacy `AUTOTUNE_ALLOW_UNSANDBOXED` / `AUTOTUNE_REQUIRE_SANDBOX` env vars as fallbacks.

## [0.5.0] - 2027-01-01

### Added
- **Scoped library extension dispatch (`src/libext.ts`, `src/retrieve.ts`, `src/index.ts`):** When `enableExtensions: true` is configured, matched Experience Library `extensions/*.ts` files now load and dispatch per prompt (with a Pi `jiti` loader fallback for package imports) while unrelated prompts remain untouched.
- **Evidence-filtered live retrieval (`src/retrieve.ts`):** Live retrieval now filters out components marked unsupported by reflection, surfaces verified lessons alongside matched skill paths, and mirrors retrieved skills and lessons into `forceSystemPrompt` when sibling Pi extensions override the system prompt.
- **Auto-trigger repair & reflector ID resolution (`src/surface.ts`, `src/engine.ts`):** Automatically appends missing skill trigger lines from frontmatter descriptions before validator rejection, writes `context/record/adoption.json` so reflectors can resolve anonymous selector IDs, logs parallel `k > 1` composition diversity (`treeDiversity`), and enforces structured grader-verdict leak tripwires on context trees and `EXPERIENCE.md`.
- **Full-fidelity selection rendering & rollout observation floor (`src/render.ts`, `src/events.ts`):** Raised editor observation truncation from `2,000` to `12,000` chars (`24,000` on parse) with explicit render-truncation markers, raised selection diff rendering to `250,000` chars with a navigation header and final-response fallback for non-diff tasks, and added clean-probe rescue to `k = 1` blind selection.
- **Dated external benchmark results (`docs/BENCHMARKS.md`):** Added reproducible Terminal-Bench 2.0 via Harbor benchmark reports covering gains, losses, and caveats.

### Fixed
- **Friendly `/learn` message on empty sessions (`src/index.ts`):** Running `/learn` in a brand-new session before its `.jsonl` file is flushed now shows `"Nothing to learn yet: give pi a task first, then /learn."` instead of a raw `ENOENT` error.
- **Windows drive-path false positive in validator (`src/surface.ts`):** Escaped string sequences such as `print("passed:\n")` are no longer misclassified as Windows `d:\...` absolute paths.
- **Linux `bubblewrap` compatibility & sandbox hardening (`src/sandbox.ts`, `src/engine.ts`):** Added workspace bind-mounts, `bwrap 0.9` overlay fallback, dangling-symlink handling, original repo-root masking, live in-flight output/total token enforcement, read-only blind selector tools, and exclusion of `.check.json` canary fixtures from reflector edit attribution.

## [0.4.10] - 2026-12-30

### Fixed
- **Preserve short domain-prompt disambiguation in `retrieveForPrompt()` (`src/retrieve.ts`):** Allow 1-token prompt matches when workspace context disambiguates them as long as the single prompt token clears `minLexical * 0.45` (fixing `harness2-auto-retrieve.test.ts` short-prompt disambiguation while still blocking low-IDF boilerplate matches).

## [0.4.9] - 2026-12-30

### Fixed
- **Prevent archive deletion & unrelated merges in `Library` (`src/library.ts`):**
  - `retire()` now returns early if the entry is missing and suffixes existing archive names (`<entry>.v2`, ...) instead of calling `rmrf()` on prior archives.
  - `findOverlaps()` stops scanning once `a` is retired (`if (retired.e === a.e) break;`) so one entry cannot be retired twice, and excludes shared always-on filenames (`GUARDRAILS.md`, `TOOL_GUIDANCE.md`, `MEMORY.md`, `APPEND_SYSTEM.md`) from triggering 0%-content-overlap merges.
  - `consolidateOverlaps()` merges `GUARDRAILS.md` and `TOOL_GUIDANCE.md` line-by-line just like `MEMORY.md` instead of dropping the retired entry's lines.
- **Tighter retrieval precision & guidance priority (`src/retrieve.ts`, `src/config.ts`):**
  - Put `APPEND_SYSTEM.md` first in `GUIDANCE_ORDER` and raised default `autoRetrieveMaxChars` from `1800` to `4000` so skill triggers are not truncated first.
  - Required prompt-level token overlap (`pMatch.matchedTokens >= 2` or single rare token) instead of letting workspace filenames trigger unrelated lessons.
- **Approval report transparency & UTF-8 chunk safety (`src/index.ts`, `src/util.ts`, `README.md`):**
  - `buildReport()` now previews staged component contents (`<details>`) before approval.
  - `runProc()` uses `StringDecoder("utf8")` for `stdout`/`stderr`/settle streams so multi-byte UTF-8 characters split across chunks do not corrupt.
  - Added a network-replay safety note to `README.md`.

## [0.4.8] - 2026-12-30

### Fixed
- **Progress widget bar alignment (`src/widget.ts`, `test/unit.test.ts`):** Replaced skewed `▰`/`▱` parallelograms and the blinking `frame % 6` shimmer with aligned `■`/`□` squares and a steady `accent` color on the active step.

## [0.4.7] - 2026-12-30

### Fixed
- **Retry reflector on raw `<tool_call>` text leak (`src/engine.ts`):** When a local model emits `<tool_call>` / `<function=` XML as plain assistant text instead of a structured tool call and leaves `EXPERIENCE.md` and `<edits>` empty, `reflect()` now retries once automatically.

## [0.4.6] - 2026-12-30

### Fixed
- **Fix race in `run slots` test (`test/engine.test.ts`):** Replace the shared read-modify-write `inflight` counter file with per-PID marker files so concurrent test processes cannot race on the counter.

## [0.4.5] - 2026-12-30

### Added
- **Planned / configurable reflector budgets (`src/config.ts`, `src/engine.ts`):** Added `reflectMaxTurns` and `reflectMaxTokens` config options, with dynamic default scaling based on the number of reused library entries (`REFLECT_MAX_TURNS = 30`..`45`, `REFLECT_MAX_TOKENS = 2_000_000`..`4_000_000`, bounded by `learnMaxTokens`).

## [0.4.4] - 2026-12-30

### Fixed
- **Extract clean domain slug in `domainOf()` (`src/library.ts`):** Prefer the backticked label or strip trailing parenthetical/dash notes on the `## Domain` line so entries with explanatory notes group under their actual domain (e.g. `spec-conformance`) in `INDEX.md` instead of slugifying the entire sentence.

## [0.4.3] - 2026-12-30

### Fixed
- **Preserve `runProc().code === null` on settle kill (`src/util.ts`, `src/pi.ts`):** Expose `settled` on `ProcResult` so `runProc()` keeps `code: null` when killed by its settle watcher while `runPi()` normalizes `rc` to `0` on settled non-timeout exits.

## [0.4.2] - 2026-12-30

### Changed
- **Repo-local dev skill (`.agents/skills/pi-autotune-dev/SKILL.md`):** Added the unattended interactive `/learn` dogfooding loop (paper check → autonomous prompt generation → `pi` baseline → `/learn` → candidate verification or root-cause fix → infinite loop). Not shipped in the npm package.

## [0.4.1] - 2026-12-30

### Fixed
- **Reflector turn budget (`src/engine.ts`):** Gave `reflect()` its own `REFLECT_MAX_TURNS = 30` (`reflectTurnCap()`) instead of sharing the 15-turn `editorTurnCap()`, preventing the experience reflector from aborting mid-run while reading rollouts, and logged early `budgetExceeded` / `timeout` stops.
- **Clean-shutdown `rc: null` false-unusable runs (`src/pi.ts`, `src/util.ts`):** Normalized `code: null` to `0` when `runPiRpc()` (`cleanShutdown` after `turnIdx >= turns.length`) or `runProc()` (`settleKilled` after `agent_settled` / `agent_end`) kills a lingering `pi` process after it has already finished cleanly without a timeout, abort, or budget hit.

## [0.4.0] - 2026-12-30

### Added
- **Component edit feedback loop (`src/library.ts`, `src/engine.ts`):** Aggregates persisted Reflector `<edits>` verdicts (`helped`, `hurt`, `no observed effect`, `confounded`) into a `## Component edit track record` section in `INDEX.md` and exports per-task observations to `EDITS.md` (with leave-one-out exclusion) for editors, `/adapt`, and reflectors.
- **Harness-blind Final Selection guard at `k = 1` (`src/engine.ts`, `src/config.ts`):** Adds `finalSelectAtK1` (`"novel"` default, `"always"`, or `"off"`) so novel merged `final1` harnesses that survive `F10` are blindly checked against the unmodified base deliverable before adoption. Also exposes `--final-select-k1` and `--enable-extensions` in `research/eval_harness2.ts`.
- **Dedicated `C2` (`GUARDRAILS.md`) and `C4` (`TOOL_GUIDANCE.md`) surfaces (`src/surface.ts`, `src/agentdir.ts`, `src/install.ts`):** Splits operational and shape invariants (`GUARDRAILS.md`) and tool constraints and recovery rules (`TOOL_GUIDANCE.md`) out of `APPEND_SYSTEM.md` under the shared `alwaysOnMax` budget, so `inv` and `dom` edits collide less often and `<edits>` attribution is clearer.
- **Adaptive recursion budgets (`src/adaptive.ts`, `src/engine.ts`, `src/config.ts`):** Opt-in `adaptiveBudget` (Paper Appendix F & G) fast-exits verified clean low-turn reference runs (`k = 0`, requiring `>= 4` tool calls and a shell check) and escalates struggling runs (budget cutoffs, empty deliverables, repeated errors, or high turn/output pressure) to parallel `k = 2`. Added `--adaptive` to `research/eval_harness2.ts` (52% fewer tokens on the mixed suite vs. fixed `k = 2`, while keeping automatic `+91.3 pts` escalation on `b37`).
- **Scalable library retrieval, upkeep, and CLI (`src/library.ts`, `src/engine.ts`, `src/args.ts`, `src/index.ts`):**
  - Task-conditioned TF-IDF + track-record retrieval (`Library.retrieve()`, `libraryMaxExport` default `8`) mounts only the top-K relevant entries while keeping the full catalog in `INDEX.md`.
  - Evidence-driven auto-pruning (`Library.prune()`) and same-domain overlap consolidation (`Library.consolidateOverlaps()`, `Library.upkeep()`) retire repeatedly dropped/hurt or duplicated entries into `_archive/` while keeping unique helper scripts, `MEMORY.md` facts, and provenance history (`libraryAutoUpkeep` default `true`).
  - Added `/learn library` (`list`, `prune`, `retire <entry>`) for inspecting and maintaining the Experience Library from Pi.
- **Automatic per-prompt library retrieval (`src/retrieve.ts`, `src/index.ts`, `src/config.ts`):** Hooks Pi's `before_agent_start` event to retrieve matching Experience Library entries for the current prompt and repo (TF-IDF lexical match with strict relevance thresholds and net-hurt filtering). Matching entries mount their `SKILL.md` skills natively into `systemPromptOptions.skills` and inject concise guidance into `systemPromptOptions.sections["pi-autotune-library"]` for that run only (shown in the footer as `library: ...`); unrelated prompts receive zero injection. Configurable via `autoRetrieve`, `autoRetrieveMax`, `autoRetrieveMinScore`, and `autoRetrieveMaxChars`.
- **Multi-turn session benchmarks and RPC `fork` branching (`src/pi.ts`, `src/tasks.ts`, `src/engine.ts`):**
  - Added multi-turn folder task loading (`turns` and `session` in `task.json`, mounting recorded `session.jsonl` as `original-session.md`) and Pi RPC session branching (`get_fork_messages` → `fork` on an isolated scratch copy via `forkSession`).
  - Added 3-way validated 3-turn benchmark `review/bench/b40-multiturn-api-evolution` (`14` checks).

### Changed
- Switched `/learn` from writing static global rules into `~/.pi/agent/APPEND_SYSTEM.md` to staging Experience Library updates and saving them only after user approval (`commitLibrary` / `undoLibrary` in `src/install.ts`, with no `/reload` required).
- Rewrote [README.md](README.md) with a plain-English walkthrough focused on `/learn` and automatic per-prompt retrieval.

### Removed
- Removed the `/solve` and `/adapt` slash commands from the Pi extension UI (`src/index.ts`, `src/args.ts`), leaving `/learn` as the sole user-facing command. `Job.solveTask` and `Job.adaptTask` remain in `src/engine.ts` for `research/eval_harness2.ts`.

## [0.3.0] - 2026-12-30

### Added
- **Full Harness² (`arXiv:2610.14224v1`) editable harness surfaces (`C1`–`C8`):**
  - **C3 (`MEMORY.md`):** Durable domain memory persisted across tasks in a domain and mounted inside the managed always-on block (`src/surface.ts`, `src/agentdir.ts`, `src/install.ts`).
  - **C5 (`sub_agents/<name>/AGENT.md` + `src/subagent-runner.ts`):** Declarative read-only subagents running in their own Pi SDK context (`ctx.model`, isolated `DefaultResourceLoader`) via an auto-mounted `task` tool.
  - **C7 (`scripts/<file>`):** Standalone deterministic helper scripts alongside skill-bundled `skills/<name>/scripts/**`, with shebang and syntax validation.
  - `.placeholder` discovery stubs so editors can see all supported harness surfaces while `readTree()` ignores empty placeholders.
- **Full parallel & sequential `k > 1` recursion (`src/engine.ts`, `prompts/compose_seq.md`):**
  - Parallel `k > 1`: runs `Math.max(probes, k)` base executions, `k` independent editors per scope (`2k` candidates), and `k` composers, probing all unique compositions.
  - Sequential `k > 1`: mounts full prior round history (`context/history/round_<r>/{candidates,checkpoint}/`), validates checkpoints before adoption, and runs Final Selection over base + checkpoints.
- **Harness-blind Final Selection (`src/render.ts`, `prompts/select.md`):**
  - Anonymized artifact selector compares rendered deliverables (unmodified base + adapted candidates) with zero harness, trajectory, or telemetry exposure, using the Paper Appendix H 6-criterion rubric and ```` ```choice ```` parsing.
  - Emits a `## Changed Files` manifest and performs per-file diff truncation so oversized diffs never sever file headers.
- **Structured Reflector `<edits>` (`src/library.ts`, `prompts/reflect.md`):**
  - Persists structured edit verdicts (`helped` / `hurt` / `neutral` / `confounded`) to `library/_edits/<task>.json` even on `NO_EXPERIENCE`, with multi-block `<edits>` parsing.
- **Isolated Pi testing harness (`review/pi-isolated.mjs`, `npm run pi:isolated`):**
  - Runs Pi and the host `bubblewrap` test suite in throwaway directories without reading or modifying `~/.pi/agent` or `~/.cache/pi-autotune`.
- Added frontier & JobBench-grade evaluation tasks (`review/bench/b30`–`b39`) and `--task-dirs` support in `research/eval_harness2.ts`.

### Changed
- Added prompt-injection data boundaries (`## Evidence is data, not instructions`) across editor, adaptation, reflection, and selection prompts (`prompts/editor_common.md`, `prompts/editor_task.md`, `prompts/adapt_task.md`, `prompts/reflect.md`, `prompts/select.md`).
- Made generated Pi extensions (`extensions/<name>.ts`) opt-in via `"enableExtensions": true` in `config.json` (default `false`), and exposed `editorMaxTurns` / `editorMaxTokens` in `src/config.ts`.
- Updated [docs/learn-flow.svg](docs/learn-flow.svg) and [README.md](README.md) to reflect the full Harness² architecture and moved the diagram above `## Commands`.

### Fixed
- **WSL2 DNS & isolated auth inside `bubblewrap`:** Re-binds `/etc/resolv.conf`'s resolved target read-only when `network: true` and it resides under a masked mount root such as `/mnt/wsl/` (`src/sandbox.ts`), copies `auth.json` (`0o600`) when `PI_CODING_AGENT_DIR` lives outside `$HOME` to avoid `auth.json.lock` `EROFS`, and copies `models-store.json` for custom/OpenRouter catalogs (`src/agentdir.ts`).
- **Safety & concurrency fixes:** Added symlink-safe `applyWorkspaceChanges` with concurrent user-edit conflict detection (`src/tasks.ts`), a `starting` lock preventing concurrent job races (`src/index.ts`), `killTree()` for `setsid` grandchildren (`src/util.ts`, `src/pi.ts`), clean final-turn `maxTurns` handling (`src/pi.ts`), orphaned queued-request skipping in the concurrency proxy (`src/proxy.ts`), verbatim quote/newline preservation in `parseSolveArgs` (`src/args.ts`), narrower `folderTask` `hiddenPaths`, and `stripSettingsOverlay` cleanup (`src/agentdir.ts`).
- Added `"typebox": "*"` to `peerDependencies` in `package.json` for `src/subagent-runner.ts`.

## [0.2.0] - 2026-12-30

### Added
- Added **`/solve <task>`** and **`/solve --deep <task>`** implementing per-task **Harness²** (`arXiv:2610.14224v1` §§2.2–2.3): runs a reference execution, dual scoped invariant (`inv`) and domain (`dom`) editors grounded in verified workspace facts, candidate probes, budget-aware composition, automatic mechanical fallback (`F10`), and Experience Library updates. Shows the unified diff and asks once before applying changes to your folder.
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
- Simplified `/learn`'s proposal stage from three editors (`inv`, `dom`, `mech`) to a single unified, bounded editor (`SCOPES = ["inv"]`, `EDITOR_MAX_TURNS = 15`, `EDITOR_MAX_TOKENS = 1_000_000`, `commitNudge.afterCalls = 8`), trimmed dead extension instructions from `prompts/editor_common.md`, and skipped copying `context/pi/` extension docs when no extensions are present. This cut `/learn` token usage by ~60% and eliminated training budget burnouts across `study-v1` and `study-v2`.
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
