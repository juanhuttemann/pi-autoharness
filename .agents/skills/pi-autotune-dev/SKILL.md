---
name: pi-autotune-dev
description: Repo-local development skill for running disciplined autoresearch studies on pi-autotune using research/PROGRAM.md and the frozen research/evaluate.ts harness. Use only when developing or evaluating pi-autotune itself (never shipped to end users).
---

# pi-autotune-dev (Development-Only Skill)

> **DEVELOPMENT ONLY:** This skill is for developing, debugging, and validating `pi-autotune` itself. It is **not** shipped in the npm package (`package.json` `"files"` excludes `.agents/`) and is **not** for end users.

## 1. Interactive `/learn` Dogfooding Loop (Infinite Improvement Cycle)

Use this continuous, **fully unattended** loop whenever testing or improving `pi-autotune` — the developer only invokes this skill (from a plain `pi --no-extensions` session in the repo root, never loading `-e ./src/index.ts` in the outer dev session), confirms the `--worker` and `--improver` models, and the agent generates/reuses prompts autonomously:

### Isolated Runner Recipe (Zero-Ramp-Up Setup)

Keep all scratch workspaces, isolated agent dirs, and caches under `/var/tmp/pi-autotune-dogfood/` (so Linux `bubblewrap` overlayfs works cleanly and live `~/.pi/agent` / `~/.cache/pi-autotune` are never touched):

