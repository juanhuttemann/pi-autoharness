---
name: pi-autotune-dev
description: Repo-local development skill for running disciplined autoresearch studies on pi-autotune using research/PROGRAM.md and the frozen research/evaluate.ts harness. Use only when developing or evaluating pi-autotune itself (never shipped to end users).
---

# pi-autotune-dev (Development Skill)

This skill governs development and empirical evaluation of `pi-autotune` itself. It is **not** shipped in the npm package (end users pick any Pi-configured model via `/model` or `/learn model`).

## Authoritative specification

Follow [`research/PROGRAM.md`](../../../research/PROGRAM.md) in full. It overrides any older notes in `ROADMAP.md` or `review/REVIEW.md`.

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
