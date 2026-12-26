# pi-autotune

`pi-autotune` is a [Pi](https://docs.earendil.com/pi/latest/) extension that adds `/learn`. Finish a task, run `/learn`, and keep working. In the background, it replays the session from a saved snapshot of your folder, looks at where the run struggled, and proposes edits to your Pi harness: system-prompt additions, skills and helper scripts, prompt templates, runtime settings, and Pi extensions. Model weights stay frozen.

The loop follows *Harness²: recursive agent-harness optimization* (arXiv:2610.14224). Three editors on an improver model propose separate edits: one writes workflow rules, one writes domain notes, and one writes TypeScript extensions. Before any model budget is spent on an extension, it has to pass scripted canary checks in real Pi. Your Pi replays the task under each candidate in an isolated copy of your folder, and a composer keeps only the edits backed by moments in those transcripts. No grader score guides training. Supported lessons go into an experience library that later runs read and revise, and a consolidator merges the library into one overlay. When the job finishes, it shows the diff and evidence, then asks once before changing your Pi config.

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

Current version: `0.1.0`, working toward `0.2.0` across 25 recorded evaluation rounds.

| Area | Status | Notes |
|---|---|---|
| Core `/learn` pipeline (`k=1`) | Working | Snapshots, throwaway replays, 3 editors, composer, experience library, consolidator, `--verify` ablation, and `/learn undo`. |
| Pi surface & RPC replay | Working | Prompt templates, `settings.overlay.json`, SDK subagent and memory patterns, and turn-by-turn RPC session replay. |
| Editor reliability | Shipped, live win open | Sandboxed editors, `rollout_evidence` canary checks, and live RPC loop breaking (`LoopGuard`). First validated `/learn`-generated extension win on a hard task is still pending. |
| Recursion (`k > 1`) & multi-probes | Wired & smoke-tested | Parallel composers with anonymized selector and sequential chaining pass fake-Pi tests; live ablation on hard tasks is still inconclusive. |
| Benchmark suite | Calibrating | A 26-task sweep put the bare model at 55.1% pooled (8 hard headroom tasks, 9 saturated smoke tasks, 8 broken-fixture tasks to repair or retire). So far: one replicated efficiency win (`shipwhen` on `b27`, -58% tool calls) and one mid-band calibration (`b28` at 69%). |
| Top blocker | Open | Round 25 caught a worker wandering outside its workspace and reading held-out task folders during a `k=2` run. Hardening that sandbox comes before the next live `k > 1` ablation and the `0.2.0` release gate. |

Full logs and tracking live in [ROADMAP.md](ROADMAP.md), [CHANGELOG.md](CHANGELOG.md), [review/PROGRESS.md](review/PROGRESS.md), and [review/REVIEW.md](review/REVIEW.md).

## Development

```bash
npm install
pi -e ./src/index.ts  # run from a local checkout
npm test              # unit tests, no model calls
npm run typecheck
npm run report        # regenerate charts and review/PROGRESS.md
```
