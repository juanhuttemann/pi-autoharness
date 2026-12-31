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

## Validation

Earlier versions (`v0.1.x`) consolidated lessons into one permanent global `~/.pi/agent/APPEND_SYSTEM.md`, which regressed unseen tasks by 2.7–3.8 points (matching Figure 7 of the Harness² paper). That is why `pi-autotune` saves lessons to a per-task Experience Library and only injects entries when a prompt matches.

We benchmarked the actual end-to-end `/learn` → auto-retrieve flow (`research/eval_learn_flow.ts`) on `openrouter/deepseek/deepseek-v4.1-flash-1214` (same model as worker and improver, `bubblewrap`-sandboxed, graders stripped during `/learn` and run afterward):

- **Restraint on clean sessions:** On 4 clean tasks (`b24`, `b30`, `b32`, `b36`), `/learn` kept the base harness on 4/4 and wrote **0 library entries** ($0.07 total).
- **Learning from a real failure:** On 4 harder tasks (`b37`, `b28`, `b38`, `b39`, $0.18 total), `/learn` diagnosed `b37`'s giant-heredoc abort and saved `APPEND_SYSTEM.md` + `TOOL_GUIDANCE.md` without grader access.
- **Single-pass live retrieval (`pi -e ./src/index.ts`, zero extra LLM calls, 32 interleaved runs, $0.26 total):**

| Group | Runs/arm | Injected | Bare mean | With library |
| --- | ---: | :---: | ---: | ---: |
| Recurring hard task (`b37`) | 3 | 3/3 | 8.7% | **97.1%** |
| Related held-out tasks (`b30`, `b38`, `b39`) | 9 | 9/9 | 89.1% | 89.1% |
| Unrelated control tasks (`b12`, `b14`, `b26`, `b29`) | 4 | **0/4** | 100.0% | 96.4% |

The unrelated control tasks received zero injected prompt bytes (`6/7` on `b26` was normal single-run variance with identical prompts). See [docs/HARNESS2_VALIDATION.md](docs/HARNESS2_VALIDATION.md) for per-task scores, scope limits, and the command to reproduce.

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

### Continuous `/learn` Dogfooding Loop

To continuously harden `pi-autotune` against real models and real tasks using only `pi` and a local git checkout of this repo (the repo-local workflow in [`.agents/skills/pi-autotune-dev/SKILL.md`](.agents/skills/pi-autotune-dev/SKILL.md), excluded from the published npm package):

1. Make sure you have a local git checkout with `npm install` done, Linux `bubblewrap` (`bwrap`) installed, git push auth configured, and provider credentials in `~/.pi/agent/auth.json`.
2. Start **plain `pi` without extensions** in the repo root (using a strong coding model as the outer engineer, and passing `--no-extensions` so the extension under test never hooks your outer dev session):

```bash
pi --no-extensions
```

3. **Copy-paste this prompt:**

```text
Follow `.agents/skills/pi-autotune-dev/SKILL.md` (Section 1) and run the continuous,
fully unattended `/learn` dogfooding loop on this repo.

Setup (before Cycle 1):
- Run a quick preflight check (git checkout of pi-autotune, `node_modules` installed,
  `bwrap --version`, `~/.pi/agent/auth.json` present; report anything missing).
- Ask me which `--worker` and `--improver` models (`provider/model` IDs) I want to use
  inside `/learn` (they can be the same model, or a fast/cheap worker paired with a
  stronger improver). Once I confirm the models, run the loop unattended without pausing
  again.

Rules:
- Treat `research/references/paper-method.md` and Harness² (arXiv:2610.14224v1) as the
  bible: no grader scores or verdicts may ever steer `/learn`; keep deliverable selection
  harness-blind and per-task Experience Library isolation intact.
- Never touch live `~/.pi/agent` or `~/.cache/pi-autotune`; isolate `PI_CODING_AGENT_DIR`,
  `PI_AGENT_DIR`, `XDG_CACHE_HOME`, and scratch workspaces under `/var/tmp/pi-autotune-dogfood/`
  (copying only `auth.json`, and `models.json` if present, into the isolated agent dir)
  so Linux `bubblewrap` overlayfs works cleanly.
- Rotate domains (greenfield, bug-fix, CLI, concurrency, multi-turn steered sessions,
  chained `/learn` over the accumulated library) using stdlib test runners (`node --test`,
  `go test -race`, `python3 -m unittest`). Scale difficulty up one notch after passing
  cycles (or back a notch if out of reach).
- After model setup, never pause to ask for confirmation: diagnose every bug, validator
  or prompt friction, retrieval misfire, or budget abort in `src/` or `prompts/`, add
  regression tests, verify same-task + unseen-task transfer, and evolve
  `.agents/skills/pi-autotune-dev/SKILL.md` when new operational lessons appear.
- Proactively commit and push verified fixes to `origin` whenever
  `npm run typecheck && AUTOTUNE_REQUIRE_SANDBOX=1 npm test` passes with 0 failures and
  0 skips (honor `.githooks/commit-msg` with plain commit messages, no AI trailers; never
  tag releases, publish to npm, or modify frozen files in `research/manifest.json`).
```

See the [research protocol](research/PROGRAM.md) for offline benchmark evaluation procedures, the [changelog](CHANGELOG.md) for release history, and the [roadmap](ROADMAP.md) for milestone status.
