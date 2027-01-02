# pi-autoharness

**`/learn` for [Pi](https://docs.earendil.com/pi/latest/): automatically turn rough coding sessions into reusable skills, helper scripts, and guardrails without changing your model weights.**

When Pi repeats a mistake or struggles on a task, run `/learn`. `pi-autoharness` implements **Harness²** (*Recursive Agent Harnessing for an Open World*, [arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)): it replays the session inside a sandboxed scratch copy without looking at any test suite, builds and probes candidate harness edits around your frozen model, compares deliverables blindly against the unmodified baseline, and saves verified executable components into your local Experience Library.

On future prompts, matching lessons load for that run only. Unrelated prompts run with zero injected tokens.

```bash
pi install npm:pi-autoharness
```

On Linux, install `bubblewrap` for sandboxed runs; on macOS, built-in `sandbox-exec` (Seatbelt) works out of the box with no extra install. On first run, it asks once which model should review runs and propose improvements (using the same model you code with works well, or pair a fast/local daily model with a sharper reviewer).

https://github.com/user-attachments/assets/90c5aec1-3503-4666-88f5-936980d22633

*57s demo (`gpt-oss-120b` worker): Base Pi recovers only 3/6 rows from `orders.db` → `/learn` runs sandboxed in `bubblewrap` and saves `sqlite-wal-recovery` → on an unseen `billing/invoices.db`, the same frozen model auto-loads the skill and recovers all 6/6 rows untouched.*

## How It Works

![How Harness² works](docs/learn-flow.svg)

1. **Use Pi normally.** When Pi hits repeated tool friction during a live turn, `pi-autoharness` notifies you that the session is worth capturing.
2. **Run `/learn`.** Confirm the estimated worker runs and improver sessions before starting. `pi-autoharness` replays the session in a sandboxed scratch copy (`bubblewrap` on Linux, `sandbox-exec` on macOS), proposes and probes targeted harness components, and compares rendered deliverables blindly against the unmodified base run.
3. **Review before saving.** You see the full staged component files and `EXPERIENCE.md` in the report before approving. Nothing touches your global system prompt, and `/learn undo` reverts the last save anytime.
4. **Automatic scoped retrieval.** Before future prompts start, `pi-autoharness` checks your Experience Library (`~/.pi/agent/pi-autoharness/library/`):
   - Matching entries mount their skills and concise guidance for **that run only** (shown in the footer as `library: <entry>`) and record live-run tool errors and user aborts so troubled lessons are flagged in `/learn library`.
   - Unrelated prompts receive zero injection. You do not need to run `/reload`.

### Worker vs. Improver Models

Following Harness², `pi-autoharness` separates the **worker** (the frozen model that solves your tasks) from the **improver** (the model that reads trajectories and diffs, proposes and composes harness edits, chooses among deliverables blindly, and updates the Experience Library). Both setups work:

- **Same model for both (`worker == improver`):** Works well when your daily model is strong at careful code review and diff auditing (Harness² demonstrates self-improvement with no stronger-editor requirement).
- **Split worker + improver:** Often the best cost/quality trade-off when you code with a fast, inexpensive, or local model — keep that fast model as `worker`, and pick a sharper reasoning model as `improver` so rollout audits, blind deliverable selection, and reflection stay thorough while everyday work stays fast and cheap.

Switch either model anytime with `/learn model`, or set them in `~/.pi/agent/pi-autoharness/config.json`:

```json
{
  "worker": "openrouter/openai/gpt-oss-120b",
  "improver": "openrouter/openai/gpt-5.4-mini"
}
```

## What `/learn` Actually Builds (Benchmarks)

Evaluated grader-blind on third-party [Terminal-Bench 2.0](https://github.com/harbor-framework/terminal-bench) tasks via [Harbor](https://github.com/harbor-framework/harbor) (strictly outside this repo, with `/tests/` unmounted during `/learn`):

| Task / Study | Base Pi | After `/learn` | What `/learn` built & observed |
| --- | ---: | ---: | --- |
| `db-wal-recovery` (`gpt-oss-120b`, 6 runs/arm) | `0/6` (`0%`) | **`6/6` (`100%`)** | **Skill + script:** authored a copy-first `sqlite-wal-recovery` skill and decoder script; opened on `6/6` runs (`p = 0.0022`, `$0.0029/run`). |
| `pypi-server` (`gpt-oss-120b`, 6 runs/arm) | `0/6` (`0%`) | **`6/6` (`100%`)** | **Workflow & tool guidance:** authored detached daemon-launch, bounded readiness polling, log inspection, and end-to-end `pip install` rules (`p = 0.0022`, `$0.0024/run`). |
| `vulnerable-secret` (`gpt-oss-120b`, 6 runs/arm) | `0/6` (`0%`) | **`4/6` (`66.7%`)** | **Skill + helper script + guardrails:** authored `binary-secret-triage/SKILL.md`, `pwnfeed.py`, and Python payload guidance replacing broken shell `printf` (`$0.0064/run`). |
| `cancel-async-tasks` (`gpt-oss-120b`, 6 runs/arm) | `2/6` (`33.3%`) | **`3/6` (`50.0%`)** | **Live Pi extension:** authored `extensions/verify-before-finish.ts`, which fired live on `5/6` runs to block premature untested quits (`1.8 -> 4.5` avg turns). |
| Paired 4-task study total (`24` runs/arm) | `5/24` (`20.8%`) | **`17/24` (`70.8%`)** | **4 gains, 0 losses (`+50.0` pts, `p = 0.0012`)** across `pypi-server`, `vulnerable-secret`, `kv-store-grpc` (`3/6 -> 4/6`), and `cancel-async-tasks`. |
| Local 35B cross-model transfer (`qwen4-35b`) | `51.6%` | **`83.5%` (`+31.9` pts)** | Reused a 2-entry library learned by DeepSeek Flash with zero regressions. |
| Selectivity on 10 unrelated tasks (`20` runs) | — | **`0/20` false injections** | Non-matching prompts ran untouched with zero extra tokens. |

See [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for full dated results and reproduction commands.

## How `pi-autoharness` Compares to Other Ways to Improve Pi

| Option | How it works | Produces | Key trade-off |
| --- | --- | --- | --- |
| **Hand-written `AGENTS.md` / `SKILL.md`** | You write and maintain rules by hand | Whatever you author | Zero compute cost, but manual and global rules bloat every prompt. |
| **Session-memory plugins** | Summarizes past transcripts or tool errors | Memory notes, rules, or skills | Low compute cost, but no sandboxed replay to verify fixes actually work. |
| **Test-driven optimizers** (DSPy, GEPA) | Hill-climbs against a score script | Prompts, code, or configs | Rigorous, but requires a labeled dataset or automated grader. |
| **`pi-autoharness` (`/learn`)** | Replays rough sessions in a sandbox (no tests), selects winning diffs blindly | Scoped skills, scripts, guardrails, subagents, opt-in `.ts` extensions | Costs replay tokens during `/learn`, with zero prompt bloat on unrelated tasks (`0/20` false injections). |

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

**Sandboxing required by default.** Pi runs replays in isolated scratch copies:
- **Linux (`bubblewrap`):** the system is read-only, the home directory gets a temporary writable layer, and the kernel cleans up child processes when the sandbox exits.
- **macOS (`sandbox-exec` / Seatbelt):** works out of the box with zero extra installs; writes are restricted to the scratch copy, hidden paths (original repo, graders, sessions, library) are denied read/write access, and extension canaries run loopback-only.

If neither `bubblewrap` (Linux) nor `sandbox-exec` (macOS) is available, `/learn` **refuses to run** unless you explicitly opt in with `/learn --allow-unsandboxed` or `"allowUnsandboxed": true` in `config.json`. Prompts are replayed verbatim (including absolute file paths), so an unsandboxed replay runs with your user permissions and can overwrite real files outside the scratch copy. Both the start notice and final report prominently flag unsandboxed runs. Also, `/learn` replays your session's prompts with network access enabled, so avoid running `/learn` on sessions that mutated external or live systems (deploys, publishes, external APIs).

**Staged library updates, full review before saving.** `/learn` stages Experience Library changes and asks before saving them to `~/.pi/agent/pi-autoharness/library/`, printing the full staged component files and `EXPERIENCE.md` in the report. Saving merges only the entries changed by the job so mid-job retirements or additions from other sessions are not undone. `/learn undo` restores the previous library backup, and `/learn library retire <entry>` stops a lesson from loading immediately.

**Model requests.** A local proxy limits concurrent requests per provider across the processes a job starts. The default is one request at a time for local servers and four for cloud providers.

### Where files live

| Location | Contents |
| --- | --- |
| `~/.pi/agent/pi-autoharness/config.json` | Model choices, request limits, and other extension settings |
| `~/.pi/agent/pi-autoharness/library/` | Reusable lessons, the library index, and archived entries |
| `~/.pi/agent/pi-autoharness/reports/` | Job reports and diffs |
| `~/.pi/agent/pi-autoharness/backups/` | Backups for `/learn undo` |
| `~/.cache/pi-autoharness/` | Scratch workspaces and run logs. If set, `XDG_CACHE_HOME` replaces `~/.cache`. |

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

Each entry under `~/.pi/agent/pi-autoharness/library/<entry>/harness/` can store reusable components that load on demand when a future prompt matches:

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

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, sandboxed test commands, and the external Harbor benchmarking workflow. See [CHANGELOG.md](CHANGELOG.md) for release history and [ROADMAP.md](ROADMAP.md) for milestone status.
