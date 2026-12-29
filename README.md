# pi-autotune

`pi-autotune` is a [Pi](https://docs.earendil.com/pi/latest/) extension that adds `/learn`. Finish a task, run `/learn`, and keep working. In the background, it replays the session from a saved snapshot of your folder, looks at where the run struggled, and proposes edits to your Pi harness: system-prompt additions, skills and helper scripts, prompt templates, runtime settings, and Pi extensions. Model weights stay frozen.

The loop follows *Harness²: recursive agent-harness optimization* (arXiv:2610.14224). A bounded editor on an improver model proposes workflow and domain harness edits from the recorded trajectory. Your Pi replays the task under each candidate in an isolated copy of your folder, and a composer keeps only the edits backed by moments in those transcripts. No grader score guides training. Supported lessons go into an experience library that later runs read and revise, and a consolidator merges the library into one overlay. When the job finishes, it shows the diff and evidence, then asks once before changing your Pi config.

![How /learn works — Harness² loop](docs/learn-flow.svg)

## Install

Requires Node `>= 22.19.0`. Sandboxed replays and extension checks also need Linux with `bubblewrap`; on other platforms, prompt and skill editors still work and extensions are skipped.

```bash
pi install npm:pi-autotune
```

To try it for a single session without installing:

```bash
pi -e npm:pi-autotune
```

On the first `/learn`, it asks once which model should act as the improver. Progress shows in a widget above the editor.

```
/learn                       learn from the current session in the background
/learn undo                  restore your Pi config to before the last apply
/learn stop                  cancel a running job
/learn model                 change the worker or improver model
/learn <task-folder>...      learn from task folders (task.md + workspace/)
/learn ... --verify <dir>    benchmark the proposal on held-out tasks
/learn ... --k <n>           task-level recursion budget (default 1)
/learn ... --mode <m>        parallel (default) or sequential when k > 1
/learn ... --probes <n>      probe runs per candidate and reference (default 1)
```

## What it edits

| Surface | Role in Pi |
|---|---|
| `APPEND_SYSTEM.md` | Managed block (`<!-- pi-autotune:begin -->` ... `end`); your own text stays untouched |
| `skills/<name>/SKILL.md` + `scripts/` | On-demand skills and bundled helper scripts |
| `prompts/<name>.md` | Reusable slash-command prompt templates |
| `settings.overlay.json` | Allowlisted runtime tuning (`defaultTools` deltas, `defaultThinkingLevel`, `compaction`) merged into `settings.json` |
| `extensions/<name>.ts` + `.check.json` | Custom tools, hooks, and finish checks verified offline in Pi with a scripted model |

A validator rejects off-surface files, broken scripts, colliding skills, failing extensions, and references tied to training workspace names.

## Safety and configuration

- Live `~/.pi/agent` files are never modified while a job runs. Replays execute in a throwaway copy of the starting state, sandboxed with `bubblewrap` on Linux so writes outside the copy are discarded.
- Nothing installs until you approve the diff. Every apply backs up changed files, and `/learn undo` restores them.
- A local proxy caps in-flight requests per provider (1 for local servers, 4 for cloud APIs) across all spawned Pi processes and subagents.
- Optional config lives in `~/.pi/agent/pi-autotune/config.json` (`worker`, `improver`, `concurrency`, `verifyRuns`, `workerTimeoutSec`, `editorTimeoutSec`, `alwaysOnMax`, `sandbox`). State and backups live in `~/.pi/agent/pi-autotune/`; run records go in `~/.cache/pi-autotune/`.

## Project state

Current version: `0.1.2`, working toward `0.2.0`.

| Area | Status | Notes |
|---|---|---|
| Core `/learn` pipeline (`k=1`) | Working | Snapshots, throwaway replays, unified bounded editor (~60% fewer `/learn` tokens than `0.1.1`), composer, experience library, consolidator, `--verify` ablation, and `/learn undo`. |
| Pi surface & RPC replay | Working | Prompt templates, `settings.overlay.json`, SDK subagent and memory patterns, and turn-by-turn RPC session replay. |
| Sandbox & grading isolation | Shipped (`0.1.2`) | `bubblewrap` uses `--unshare-pid` (reaps detached grandchildren on exit) and masks graders, sibling jobs, ledger, sessions, and `/mnt`/`/media`; task graders run network-less with an authenticated score channel. |
| Frozen autoresearch harness | Shipped (`eval-v1` / `eval-v2`) | Disjoint `TRAIN` / `DEV` (9) / `CORE` (7) splits, live turn/output/learn token caps, A/A-calibrated thresholds, checkpointed resume (`--checkpoint-dir`), and two-stage SHA-256-verified evaluator ([research/evaluate.ts](research/evaluate.ts)). |
| Editor reliability | Shipped | Sandboxed editors, per-editor turn/token caps (`15` turns / `1M` tokens), `rollout_evidence` canary checks, and live RPC loop breaking (`LoopGuard`). |
| Recursion (`k > 1`) & multi-probes | Wired & smoke-tested | Parallel composers with anonymized selector and sequential chaining pass fake-Pi tests; equal-budget live ablation on `DEV` is queued under [research/PROGRAM.md](research/PROGRAM.md). |
| Active work | In progress | `study-v1` and `study-v2` validated a ~60% `/learn` token reduction with zero budget burnouts; `study-v3` targets structural accuracy lifts (`F11`, `F10`, diversified training tasks, multi-probe/recursion) to beat the bare model before `0.2.0`. |

Full logs and tracking live in [ROADMAP.md](ROADMAP.md), [research/PROGRAM.md](research/PROGRAM.md), [CHANGELOG.md](CHANGELOG.md), [review/PROGRESS.md](review/PROGRESS.md), and [review/REVIEW.md](review/REVIEW.md).

## Development

```bash
npm install
pi -e ./src/index.ts  # run from a local checkout
npm test              # unit tests, no model calls
npm run typecheck
npm run report        # regenerate charts and review/PROGRESS.md
```
