# Validation (`pi-autotune`)

This note measures the actual user-facing `/learn` flow:

1. **`/learn` (`Job.trainTask`)** replays tasks in a `bubblewrap` sandbox with no grader access and default settings (`k = 1`, `probes = 1`, extensions off), writing supported lessons to the Experience Library.
2. **Everyday use (`pi -e ./src/index.ts`)** runs a single pass on each task with zero extra model calls. Before Pi starts, `before_agent_start` runs deterministic lexical retrieval (`retrieveForPrompt()`) and injects matching library guidance only when a prompt matches.

Both arms use `openrouter/deepseek/deepseek-v4.1-flash-1214` for worker and improver (`maxTurns = 35`, `maxOutputTokens = 40000`), interleaved across replicates and graded afterward inside a network-less `bubblewrap` sandbox.

## 1. Phase 1: `/learn` (building the Experience Library)

- **Clean-session restraint (`b24`, `b30`, `b32`, `b36`):** The base model solved all four tasks cleanly in 15–45s. `/learn` kept the base harness on 4/4 and added **0 library entries** ($0.07 total) — it does not invent rules when nothing went wrong.
- **Harder tasks (`b37`, `b28`, `b38`, `b39`, $0.18 total):**

| Task | Base changed | Library entry | Saved files | Cost |
| --- | --- | --- | --- | ---: |
| `b37-rfc9110-9111-http-cache-engine` | yes | added | `APPEND_SYSTEM.md`, `TOOL_GUIDANCE.md` | $0.084 |
| `b28-event-sourcing-migration` | no | none | — | $0.034 |
| `b38-live-osv-spdx-supplychain-solver` | no | reflection-only | *(none; skipped at retrieval)* | $0.037 |
| `b39-distributed-wal-kv-recovery` | no | none | — | $0.023 |

On `b37`, `/learn` saw the worker's giant bash heredoc abort with an empty deliverable, probed a `write`-tool workflow fix, and wrote reusable guidance (`APPEND_SYSTEM.md` + `TOOL_GUIDANCE.md`) without ever seeing the grader.

## 2. Phase 2: Live single-pass retrieval (`bare` vs. `pi -e ./src/index.ts`)

Using the Experience Library produced above, we ran 32 interleaved single-pass runs ($0.26 total): **bare Pi** vs. **Pi with `pi-autotune` loaded**. Every run got one attempt with the same turn/output caps and no retries or fallback.

| Group / Task | Runs/arm | Injected | Bare mean | With library | Per-run scores (bare → library) |
| --- | ---: | :---: | ---: | ---: | --- |
| **Recurring task** | | | | | |
| `b37-rfc9110-9111-http-cache-engine` | 3 | 3/3 | 8.7% | **97.1%** | `2/23, 2/23, 2/23` → **`23/23, 22/23, 22/23`** |
| **Related held-out tasks** | | | | | |
| `b30-rfc-conformance-audit` | 3 | 3/3 | 100.0% | 100.0% | `10/10` ×3 → `10/10` ×3 |
| `b38-live-osv-spdx-supplychain-solver` | 3 | 3/3 | 98.0% | 98.0% | `17/17, 17/17, 16/17` → `17/17, 16/17, 17/17` |
| `b39-distributed-wal-kv-recovery` | 3 | 3/3 | 69.2% | 69.2% | `9/13` ×3 → `9/13` ×3 |
| **Unrelated control tasks** | | | | | |
| `b12`, `b14`, `b26`, `b29` | 1 each | **0/4** | 100.0% | 96.4% | `12/12, 7/7, 7/7, 8/8` → `12/12, 7/7, 6/7, 8/8` |

## 3. What this shows (and doesn't)

- **Big win when a real failure mode repeats:** Bare `deepseek-v4.1-flash-1214` hit the giant-heredoc / output-token cutoff on 3/3 fresh runs of `b37` (`8.7%`). Auto-injecting the `b37` lesson lifted single-pass accuracy to **97.1%** (`+88.4 pts`) with zero extra model calls.
- **No regressions on matching sister tasks:** On `b30`, `b38`, and `b39` (9/9 runs injected), mean accuracy stayed identical (**89.1%** vs. **89.1%**). The tool-use lesson did not hurt, and as expected it did not fix unrelated WAL/MVCC logic bugs in `b39`.
- **Zero prompt bloat on unrelated tasks:** All 4 unrelated control tasks had **0/4** injections (`liveSec=false`, 0 bytes added). The `6/7` on `b26` occurred with an identical, uninjected prompt (normal single-run variance).
- **Why per-prompt retrieval instead of a global overlay:** Earlier tests (`v0.1.x`) showed that pasting all lessons into one permanent global `APPEND_SYSTEM.md` regressed unseen tasks by 2.7–3.8 points (matching Harness² Figure 7).
- **Scope limits:** This is a small suite on one model (`deepseek-v4.1-flash-1214`), and only `b37` produced an injectable lesson at `k = 1` without grader feedback. Treat this as a concrete end-to-end check of the real `/learn` + auto-retrieve pipeline rather than a broad benchmark claim.

## Reproducing

```bash
node --import jiti/register research/eval_learn_flow.ts \
  --worker openrouter/deepseek/deepseek-v4.1-flash-1214 \
  --out-dir /var/tmp/pi-autotune-learn-flow
```
