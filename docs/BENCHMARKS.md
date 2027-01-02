# Benchmarks (`pi-autoharness`)

We evaluate `pi-autoharness` periodically against third-party, real-world tasks from [Terminal-Bench 2.0](https://github.com/harbor-framework/terminal-bench) using the [Harbor](https://github.com/harbor-framework/harbor) evaluation runner and rootless Podman containers. All benchmark scripts, task runners, and logs live outside this repository so no test datasets or graders are ever bundled with `pi-autoharness`.

**How every benchmark is run:**
1. **Base arm:** Stock Pi (`@earendil-works/pi-coding-agent`) runs each task with a fixed turn cap (`35` turns) and thinking level (`low`).
2. **Grader-blind `/learn`:** On failed base tasks, `pi-autoharness` runs `/learn` inside fresh task containers with `bubblewrap` sandboxing and **no `/tests/` directory mounted** (`task.check` is stripped). Accepted lessons are saved only to a per-task Experience Library (no static global rules).
3. **Post-`/learn` arm:** Pi runs with `pi-autoharness` loaded and that Experience Library mounted. For each prompt, `pi-autoharness` automatically checks whether a library entry matches; matching prompts load only the supported skills, verified lessons, and (when opted in) scoped extensions for that entry, while unrelated prompts run with zero injected bytes.

All numbers below report **both gains and losses** as measured by Terminal-Bench's own automated verifiers. See the [Harbor documentation](https://github.com/harbor-framework/harbor) for benchmark definitions such as `Pass@k` and trial execution.

---

## 2027-01-01 — `pi-autoharness` `0.7.0` (`b805524`)

- **Suite:** `terminal-bench@2.0` via `harbor 0.32.0` (Docker)
- **Pi settings:** `max_turns = 35`, `reasoning_effort = low`
- **Models:** `openrouter/openai/gpt-oss-120b` worker, `openrouter/deepseek/deepseek-v4.1-flash` improver (`enableExtensions = true`)

### Paired `6`-run study across 4 diverse domains (`24` runs/arm)

From a screen across fresh Terminal-Bench 2.0 domains, we ran grader-blind `/learn` inside isolated `bubblewrap` containers (with `/tests/` unmounted) and then ran paired **6 runs per task per arm** (`24` base runs vs. `24` post-`/learn` runs) on the 4 tasks that showed signal in initial screening:

| Task | Base Pi | Post-`/learn` Pi | Change | Result | Avg turns | Avg cost | Wire T1 tokens | What `/learn` built & observed |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| `pypi-server` | `0/6` (`0%`) | **`6/6` (`100%`)** | `+100` pts | Gain | `8.5 → 16.0` | `$0.0010 → $0.0024` | `1331 → 1985` (`6/6` inj) | Authored `APPEND_SYSTEM.md` + `TOOL_GUIDANCE.md` (detached daemon launch, bounded readiness poll, redirected log inspection, end-to-end `pip install` check). Two-sided Fisher exact `p = 0.0022` (`5/6` = `83.3%`, `p = 0.0152` excluding 1 run whose background server held stdout until `AgentTimeoutError` while passing verification). |
| `vulnerable-secret` | `0/6` (`0%`) | **`4/6` (`66.7%`)** | `+66.7` pts | Gain | `22.2 → 26.0` | `$0.0058 → $0.0064` | `1214 → 2273` (`6/6` inj) | Authored `skills/binary-secret-triage/SKILL.md` + `scripts/pwnfeed.py` + `TOOL_GUIDANCE.md` + `GUARDRAILS.md` (`objdump -d` disassembly + Python binary payloads instead of broken shell `printf`). Opened `SKILL.md` on `3/6` runs, `0` timeouts (vs `1` at base). Two-sided Fisher exact `p = 0.0606`. |
| `kv-store-grpc` | `3/6` (`50.0%`) | **`4/6` (`66.7%`)** | `+16.7` pts | Gain | `6.8 → 10.2` | `$0.0012 → $0.0021` | `1409 → 1822` (`6/6` inj) | Authored `GUARDRAILS.md` + `APPEND_SYSTEM.md` + `skills/grpc-service-delivery/SKILL.md` (live round-trip verification checklist). Two-sided Fisher exact `p = 1.0000`. |
| `cancel-async-tasks` | `2/6` (`33.3%`) | **`3/6` (`50.0%`)** | `+16.7` pts | Gain | `1.8 → 4.5` | `$0.0003 → $0.0009` | `1256 → 1377` (`6/6` inj) | Authored live `extensions/verify-before-finish.ts` + `MEMORY.md` + `APPEND_SYSTEM.md`. Extension fired live on `5/6` runs via scoped dispatch, blocking premature untested quits (`1.8 → 4.5` avg turns). Two-sided Fisher exact `p = 1.0000`. |
| **Total (`24` runs/arm)** | **`5/24` (`20.8%`)** | **`17/24` (`70.8%`)** | **`+50.0` pts** | **4 gains, 0 losses** | **`9.8 → 14.2`** | **`$0.0021 → $0.0030`** | **`24/24` injected** | **Two-sided Fisher exact `p = 0.0012`** (`16/24` = `66.7%`, `p = 0.0031` excluding the 1 `pypi-server` timeout-but-pass run). |

**Screening notes (full accounting):** During screening prior to the `k=6` runs above, grader-blind `/learn` cleanly declined to promote unproven entries on `gcode-to-text`, `multi-source-data-merger`, `constraints-scheduling`, and `dna-insert`; promoted entries that stayed `0/2` in initial `k=2` checks on `polyglot-c-py` (missing `python3` in base image), `crack-7z-hash` (authored `extensions/deliverable-check.ts`), and `fix-code-vulnerability` (cut edit turns `31 → 10` but missed verifier); and skipped `financial-document-processor` on zero-settle ref1.

---

## 2027-01-01 — `pi-autoharness` `0.4.10` (`56c7bf8`)

- **Suite:** `terminal-bench@2.0` via `harbor 0.32.0` (Podman)
- **Pi settings:** `max_turns = 35`, `reasoning_effort = low`

### 1. Paired `6`-run study on failed tasks (`openrouter/openai/gpt-oss-120b` worker, `openrouter/deepseek/deepseek-v4.1-flash` improver)

From an 11-task baseline screen, we ran grader-blind `/learn` (with extensions enabled) on the failing tasks and then ran a fresh paired **6 runs per task per arm** (`18` base runs vs. `18` post-`/learn` runs, `0` crashes) on all three tasks that produced library entries:

| Task | Base Pi | Post-`/learn` Pi | Change | Result | Avg steps | Avg cost | What `/learn` built & what happened |
| --- | ---: | ---: | ---: | --- | ---: | ---: | --- |
| `db-wal-recovery` | `0/6` (`0%`) | **`6/6` (`100%`)** | `+100` pts | Gain | `15.3 → 16.2` | `$0.0020 → $0.0029` | Learned copy-first `sqlite-wal-recovery` skill + decoder script. Model opened the skill on `6/6` runs (`5/6` pure copy-first passes; `1/6` recovered via session snapshot after deleting the original WAL). Two-sided Fisher exact `p = 0.0022`. |
| `regex-log` | `0/6` (`0%`) | **`1/6` (`17%`)** | `+17` pts | Gain | `2.8 → 23.7` | `$0.0004 → $0.0078` | Learned `pattern-run-check.ts` extension. Fired live on `6/6` runs via scoped extension dispatch, preventing the model from quitting untested after 3 steps and turning `0/6` into `1/6`. |
| `log-summary-date-ranges` | `0/6` (`0%`) | `0/6` (`0%`) | `0` pts | Tie | `6.2 → 7.5` | `$0.0010 → $0.0019` | Reflection marked the unread skill unproven, so live retrieval filtered it out instead of injecting unsupported prose. |
| **Total (`18` runs/arm)** | **`0/18` (`0.0%`)** | **`7/18` (`38.9%`)** | **`+38.9` pts** | **2 gains, 0 losses, 1 tie** | **`8.1 → 15.8`** | **`$0.020 → $0.076` total** | **Two-sided Fisher exact `p = 0.0076`** (`6/18` = `33.3%`, `p = 0.0191` excluding the 1 snapshot-assisted pass). |

### 2. Selectivity & non-regression across all 11 easy/medium tasks (`openrouter/openai/gpt-oss-120b`, `2` runs/task)

Tested across 11 Terminal-Bench 2.0 tasks (`cancel-async-tasks`, `constraints-scheduling`, `db-wal-recovery`, `fix-code-vulnerability`, `fix-git`, `git-leak-recovery`, `kv-store-grpc`, `log-summary-date-ranges`, `multi-source-data-merger`, `nginx-request-logging`, `regex-log`; `22` runs per arm, `0` crashes):

| Run | Commit | Pass rate | Avg steps | Avg tool errors | Total cost | Notes |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Base Pi | — | `40.9%` (`9/22`) | `11.3` | `2.09` | `$0.079` | Baseline on stock Pi |
| Post-`/learn` (before evidence filter) | `9e06939` | `45.5%` (`10/22`, `+4.5` pts, `p = 1.00`) | `10.0` | `1.73` | `$0.045` | `2` gains, `1` loss, `8` ties; `-43%` cost |
| Post-`/learn` (strict evidence filter, copy-first WAL skill) | `505ebbd` | `27.3%` (`6/22`, `-13.6` pts, `p = 0.45`) | `10.4` | `1.82` | `$0.064` | **`0/20` false-positive injections** on the 10 non-matching tasks; `db-wal-recovery` improved `0/2 → 1/2`, while the 10 un-injected tasks swung `9/20 → 5/20` from normal `2`-run sampling noise on identical prompts |

### 3. Strong model checks (`openrouter/deepseek/deepseek-v4.1-flash`, `2` runs/task)

- **Easy/medium `12`-task non-regression (`24` runs/arm, zero-shot library):**
  - Base: `87.5%` (`21/24`, `2` verifier timeouts on `query-optimize`) → Post-`/learn`: **`91.7%` (`22/24`, `+4.2` pts)** (`100%` across all 11 non-timeout tasks; `1` gain on `cancel-async-tasks`, `0` losses; `$0.21` total).
- **Hard `12`-task suite (`9e06939`, `24` base runs vs. `23` finished post-`/learn` runs + `1` hung OCaml container):**
  - Tasks: `adaptive-rejection-sampler`, `break-filter-js-from-html`, `build-cython-ext`, `circuit-fibsqrt`, `custom-memory-heap-crash`, `extract-elf`, `feal-differential-cryptanalysis`, `fix-ocaml-gc`, `make-mips-interpreter`, `path-tracing`, `polyglot-rust-c`, `write-compressor`.
  - Base: `70.8%` (`17/24`, `0` crashes) → Post-`/learn`: **`66.7%` (`16/23`, `-4.2` pts, `p = 1.00`, statistically flat; `1` gain, `2` losses, `9` ties)**.
  - Efficiency improved slightly: average steps `21.4 → 20.3`, average tool errors `1.67 → 1.26`, total cost `$0.638 → $0.578`.
  - **Honest breakdown of what did and didn't work on `hard-12`:**
    - Zero regressions from prompt bloat on the 7 already-passing unrelated tasks (`13/14` passed; the 1 miss was a 900-second timeout on `write-compressor`).
    - On `extract-elf` (`1/2 → 0/2`), inspecting the logs revealed that the single passing Base run had fetched the Terminal-Bench reference solution from GitHub, whereas the learned guardrail stopped the post-`/learn` run from hunting for answer keys.
    - On `make-mips-interpreter`, re-testing after adding scoped library extension dispatch (`d04ea03`) confirmed that the learned `progress-nudge.ts` extension fired live at Turn 5 on `2/2` runs (passing `test_frame_bmp_exists` on `1/2`, up from `0/3` checks before, though still `0/2` overall).
    - Takeaway: on genuinely hard tasks with hidden interface contracts (`adaptive-rejection-sampler`, `make-mips-interpreter`), grader-blind `/learn` trims tool errors and cost but does not yet produce reliable pass-rate gains on a single pass.

---

## Reproducing

Install [Harbor](https://github.com/harbor-framework/harbor) and Podman/Docker in a separate workspace outside this repo, then run Base Pi vs. a thin Harbor `Pi` subclass that mounts your learned `~/.pi/agent/pi-autoharness/library/` and registers `src/index.ts` in `settings.json`:

```bash
# Base Pi arm
harbor run -d terminal-bench@2.0 -e podman -a pi \
  -m openrouter/openai/gpt-oss-120b -k 6 -n 6 \
  --ak reasoning_effort=low --ak max_turns=35 \
  -i db-wal-recovery -i log-summary-date-ranges -i regex-log
```

Always keep `/tests/` unmounted during `/learn` and verify wire-level delivery (Turn-1 input token counts and actual `SKILL.md` reads), since sibling CLI extensions that override `systemPrompt` can mask prompt edits in session transcripts.
