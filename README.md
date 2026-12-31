# pi-autotune

`pi-autotune` is a [Pi](https://docs.earendil.com/pi/latest/) extension implementing **Harness²** (*Recursive Agent Harnessing for an Open World*, [arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)). Your model weights stay frozen; `pi-autotune` improves the harness around your model (rules, skills, helper scripts, memory, subagents, templates, settings, and opt-in extensions) and builds a reusable library of what works across tasks.

![How Harness² works](docs/learn-flow.svg)

## Install

```bash
pi install npm:pi-autotune
```

On Linux, install `bubblewrap` for sandboxed runs. On first run, it asks once which model should review runs and propose improvements (using the same model you code with works well).

## How to Use It

Use Pi normally. When you finish a saved session where Pi hit repeated errors, wasted turns, or needed steering, run:

```text
/learn
```

Pi asks to confirm the estimated worker runs and improver sessions before starting, replays the session in a sandboxed scratch copy in the background, tests workflow or tool-use fixes, and shows you a report with the full staged content before saving anything to your Experience Library (`~/.pi/agent/pi-autotune/library/`).

On future prompts, `pi-autotune` checks your library automatically before Pi starts:
- If an entry matches your current prompt and repo, Pi loads its skills and concise guidance for **that run only** (shown in the footer as `library: <entry>`) and records observable live-run outcomes (tool errors and user aborts) so troubled lessons are flagged in `/learn library`.
- If nothing matches, nothing is injected, so unrelated prompts run with zero extra prompt bloat.

You do not need to run `/reload`. Replays require `bubblewrap` sandboxing on Linux by default so replayed prompts cannot touch your real project files (see Safety and Isolation below).

## Housekeeping

| Command | What it does |
| --- | --- |
| `/learn model` | Change the model that does the work or the model that reviews it. Changes take effect on the next run. |
| `/learn library` | List active lessons, see how many entries are archived, and check whether the library needs cleanup. |
| `/learn library prune` | Preview stale or overlapping entries and confirm whether to clean them up. |
| `/learn library retire <entry>` | Move a named entry to `_archive/` so future prompts stop loading it. |
| `/learn undo` | Restore your Experience Library (or last legacy Pi config backup) from before the last save. |
| `/learn stop` | Ask the current job to stop after its current step. |
| `/learn help` | Show command syntax in Pi. |

## Safety and Isolation

**Sandboxing required by default.** Pi runs replays in scratch copies inside Linux `bubblewrap`: the system is read-only, the home directory gets a temporary writable layer, and the kernel cleans up child processes when the sandbox exits. Workers and reviewers keep network access.

If `bubblewrap` is unavailable or fails (including on macOS), `/learn` **refuses to run** unless you explicitly opt in with `/learn --allow-unsandboxed` or `"allowUnsandboxed": true` in `config.json`. Prompts are replayed verbatim (including absolute file paths), so an unsandboxed replay runs with your user permissions and can overwrite real files outside the scratch copy. Both the start notice and final report prominently flag unsandboxed runs. Also, `/learn` replays your session's prompts with network access enabled, so avoid running `/learn` on sessions that mutated external or live systems (deploys, publishes, external APIs).

**Staged library updates, full review before saving.** `/learn` stages Experience Library changes and asks before saving them to `~/.pi/agent/pi-autotune/library/`, printing the full staged component files and `EXPERIENCE.md` in the report. Saving merges only the entries changed by the job so mid-job retirements or additions from other sessions are not undone. `/learn undo` restores the previous library backup, and `/learn library retire <entry>` stops a lesson from loading immediately.

**Model requests.** A local proxy limits concurrent requests per provider across the processes a job starts. The default is one request at a time for local servers and four for cloud providers.

### Where files live

| Location | Contents |
| --- | --- |
| `~/.pi/agent/pi-autotune/config.json` | Model choices, request limits, and other extension settings |
| `~/.pi/agent/pi-autotune/library/` | Reusable lessons, the library index, and archived entries |
| `~/.pi/agent/pi-autotune/reports/` | Job reports and diffs |
| `~/.pi/agent/pi-autotune/backups/` | Backups for `/learn undo` |
| `~/.cache/pi-autotune/` | Scratch workspaces and run logs. If set, `XDG_CACHE_HOME` replaces `~/.cache`. |

### Optional settings

Edit `config.json` to adjust retrieval, budgets, and what Pi can propose.

| Setting | Default | Effect |
| --- | --- | --- |
| `allowUnsandboxed` | `false` | Explicitly allow `/learn` to run when `bubblewrap` is unavailable (replayed prompts may touch real files). |
| `autoRetrieve` | `true` | Automatically load matching library entries before Pi starts a prompt. |
| `autoRetrieveMax` | `2` | Maximum number of library entries injected on a matching prompt. |
| `autoRetrieveMinScore` | `1.8` | Minimum lexical match score required before injecting an entry. |
| `adaptiveBudget` | `false` | Let `/learn` finish early after a clean, verified first replay or spend more effort on a struggling task. |
| `finalSelectAtK1` | `"novel"` | Compare the first result with a new combined result when `k = 1`. Use `"always"` to compare whenever Pi adopts a change or `"off"` to skip this comparison. |
| `libraryMaxExport` | `8` | Limit how many full library entries the reviewer sees at once. The index still lists every active entry. |
| `enableExtensions` | `false` | Allow Pi to propose custom extensions and their verification checks. |

## What a Library Entry Can Contain

Each entry under `~/.pi/agent/pi-autotune/library/<entry>/harness/` can store reusable components that load on demand when a future prompt matches:

| File or directory | What it's for |
| --- | --- |
| `APPEND_SYSTEM.md` | Concise workflow rules and cues for when to use a skill. |
| `GUARDRAILS.md` | Rules Pi must follow, such as safety checks or output boundaries. |
| `TOOL_GUIDANCE.md` | How to use particular tools, choose flags, and recover from errors. |
| `MEMORY.md` | Facts worth remembering across tasks in the same domain. |
| `skills/<name>/SKILL.md` and `scripts/` | On-demand skills mounted into Pi's skill list when the entry matches, with optional bundled helper scripts. |
| `scripts/<file>` | Standalone helper scripts with a checked interpreter line and syntax, linked on disk for inspection before running. |
| `sub_agents/<name>/AGENT.md` | Read-only assistants Pi can call through the `task` tool to investigate a question in a separate context. |
| `prompts/<name>.md` | Reusable prompt templates. |
| `settings.overlay.json` | Selected changes to default tools, thinking level, and context compaction. |
| `extensions/<name>.ts` and `extensions/<name>.check.json` | Custom tools, hooks, and completion checks (requires `enableExtensions: true` and offline canary checks in Pi). |

## Empirical Results

In earlier versions (`v0.1.x`), consolidating lessons into one permanent global `~/.pi/agent/APPEND_SYSTEM.md` overlay regressed scores by 2.7 to 3.8 points on unseen tasks (matching Figure 7 of the Harness² paper). That is why `pi-autotune` saves lessons to a per-task Experience Library and only injects entries when a prompt matches.

The benchmark tables below evaluated the underlying Harness² engine (`research/eval_harness2.ts`) on isolated tasks without grader access (scored afterward in a network-less `bubblewrap` sandbox). They measure offline per-task refinement (`solveTask`) and single-pass task-conditioned library reuse (`adaptTask`), not the interactive `/learn` UI directly.

### Nine tasks on a local model

The same `qwen4-35b-a3b-unlocked` model did the work and reviewed it. For each single-pass reuse run, the evaluation excluded the task's own entry from the library.

| Mode | Mean score | Change from baseline |
| --- | ---: | ---: |
| First attempt | 84.86% | — |
| Per-task refinement (`k = 1`) | 94.86% | +10.00 points |
| Single-pass library reuse (LOO) | 93.87% | +9.01 points |

The Go scheduler task accounted for most of the gain. Both modes took it from 0% to 100%. Per-task refinement scored lower on one task, and single-pass reuse scored lower on three.

### Repeated runs on four hard tasks

Across 20 paired runs with the local model, the mean score rose from 55.93% to 69.11%. Seven runs improved, 13 tied, and none scored lower. Tool errors fell from 70 to 40, and the exact paired sign-flip permutation test gave `p = 0.0078` one-sided (`p = 0.0156` two-sided).

*Methodological note:* The paired refinement arms below compare Harness² against a single first attempt (`e0`), not against a compute-matched Best-of-N plain-retry baseline using the same blind selector. Because the refined arm runs multiple worker attempts and can fall back to `e0`, extra attempts plus fallback contribute to the zero-regression rate (`research/eval_harness2.ts --best-of-n <N>` is now provided to run that control directly). By contrast, the single-pass leave-one-out library reuse and cross-model transfer rows run the worker only once with no retries or fallback.

| Mode | Paired runs | First attempt | Final result | Improved / tied / lower |
| --- | ---: | ---: | ---: | ---: |
| Standard (`k = 1`) | 12 | 57.45% | 64.54% | 3 / 9 / 0 |
| Parallel (`k = 2`) | 8 | 53.65% | 75.98% | 4 / 4 / 0 |

### DeepSeek Flash and library reuse

- **Seven configurations across four hard tasks.** With `deepseek-v4.1-flash-1214`, the mean score rose from 76.13% to 90.72% across 28 paired runs. Seven improved and 21 tied. The parallel two-approach configuration scored 100% on all four tasks.
- **Lessons from another model.** A two-entry library built by DeepSeek Flash helped the local Qwen model raise its single-pass mean from 51.56% to 83.48% across four tasks. Three improved and one tied.
- **Adaptive budgets.** On six mixed tasks, adaptive runs used 6.88 million tokens versus 14.24 million with two fixed parallel approaches, a 52% reduction. The adaptive runs averaged 88.12% versus 94.70% for the fixed runs. On a separate seven-task regression suite, adaptive runs stayed at 100% while cutting average turns by 25% and tool errors from seven to two.

See the [Harness² validation report](docs/HARNESS2_VALIDATION.md) for individual task scores, run settings, and comparisons across configurations.

## Development

From a local checkout, install dependencies and start Pi with the extension loaded from source:

```bash
npm install
pi -e ./src/index.ts
```

Run the type checker and unit tests (no model calls required):

```bash
npm run typecheck
npm test
```

To run the tests in temporary Pi and cache directories without copying credentials:

```bash
npm run pi:isolated -- --test --clean --no-auth
```

See the [development-only loop skill](.agents/skills/pi-autotune-dev/SKILL.md) for the unattended `/learn` dogfooding loop (repo-local only, not shipped in the npm package), the [research protocol](research/PROGRAM.md) for offline evaluation procedures, the [changelog](CHANGELOG.md) for release history, and the [roadmap](ROADMAP.md) for milestone status.
