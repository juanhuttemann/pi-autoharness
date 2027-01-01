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

### Worker vs. Improver Models

Following Harness², `pi-autotune` separates the **worker** (the frozen model that solves your tasks) from the **improver** (the model that reads trajectories and diffs, proposes and composes harness edits, chooses among deliverables blindly, and updates the Experience Library). Both setups work:

- **Same model for both (`worker == improver`):** Works well when your daily model is strong at careful code review and diff auditing (Harness² demonstrates self-improvement with no stronger-editor requirement).
- **Split worker + improver:** Often the best cost/quality trade-off when you code with a fast, inexpensive, or local model — keep that fast model as `worker`, and pick a sharper reasoning model as `improver` so rollout audits, blind deliverable selection, and reflection stay thorough while everyday work stays fast and cheap.

Switch either model anytime with `/learn model`, or set them in `~/.pi/agent/pi-autotune/config.json`:

```json
{
  "worker": "openrouter/openai/gpt-oss-120b",
  "improver": "openrouter/openai/gpt-5.4-mini"
}
```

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

## Benchmarks

We test `pi-autotune` against third-party [Terminal-Bench 2.0](https://github.com/harbor-framework/terminal-bench) tasks via [Harbor](https://github.com/harbor-framework/harbor) and Podman (kept completely outside this repo; `/tests/` is never mounted during `/learn`, and lessons are stored only in the per-task Experience Library with zero static global rules).

**Latest results — 2027-01-01 (`pi-autotune` `0.4.10`, commit `56c7bf8`):**

| Benchmark | Model (worker) | Runs/arm | Base Pi | Post-`/learn` Pi | Change | Honest notes |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| 3 learned tasks (`db-wal-recovery`, `regex-log`, `log-summary-date-ranges`) | `gpt-oss-120b` | `18` (`6`/task) | `0.0%` (`0/18`) | **`38.9%` (`7/18`)** | **`+38.9` pts** (`p = 0.0076`) | `db-wal-recovery` `0/6 → 6/6` (`5/6` pure copy-first + `1/6` snapshot recovery), `regex-log` `0/6 → 1/6` (learned extension fired `6/6`), `log-summary-date-ranges` `0/6 → 0/6` |
| 11-task selectivity & non-regression check | `gpt-oss-120b` | `22` (`2`/task) | `40.9%` (`9/22`) | `45.5%` (`10/22`) / `27.3%` (`6/22`) | `+4.5` / `-13.6` pts (`p ≥ 0.45`) | `0/20` false-positive injections on non-matching tasks; lower steps (`11.3 → 10.4`), errors (`2.09 → 1.82`), and cost (`$0.079 → $0.064`); `2`-run swings come from sampling noise on identical un-injected prompts |
| 12 easy/medium tasks (zero-shot library) | `deepseek-v4.1-flash` | `24` (`2`/task) | `87.5%` (`21/24`) | `91.7%` (`22/24`) | `+4.2` pts | `1` gain, `0` losses (`100%` across 11 non-timeout tasks) |
| 12 hard tasks | `deepseek-v4.1-flash` | `24` vs. `23` | `70.8%` (`17/24`) | `66.7%` (`16/23`) | `-4.2` pts (`p = 1.00`) | Statistically flat (`1` gain, `2` losses, `9` ties); fewer steps (`21.4 → 20.3`), fewer tool errors (`1.67 → 1.26`), lower cost (`$0.638 → $0.578`) |

See [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for full per-task tables, caveats (gains and losses), and reproducible Harbor commands.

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

On Linux with `bubblewrap` installed, enforce the full sandbox and real-Pi extension suite (fails instead of skipping if `bwrap` is unavailable):

```bash
npm run typecheck && AUTOTUNE_REQUIRE_SANDBOX=1 npm test
```

To run the tests in temporary Pi and cache directories without copying credentials:

```bash
npm run pi:isolated -- --test --clean --no-auth
```

### Development & Benchmarking Workflow

Repo-local development guidelines live in [`.agents/skills/pi-autotune-dev/SKILL.md`](.agents/skills/pi-autotune-dev/SKILL.md) (excluded from the published npm package) and pair two loops:

1. **External battle-tested benchmarks (outside this repo):** Periodically run paired Base → grader-blind `/learn` (no `/tests/` mounted) → Post-`/learn` A/B runs on real third-party suites (such as `terminal-bench@2.0` via [Harbor](https://github.com/harbor-framework/harbor) + Podman/Docker) to expose real OS/container, retrieval, and sibling-extension bugs and verify genuine pass-rate gains.
2. **Targeted local `/learn` repros:** Use isolated scratch runs under `/var/tmp/pi-autotune-dogfood/` for fast 2-minute repros of specific Harness² surfaces (`extensions`, `sub_agents`, `skills`, `scripts`, `prompts`, chained `/learn`, and wire-level checks alongside sibling `{ systemPrompt }` extensions).

To run this workflow from a plain `pi --no-extensions` session in the repo root (so the extension under test never hooks your outer dev session), copy-paste:

```text
Follow `.agents/skills/pi-autotune-dev/SKILL.md` to harden and benchmark `pi-autotune`.

Setup (before Cycle 1):
- Run a quick preflight check (git checkout of pi-autotune, `node_modules` installed,
  `bwrap --version`, `~/.pi/agent/auth.json` present, plus `harbor --version` and
  `podman`/`docker` if running external benchmarks; report anything missing).
- Ask me which `--worker` and `--improver` models (`provider/model` IDs) I want to use,
  and whether to run the external Harbor benchmark loop (Section 1) or targeted local
  repros (Section 2). Once I confirm, run unattended without pausing again.

Rules:
- Treat `research/references/paper-method.md` and Harness² (arXiv:2610.14224v1) as the
  bible: never mount `/tests/` or let grader scores steer `/learn`; keep deliverable
  selection harness-blind and per-task Experience Library isolation intact.
- Keep all external Harbor adapters, job logs, and test arms strictly outside this repo
  (e.g. `~/pi-autotune-bench/`), and isolate local scratch runs (`PI_CODING_AGENT_DIR`,
  `PI_AGENT_DIR`, `XDG_CACHE_HOME`) under `/var/tmp/pi-autotune-dogfood/` without ever
  touching live `~/.pi/agent` or `~/.cache/pi-autotune`.
- Always verify wire-level delivery (Turn-1 input tokens, actual `SKILL.md`/script reads,
  scoped extension dispatch, and coexistence with sibling `{ systemPrompt }` extensions)
  — never rely on session transcripts alone.
- Diagnose every real bug, container/sandbox edge case, prompt/validator friction, or
  retrieval misfire in `src/` or `prompts/`, add focused regression tests, and evolve
  `.agents/skills/pi-autotune-dev/SKILL.md` when new operational lessons appear.
- Proactively commit and push verified fixes to `origin` whenever
  `npm run typecheck && AUTOTUNE_REQUIRE_SANDBOX=1 npm test` passes with 0 failures and
  0 skips (honor `.githooks/commit-msg` with plain commit messages, no AI trailers; never
  tag releases, publish to npm, or modify frozen files in `research/manifest.json`).
- When a clean external benchmark pass finishes, update `docs/BENCHMARKS.md` and
  `README.md` with plain-English dated results (version, commit SHA, gains AND losses,
  steps, tool errors, cost, and reproducible Harbor command).
```

See the [research protocol](research/PROGRAM.md) for offline benchmark evaluation procedures, the [changelog](CHANGELOG.md) for release history, and the [roadmap](ROADMAP.md) for milestone status.
