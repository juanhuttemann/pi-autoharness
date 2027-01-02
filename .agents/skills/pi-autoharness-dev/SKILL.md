---
name: pi-autoharness-dev
description: Repo-local development skill for hardening and benchmarking pi-autoharness via external Harbor suites, targeted local /learn repros, and frozen research/evaluate.ts studies. Use only when developing or evaluating pi-autoharness itself (never shipped to end users).
---

# pi-autoharness-dev (Development-Only Skill)

> **DEVELOPMENT ONLY:** This skill is for developing, debugging, and validating `pi-autoharness` itself. It is **not** shipped in the npm package (`package.json` `"files"` excludes `.agents/`) and is **not** for end users.

## 1. Battle-Tested External Benchmark Loop (Primary Validation & Hardening)

Synthetic self-written tasks saturate quickly and miss real-world friction (older `bubblewrap` versions, dangling symlinks in real toolchains, absolute container paths, sibling Pi extensions overriding `systemPrompt`). Use a real external benchmark suite — **strictly outside this repository** (e.g. `~/pi-autoharness-bench/` using [Harbor](https://github.com/harbor-framework/harbor) + rootless Podman/Docker against `terminal-bench@2.0`) — as the primary signal for whether `pi-autoharness` actually improves real task outcomes.

### Protocol

1. **Keep the repo clean:** All Harbor adapters, task lists, container drivers, learned test arms, and job logs live strictly outside this repo and are never shipped in `src/` or npm.
2. **Choose calibrated model × task tiers:** Pair tasks where the base worker sits in a productive ~40–75% pass-rate window (avoid 95%+ ceiling tasks where there is no room to improve):
   - **Mid-tier worker** on easy/medium real tasks (e.g. an open-weight model that respects `<skills>` and tool instructions).
   - **Strong worker** on genuinely hard CPU tasks (compilers, emulators, numerical/statistical algorithms, binary/ELF analysis, legacy native builds).
3. **Run paired A/B with strict Harness² grader isolation:**
   - **Arm A (Base):** Stock Harbor `pi` agent on the selected tasks (`k >= 2` samples per task, fixed `max_turns` and `reasoning_effort`).
   - **Grader-blind `/learn`:** On failed base tasks, run `Job.trainTask()` inside fresh copies of the task containers (`--cap-add=SYS_ADMIN --cap-add=NET_ADMIN --security-opt seccomp=unconfined` for `bwrap`, `PODMAN_COMPOSE_WARNING_LOGS=false`) with **no `/tests/` mounted and `task.check` stripped**. Commit only to an isolated per-task Experience Library (`agent/pi-autoharness/library/`, zero static global overlays).
   - **Arm B (Post-`/learn`):** Run Harbor's `pi` subclass with the isolated `agent/pi-autoharness/library/` and `pi-autoharness` loaded from this checkout (`src/index.ts`), using identical model, turn cap, thinking level, and `k`.
4. **Always verify wire-level delivery (never trust session logs alone):**
   - Check Turn-1 provider input token counts and `SKILL.md`/script read calls on matching tasks (Pi's session transcript can record structured `sections` even if a sibling extension like Harbor's `max-turns.ts` set `forceSystemPrompt` and superseded them on the wire).
   - Confirm unrelated tasks receive **0** injected entries and **0** prompt bloat.
5. **Diagnose, fix, test, push:**
   - Check [`research/references/paper-method.md`](../../../research/references/paper-method.md) and Harness² ([arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)) before diagnosing behavior.
   - Fix every real bug, sandbox/OS edge case, prompt/validator friction, or retrieval/injection misfire in `src/` or `prompts/` with focused regression tests (including wire-level tests alongside sibling extensions).
   - Verify `npm run typecheck && AUTOHARNESS_REQUIRE_SANDBOX=1 npm test` (0 failures, 0 skips — run on an idle CPU so `test/extcheck.test.ts`'s parallel `bwrap` Pi canaries do not time out under container CPU contention).
   - Commit (plain messages, no AI trailers; honor `.githooks/commit-msg`), push verified fixes to `origin`, and proactively cut a tagged npm release (`CHANGELOG.md` + `npm version patch|minor --no-git-tag-version` + annotated `v<version>` tag + `git push --follow-tags`) whenever bug fixes or benchmark-validated gains land.
6. **Publish honest, dated, versioned results:**
   - Whenever a clean benchmark pass completes, update `docs/BENCHMARKS.md` with the date, `pi-autoharness` version + git commit SHA, suite name, models, exact per-task **gains and losses**, pass rate change, p-value, average steps, tool errors, cost, and the reproducible Harbor command (in plain English).

## 2. Fast Local Targeted Dogfooding (Inner Repro & Surface Loop)

Use fast local `pi` or `omp` runs under `/var/tmp/pi-autoharness-dogfood/` for **2-minute targeted repros and surface coverage** rather than generic toy tasks. Treat every dogfood run as an active **fix → test → re-verify → commit → push** loop — never stop after reporting a first-pass bug or `0/N` result when the root cause is clear and fixable:

- **Isolated setup:** Put all scratch repos, isolated agent dirs (`PI_CODING_AGENT_DIR`, `PI_AGENT_DIR`), and caches (`XDG_CACHE_HOME`) under `/var/tmp/pi-autoharness-dogfood/cN/` so Linux `bubblewrap` overlayfs works cleanly and live `~/.pi/agent`, `~/.omp/agent`, and `~/.cache/pi-autoharness` are never touched. Copy only `~/.pi/agent/auth.json` (+ `models.json` if present) for `pi`, or `~/.omp/agent/agent.db*` for `omp`.
- **Live post-`/learn` verification gotcha:** When testing live auto-retrieval (`pi -e ./src/index.ts` or `omp -e ./src/index.ts`), spawn the binary directly **without** `AUTOHARNESS_CHILD=1` (do not use `runPi()`, which intentionally sets `AUTOHARNESS_CHILD=1` so `/learn`'s child probes stay inert).
- **Oh My Pi (`omp`) specifics:** Verify `src/index.ts` loads cleanly in `omp` (no `@earendil-works/pi-tui` imports), `formatPromptInjectionBlock()` delivers exact file paths without triggering `omp`'s `skill://<name>` URL lookup errors, `agent_end` flushes `liveUses`, `subagent-runner.ts` avoids clobbering `omp`'s built-in `task` tool, and `configHash()` ignores `omp`'s `agent.db*`, `models.db*`, and `codex-client-version.json` caches.
- **What to target:**
  - Specific Harness² surfaces (`extensions/*.ts` + `.check.json` canary — both hook-only and custom-tool `pi.registerTool` + `pi.exec` extensions, `sub_agents/<name>/AGENT.md`, `skills/<name>/SKILL.md` + `scripts/`, standalone `scripts/`, `prompts/<name>.md`, `settings.overlay.json`).
  - **Sibling-extension wire checks:** Always test live `before_agent_start` retrieval with a CLI `--extension` that returns `{ systemPrompt }` (mimicking Harbor's `max-turns.ts` and real user setups) against a local mock OpenAI server to assert the actual wire payload contains both extensions' contributions AND that scoped library custom tools appear in wire `tools` on matching prompts while staying completely absent (`0` bloat) on unrelated prompts.
  - **Smaller open-weight worker failure modes:** Models like `google/gemma-4-26b-a4b-it` can enter single-turn `thinking_delta`/`text_delta` repetition loops or leak native raw tool-call markup (`<tool_call|>`, `<|call:`, `<|"|>`). Verify `detectStreamRepetition` aborts runaway streams in seconds (instead of waiting for `workerTimeoutSec`), `parseEvents` surfaces `unfinishedStream` as `[WORKER_ERROR]` without raw chain-of-thought leaks, and `RAW_TOOL_LEAK` catches leaked tool tokens.
  - **Chained `/learn` & library lifecycle:** Run Task 2 live with Task 1's auto-retrieved entry active, then `/learn` on Task 2 to verify bare-vs-injected attribution, revision, retirement, and adaptive `fast_exit`.
  - **Retrieval precision:** Test `retrieveForPrompt()` with realistic full-length matching and unrelated prompts as the library grows past 10+ entries, checking both `0` false positives on unrelated prompts and zero weak-bystander bleed onto dominant `#1` matches.
- **Runner recipe:** Capture workspace start with `captureStart()` (`src/snapshot.ts`), run a bounded baseline (`timeout 180 pi -p --mode json --no-extensions ...`), invoke `Job.trainTask()` (`src/engine.ts`) with an explicit `Limiter` + `routes` + `hiddenPaths` masking offline checks under `/var/tmp/pi-autoharness-dogfood/_graders/`, commit staged library updates via `commitLibrary()`, and verify both same-task and unseen-task behavior.

### Dogfooding Frontiers (Skip Saturated, Pick Open, Update When Done)

Do **not** repeat saturated local scenarios unless debugging a regression (they are already covered by `npm test`). Pick the next open frontier (or a fresh external Harbor `terminal-bench@2.0` task), and move it to **Saturated** when proven end-to-end:

- **Saturated (already verified live + regression-tested):**
  - `omp` `before_agent_start` `{ message }` delivery + `OMP_PROBE_BRIDGE_FILE` parity (SQLite WAL XOR recovery + unseen transfer).
  - Cross-domain retrieval selectivity & `#1` dominance gating (binary protocol framing vs. WAL).
  - `omp` hook-only library extension (`extensions/*.ts` + offline `.check.json` canary) on multi-file Python concurrency/locking.
  - Multi-entry library cross-task revision & 7/7 selectivity matrix (HTTP daemon bugs).
  - Pre-installed user extension tool discovery (`omp render-system -p` `# Tool Commands`) & zero user-config mutation.
  - Dynamic library custom tools (`pi.registerTool` + `pi.exec`) on `omp`: canary verification, active-tool surfacing in `<pi-autoharness-library>` + `renderOmpProbeMessage()` parity, live 0/4 -> 4/4 train + unseen transfer gain, multi-turn deactivation, and `0` tool bloat on unrelated prompts.
  - Library-authored subagents (`sub_agents/<name>/AGENT.md`) on `omp`: load-time safe `autoharness_task` registration alongside `omp`'s built-in `task`, live serve + probe parity (`createLiveSubagentTool` with `toolNames: ["read","grep","glob"]`), bash-command delivery hint, live unseen transfer with 0 errors and fewer main-agent calls, and `0` bloat on unrelated prompts.
  - Real stdio MCP server coexistence on `omp` + `pi`: `parseOmpRenderSystem` captures `## MCP Tool Commands` with `(MCP tool "...")` annotations, `discoverPiMcpTools` queries `pi mcp list --json` when `mcp.json` is configured, sandboxed `/learn` probes execute real local stdio MCP tools on both runtimes with zero user `mcp.json` mutation (`configHash` unchanged).
  - `omp` native code tools (`ast_edit`, `lsp`, `debug`) on multi-file repos: `/learn` discovered `ast_edit` via `installed/README.md`, adopted `TOOL_GUIDANCE.md` (`ast_edit --help`, `resolve "<reason>"`) with zero shell hacks, and cut unseen multi-file codemod calls 18 -> 7 (errors 3 -> 0, `usedAstEdit` false -> true) with `0` bloat on unrelated prompts.
  - Large library scale & lifecycle (25 entries): fixed high-IDF single-word & short-prompt anchor-gate bypass (`25/25` top-1 recall, `0/25` secondary bleed, `0/10` false positives at ~11 ms/query), verified `omp` session JSONL `pi-autoharness-injected` attribution via `readSession()`, retirement, failed-reuse suppression, overlap consolidation, and live adaptive `fast_exit` (`k=0`, `$0.0042`).
  - Cross-runtime portability (`/learn` on `pi` -> live serve on `omp`, and `/learn` on `omp` -> live serve on `pi`): verified bidirectional live transfer + shared-library wire test across skills, bundled scripts, custom tools, subagents (`task` on `pi`, `autoharness_task` on `omp`), `liveUses` telemetry, and `0` bloat on unrelated prompts.
- **Open frontiers (prioritize next):**
  - [ ] **External Harbor `terminal-bench@2.0` A/B on `omp`:** paired Base vs. Post-`/learn` across non-repeating real tasks, published to `docs/BENCHMARKS.md`.

## 3. Formal Offline Autoresearch Studies

For formal benchmark evaluation and statistical gating, follow [`research/PROGRAM.md`](../../../research/PROGRAM.md) in full. It overrides any older notes in `ROADMAP.md` or `review/REVIEW.md`.

## Non-negotiable rules

1. **Proactive closed-loop execution & shipping.** Never stall after finding a bug or running a first diagnostic pass: diagnose → fix → add regression test → verify `npm run typecheck && AUTOHARNESS_REQUIRE_SANDBOX=1 npm test` (0 failures, 0 skips) → re-run dogfood verification → commit → push. If another session has uncommitted edits on `main`, work in an isolated git worktree/branch, commit and push that branch proactively, and merge into `main` once `main` is clean. For formal Section 3 autoresearch studies, work on local research branches (`autoresearch/<TAG>-foundation` for Phase 0, `autoresearch/<TAG>` for experiments). On `main`, whenever bug fixes are verified or benchmarked gains are confirmed, proactively update `CHANGELOG.md`, bump `package.json` / `package-lock.json` (`patch` for fixes, `minor` for new features/gains), commit, create the annotated `v<version>` tag, run `git push origin main --follow-tags` so `.github/workflows/publish.yml` publishes to npm automatically, and verify both `gh run list --workflow publish.yml --limit 3` (green) and `npm view pi-autoharness version` (new version live on npmjs / `pi.dev/packages`).
2. **Never touch live Pi config.** Always isolate `PI_CODING_AGENT_DIR`, `PI_AGENT_DIR`, and `XDG_CACHE_HOME` in private directories.
3. **Never hardcode personal providers/models** into `src/`, `prompts/`, `review/`, or `research/`. Pass `--worker` and `--improver` explicitly per study.
4. **Never commit external benchmark harnesses/datasets** into `src/` or the published npm package.
5. **No score enters `/learn`.** Strip `task.check` and never mount verifier `/tests/` during training; nothing learned from graders may enter `src/` or `prompts/`.
6. **Evaluate Section 3 studies only through `research/evaluate.ts`** (frozen evaluator worktree after Phase 0.10), keeping or resetting strictly by Section 6 of `research/PROGRAM.md`.
7. **Run `npm run typecheck && AUTOHARNESS_REQUIRE_SANDBOX=1 npm test` before every commit.** Honor `.githooks/commit-msg` (no AI attribution trailers).

## References

- [`research/PROGRAM.md`](../../../research/PROGRAM.md) — full Phase 0, evaluator, statistical gate, and autonomous loop protocol.
- [`research/evaluate.ts`](../../../research/evaluate.ts) — two-stage frozen evaluator (`Produce` subprocess + frozen `Score`).
- [`research/splits.json`](../../../research/splits.json) & [`research/thresholds.json`](../../../research/thresholds.json) — disjoint `TRAIN`/`DEV`/`CORE` splits and calibrated caps.
- [`research/references/paper-method.md`](../../../research/references/paper-method.md) — Harness² (`arXiv:2610.14224v1`) paper-to-code mapping.
- [`research/references/loop-quirks.md`](../../../research/references/loop-quirks.md) — historical failure modes and debugging notes.
