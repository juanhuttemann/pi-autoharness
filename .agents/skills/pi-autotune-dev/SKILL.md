---
name: pi-autotune-dev
description: Repo-local development skill for running disciplined autoresearch studies on pi-autotune using research/PROGRAM.md and the frozen research/evaluate.ts harness. Use only when developing or evaluating pi-autotune itself (never shipped to end users).
---

# pi-autotune-dev (Development-Only Skill)

> **DEVELOPMENT ONLY:** This skill is for developing, debugging, and validating `pi-autotune` itself. It is **not** shipped in the npm package (`package.json` `"files"` excludes `.agents/`) and is **not** for end users.

## 1. Interactive `/learn` Dogfooding Loop (Infinite Improvement Cycle)

Use this continuous, **fully unattended** loop whenever testing or improving `pi-autotune` — the developer only invokes this skill, and the agent generates/reuses prompts autonomously:

1. **Refresh against the paper (mandatory first step).**
   - Check [`research/references/paper-method.md`](../../../research/references/paper-method.md) and Harness² ([arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)) before diagnosing behavior.
   - Verify whether an observed outcome is a **bug** or **intended Harness² design** (e.g., §2.2.2 harness-blind deliverable selection, Propose–Probe–Compose, per-task Experience Library reflection, no static global overlay).
2. **Generate a prompt and run it with `pi` (baseline).**
   - **Autonomously pick or generate** a realistic, self-contained task prompt with clear edge-case contracts and a runnable check (rotating across domains: greenfield module + tests, CLI tool, bug-fix suite, spec-conformance, refactoring, or multi-turn steered recovery). Do not wait for the developer to supply a prompt.
   - Run `pi` in a clean scratch workspace with an isolated `--session-dir` (never your live workspace or `~/.pi/agent` config).
   - Observe tool calls, errors, test runtime, and whether steering was required.
3. **Run `/learn` (`Job.trainTask`) on the session.**
   - Run `pi-autotune` in an isolated `work`/`state` directory (optionally seeding a copy of `library/`), with `piCommand: ["pi"]`.
4. **Inspect what `/learn` produced.**
   - Check `tasks/<id>/train/final_label.json` (`finalLabel` vs `refLabel`), `tasks/<id>/train/adopted.json`, `tasks/<id>/runs/*/meta.json` (`rc`, `secs`, `toolErrors`, `zeroSettle`, `budgetExceeded`), and `tasks/<id>/edits/reflect/result.json` + `events.jsonl`.
5. **Verify or diagnose & fix:**
   - **If a candidate was produced (`finalLabel !== refLabel` or `adopted.json` has edits):**
     1. **Same-task check:** Re-run the **exact Step 2 prompt** **with** the generated candidate in a fresh workspace and isolated `--agent-dir` (base config + `adopted.json` overlay). Confirm the candidate fires, all checks pass without steering, and it improves over baseline.
     2. **Unseen-task variance check (Harness² generalization):** Generate a **new, unseen prompt** (either a structurally different variant in the same domain or a fresh unseen task with the accumulated Experience Library mounted) and run `pi` on it to verify the learned harness transfers to unseen tasks without regressing or over-triggering.
   - **If no candidate was produced (`KEEP_BASE` / `experience: null`):**
     Diagnose the root cause from the artifacts:
     - False unusable run (`rc: null`, `zeroSettle`, `timeout`, `budgetExceeded`)?
     - `reflect()` aborted early (`maxTurns`, `maxTotalTokens`)?
     - Multi-turn user steering rescued `ref1` before blind deliverable selection?
     - `propose` / `compose` / validator rejected a valid edit?
     Fix the root cause in `src/` or `prompts/`, run the test suite (`npm run typecheck && npm test` or `node --test "test/*.test.ts"`), and re-run from Step 3 (or Step 2).
6. **Repeat autonomously (infinite unattended loop — never ask for confirmation).**
   - **Never pause to ask the developer** whether to fix a bug, re-run, or continue: when you hit a wall, diagnose and fix it immediately, verify with tests, and restart the cycle.
   - Generate a fresh random prompt in a different domain/shape (or a multi-turn steered session, or a harder concurrency/state-machine task) and repeat Steps 1–5 continuously.

## 2. Offline Benchmark / Autoresearch Studies

For formal benchmark evaluation and statistical gating, follow [`research/PROGRAM.md`](../../../research/PROGRAM.md) in full. It overrides any older notes in `ROADMAP.md` or `review/REVIEW.md`.

## Non-negotiable rules

1. **Never push, tag releases, publish to npm, or modify `main`.** Work only on local research branches (`autoresearch/<TAG>-foundation` for Phase 0, `autoresearch/<TAG>` for experiments). The human decides what ships.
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
