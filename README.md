# pi-autotune

`pi-autotune` is a [Pi](https://docs.earendil.com/pi/latest/) extension implementing **Harness²** (*Recursive Agent Harnessing for an Open World*, [arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)). Model weights stay frozen; `pi-autotune` evolves the harness around your model (prompt rules, domain memory, skills, helper scripts, delegated subagents, templates, runtime settings, and opt-in extensions) and builds a reusable Experience Library across tasks.

![How Harness² works](docs/learn-flow.svg)

## Commands

| Command | What it does |
|---|---|
| `/solve <task>` | **True Harness² test-time solver** on your current folder: runs an initial attempt, proposes targeted workflow + domain harness edits (using your Experience Library), probes them, composes the best harness with automatic regression fallback, shows the diff, and asks once before applying changes. |
| `/solve --deep <task>` | Same as `/solve`, with deeper parallel exploration and an anonymized selector for harder tasks (`k=2`). |
| `/adapt <task>` | **Fast library mode (1 run):** selects and adapts matching skills/scripts from your Experience Library for this task in one quick pass, runs once, shows the diff, and asks before applying. |
| `/learn` | Learns from your current finished session in the background, saves verified lessons and components to your Experience Library, and asks once before updating your Pi config. |
| `/learn model` | Change the worker or improver model. |
| `/learn library` | Inspect your Experience Library (`/learn library prune` cleans up stale/overlapping entries; `/learn library retire <entry>` archives one). |
| `/learn undo` | Restore your Pi config to before the last `/learn` apply. |
| `/learn stop` | Cancel a running `/learn`, `/solve`, or `/adapt` job. |

## Validated Results (Local `qwen4-35b-a3b`, Same Model for Worker & Improver)

All evaluations strip graders during solve/adapt and score afterward inside a network-less `bubblewrap` sandbox (full tables in [docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md)):

- **Full 9-task `DEV` sweep (`35`-turn cap):**
  - Bare model: **84.86%** (21.0 avg turns)
  - **`/solve` (`k=1`):** **94.86%** (**+10.00 pts**, 19.2 avg turns)
  - **Fast `/adapt` (leave-one-out):** **93.87%** (**+9.01 pts**, **17.4 avg turns**, 1/9 budget cutoffs)
- **20 paired confirmation runs on the 4 hardest tasks (`b13-cron`, `b17-template`, `b28-event-sourcing-migration`, `b29-go-dag-scheduler`):**
  - `/solve` (`k=1`, `R=3`, 12 runs): **57.45% → 64.54%** (**+7.08 pts**, `3/9/0` W/T/L, avg turns `28.9 → 24.4`)
  - `/solve --deep` (`k=2`, `R=2`, 8 runs): **53.65% → 75.98%** (**+22.33 pts**, `4/4/0` W/T/L, avg turns `31.4 → 18.1`, budget cutoffs `5/8 → 1/8`)
  - **Combined (`n=20`):** **55.93% → 69.11%** (**+13.18 pts**, **`7/13/0` W/T/L — zero regressions**, exact paired sign-flip **`p = 0.0078`**; tool errors `70 → 40`, −43%)

## Install

Requires Node `>= 22.19.0`. Sandboxed runs and extension checks also need Linux with `bubblewrap`; on other platforms, prompt and skill editors still work and extensions are skipped.

```bash
pi install npm:pi-autotune
```

To try it for a single session without installing:

```bash
pi -e npm:pi-autotune
```

On the first run, it asks once which model should act as the improver. Progress shows in a live widget above the editor.

## What it edits

| Surface | Role in Pi |
|---|---|
| `APPEND_SYSTEM.md` | Concise working rules and skill triggers (managed block `<!-- pi-autotune:begin -->` ... `end` when installed globally; your own text stays untouched) |
| `GUARDRAILS.md` | Hard operational invariants and deliverable-shape boundaries (mounted inside the managed always-on block, sharing the always-on char cap) |
| `TOOL_GUIDANCE.md` | Tool-specific usage constraints, flag rules, and error-recovery bounds (mounted inside the managed always-on block) |
| `MEMORY.md` | Durable domain memory persisted across tasks in a domain (mounted inside the managed always-on block) |
| `skills/<name>/SKILL.md` + `scripts/` | On-demand skills and bundled helper scripts |
| `scripts/<file>` | Standalone deterministic helper scripts (shebang + syntax checked, run via `bash`) |
| `sub_agents/<name>/AGENT.md` | Delegated read-only subagents running in their own Pi SDK context via the auto-mounted `task` tool |
| `prompts/<name>.md` | Reusable slash-command prompt templates |
| `settings.overlay.json` | Allowlisted runtime tuning (`defaultTools` deltas, `defaultThinkingLevel`, `compaction`) merged into `settings.json` |
| `extensions/<name>.ts` + `.check.json` | Custom tools, hooks, and finish checks verified offline in Pi with a scripted model (preserved when present; opt-in via `"enableExtensions": true` in `config.json`) |

## Safety and configuration

- Your working folder and `~/.pi/agent` files are **never modified while a job runs**. Every run executes in an isolated snapshot, sandboxed with `bubblewrap --unshare-pid` on Linux so writes outside the scratch copy are discarded and detached child processes are reaped on exit.
- Nothing applies until you inspect the diff and approve. `/learn undo` reverts global config changes, and `/solve` / `/adapt` only copy non-heavy changed files (never touching `.git` or `node_modules`).
- A local proxy caps in-flight requests per provider (1 for local servers, 4 for cloud APIs) across all spawned Pi processes and subagents.
- Optional config lives in `~/.pi/agent/pi-autotune/config.json`. State, Experience Library, and backups live in `~/.pi/agent/pi-autotune/`; run records go in `~/.cache/pi-autotune/`.

## Development

```bash
npm install
pi -e ./src/index.ts  # run from a local checkout
npm test              # unit tests, no model calls
npm run typecheck
```

Empirical logs and research methodology live in [docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md), [CHANGELOG.md](CHANGELOG.md), [ROADMAP.md](ROADMAP.md), and [research/PROGRAM.md](research/PROGRAM.md).