- **Isolated agent dir:** create `/var/tmp/pi-autotune-dogfood/cN/agent` and copy **only** `~/.pi/agent/auth.json` (and `~/.pi/agent/models.json` if present, plus an optional copy of the accumulated `library/` from the previous cycle into `agent/pi-autotune/library/`). When testing reasoning or OpenRouter `:free` worker models, write a minimal `{"defaultThinkingLevel":"low"}` into `agent/settings.json` (otherwise Pi's default `high` thinking can burn 4+ minutes / 60K+ thinking chars before the first file write) and cap provider concurrency (`concurrency: { openrouter: 2 }`) to avoid shared-pool `429` bursts. Always pass `PI_CODING_AGENT_DIR`, `PI_AGENT_DIR`, and `XDG_CACHE_HOME` pointing inside `/var/tmp/pi-autotune-dogfood/cN/` when spawning inner `pi` processes.
- **Step 2 (baseline session):** initialize a scratch git repo at `/var/tmp/pi-autotune-dogfood/cN/ws`, call `captureStart(work, sessionId, ws)` from `src/snapshot.ts` **before** the run, then run `timeout 180 pi -p --mode json --no-extensions --session-dir <sessDir> --model <worker> <prompt>` (or pass `-e <repo>/src/index.ts` on a chained cycle to test live `before_agent_start` library injection). Always bound baseline sessions (e.g. `timeout 180`) so a looping worker cannot spin for 100+ turns uncapped.
- **Step 3 (`/learn` via `Job.trainTask`):** run a small `.ts` driver script with `node` (Node 22.18+/24+ strips types natively; or `node --import jiti/register` if needed) that imports:
  - `DEFAULTS, paths` (`src/config.ts`), `captureStart` (`src/snapshot.ts`), `readSession, learnTask` (`src/tasks.ts`),
  - `Limiter` (`src/proxy.ts`), `Job` (`src/engine.ts`),
  - `Library` (`src/library.ts`), `commitLibrary` (`src/install.ts`), `retrieveForPrompt` (`src/retrieve.ts`).
  Start `const limiter = new Limiter(...)`, `await limiter.start()`, construct `new Job(jobId, { paths: p, config, worker, improver, limiter, routes: [{ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" }], owned: {}, hiddenPaths: ["/var/tmp/pi-autotune-dogfood/_graders"], log, signal })` (explicit `routes` ensures `Limiter` actually caps provider concurrency; `concurrency: { openrouter: 6–8 }` works smoothly on paid OpenRouter and speeds up `k=2` probes ~3.5×), set explicit `workerMaxTurns`, `workerMaxOutputTokens`, and `learnMaxUsd` caps in `config`, run `await job.init()`, `const summary = await job.trainTask(task, { library: stagingLib, write: true, keepWorkspace: true })`, commit via `commitLibrary(p, stagingLib.dir, jobId, { baseDir })`, and `await limiter.stop()`.
- **Step 5 (verification):** store hidden offline checks under `/var/tmp/pi-autotune-dogfood/_graders/` (masked via `hiddenPaths` and **never** passed into `Task.check` during training); for Step 5.2 unseen retrieval checks, call `retrieveForPrompt(liveLib, fullPrompt, wsDir)` on both a matching unseen prompt and an unrelated prompt. When running `AUTOTUNE_REQUIRE_SANDBOX=1 npm test`, run it on an idle CPU (not alongside heavy background jobs) so `test/extcheck.test.ts`'s parallel real-Pi `bwrap` canary runs do not trip their per-case timeout under local CPU contention.

### Loop Steps

1. **Refresh against the paper (mandatory first step).**
   - Check [`research/references/paper-method.md`](../../../research/references/paper-method.md) and Harness² ([arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)) before diagnosing behavior.
   - Verify whether an observed outcome is a **bug** or **intended Harness² design** (e.g., §2.2.2 harness-blind deliverable selection, Propose–Probe–Compose, per-task Experience Library reflection, no static global overlay).
2. **Generate a prompt and run it with `pi` (baseline).**
   - **Autonomously pick or generate** a realistic, self-contained task prompt with clear edge-case contracts and a runnable check (rotating across domains: greenfield module + tests, CLI tool, bug-fix suite, spec-conformance, refactoring, or multi-turn steered recovery; prefer zero-dependency stdlib runners such as `python3 -m unittest`, `go test -race`, or Node's built-in `node --test` so checks never fail on missing global tools). Do not wait for the developer to supply a prompt.
   - Run `pi` in a clean scratch workspace with an isolated `--session-dir` (never your live workspace or `~/.pi/agent` config).
   - Observe tool calls, errors, test runtime, and whether steering was required.
3. **Run `/learn` (`Job.trainTask`) on the session.**
   - Run `pi-autotune` in an isolated `work`/`state` directory (optionally seeding a copy of `library/`), with `piCommand: ["pi"]`.
4. **Inspect what `/learn` produced.**
   - Check `tasks/<id>/train/final_label.json` (`finalLabel` vs `refLabel`), `tasks/<id>/train/adopted.json`, `tasks/<id>/runs/*/meta.json` (`rc`, `secs`, `toolErrors`, `skillReads`, `zeroSettle`, `budgetExceeded`), and `tasks/<id>/edits/reflect/result.json` + `events.jsonl`. Watch for unread skills (`skillReads: 0` on skill-bearing candidates) or empty/glitched editor replies.
5. **Verify or diagnose & fix:**
   - **If a candidate was produced (`finalLabel !== refLabel` or `adopted.json` has edits):**
     1. **Same-task check:** Re-run the **exact Step 2 prompt** **with** the generated candidate in a fresh workspace and isolated `--agent-dir` (base config + `adopted.json` overlay). Confirm the candidate fires, all checks pass without steering, and it improves over baseline.
     2. **Unseen-task variance check (Harness² generalization + gradual difficulty scaling):** Generate a **new, unseen prompt** (either a structurally different variant in the same domain or a fresh unseen task with the accumulated Experience Library mounted) and run `pi` on it to verify the learned harness transfers to unseen tasks without regressing or over-triggering. Test `retrieveForPrompt()` with realistic **full-length** prompts (both matching unseen prompts and unrelated prompts) — not just short summaries — because long `EXPERIENCE.md` entries and workspace filenames can interact with length normalization. Once a candidate passes both same-task and unseen checks cleanly (especially when baseline saturated at 100%), **gradually step up difficulty** on the next unseen/cycle task — adding one notch of complexity at a time (e.g., tighter edge-case interactions, multi-file coupling, concurrency/race invariants, multi-turn requirement changes, or partial-failure recovery) so the loop stays on the productive frontier rather than stalling on trivial tasks or jumping straight to impossible ones.
   - **If no candidate was produced (`KEEP_BASE` / `experience: null`):**
     Diagnose the root cause from the artifacts:
     - False unusable run (`rc: null`, `zeroSettle`, `timeout`, `budgetExceeded`)?
     - `reflect()` aborted early (`maxTurns`, `maxTotalTokens`)?
     - Multi-turn user steering rescued `ref1` before blind deliverable selection?
     - `propose` / `compose` / validator rejected a valid edit? (Also inspect validator retries even when retry 2 succeeded — recurring first-try validator rejections signal prompt or validator friction.)
     Fix the root cause in `src/` or `prompts/`, run the test suite (`npm run typecheck && npm test` or `node --test "test/*.test.ts"`), and re-run from Step 3 (or Step 2).
6. **Repeat autonomously and evolve the loop itself (infinite unattended loop — never ask for confirmation).**
   - **Never pause to ask the developer** whether to fix a bug, re-run, or continue: when you hit a wall, diagnose and fix it immediately, verify with tests, and restart the cycle.
   - Rotate domains (including **chained `/learn` sessions**, where Task 2 runs live with Task 1's auto-retrieved library entry injected via `before_agent_start`, and then `/learn` runs on Task 2 to verify bare-vs-injected attribution and library revision/retirement; also rotate between same-model and **split `--worker` + `--improver`** runs to catch cross-model formatting, role-confusion, and retrieval-ranking bugs as the library grows past 5–8+ entries) and **scale difficulty progressively** after each passing cycle (stepping up one notch at a time, and stepping back a notch if a task proves completely out of reach for both base and refined runs), repeating Steps 1–5 continuously.
   - **Commit and push verified progress proactively:** whenever a cycle produces verified progress (a real bug/friction fix with a regression test, or a validated `SKILL.md` / `loop-quirks.md` improvement) and all checks pass (`npm run typecheck && npm test`, plus `AUTOTUNE_REQUIRE_SANDBOX=1` `test/extcheck.test.ts` on Linux with `bwrap`), make a clean local commit (honoring `.githooks/commit-msg` — no AI attribution trailers) and push it to `origin` right away so verified progress is safely synced. Never tag releases or publish to npm without explicit user instruction.

## 2. Offline Benchmark / Autoresearch Studies

For formal benchmark evaluation and statistical gating, follow [`research/PROGRAM.md`](../../../research/PROGRAM.md) in full. It overrides any older notes in `ROADMAP.md` or `review/REVIEW.md`.

## Non-negotiable rules

1. **Never tag releases or publish to npm.** The human decides when a version release ships to npm. For formal Section 2 autoresearch studies, work on local research branches (`autoresearch/<TAG>-foundation` for Phase 0, `autoresearch/<TAG>` for experiments); for Section 1 dogfooding fixes, proactively commit and push verified progress once typecheck, unit tests, and `bubblewrap` sandbox tests all pass.
2. **Never touch live Pi config.** Always isolate `PI_CODING_AGENT_DIR`, `PI_AGENT_DIR`, and `XDG_CACHE_HOME` in private directories.
3. **Never hardcode personal providers/models** into `src/`, `prompts/`, `review/`, or `research/`. Pass `--worker` and `--improver` explicitly per study.
4. **Evaluate only through `research/evaluate.ts`** (frozen evaluator worktree after Phase 0.10). Do not use `review/unattended.ts start` (legacy gate disabled) or claim product gains from `review/bench.ts` alone.
5. **No score enters `/learn`.** `research/produce_worker.ts` strips `task.check` during training; nothing learned from graders may enter `src/` or `prompts/`.
6. **Keep or reset strictly by Section 6 of `research/PROGRAM.md`.** Every experiment is pre-registered, logged to `results.tsv`, and either kept on a statistically validated confirm + core pass or reset cleanly to the champion commit.
7. **Run `npm run typecheck && npm test` before every commit.** Honor `.githooks/commit-msg` (no AI attribution trailers).

## References

- [`research/PROGRAM.md`](../../../research/PROGRAM.md) — full Phase 0, evaluator, statistical gate, and autonomous loop protocol.
- [`research/evaluate.ts`](../../../research/evaluate.ts) — two-stage frozen evaluator (`Produce` subprocess + frozen `Score`).
- [`research/splits.json`](../../../research/splits.json) & [`research/thresholds.json`](../../../research/thresholds.json) — disjoint `TRAIN`/`DEV`/`CORE` splits and calibrated caps.
- [`research/references/paper-method.md`](../../../research/references/paper-method.md) — Harness² (`arXiv:2610.14224v1`) paper-to-code mapping.
- [`research/references/loop-quirks.md`](../../../research/references/loop-quirks.md) — historical failure modes and debugging notes.
