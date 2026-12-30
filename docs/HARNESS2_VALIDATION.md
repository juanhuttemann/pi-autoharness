# True Harness² Empirical Validation (`pi-autotune`)

This report documents the empirical pivot from static global overlays (`v0.1.1`/`v0.1.2`) to faithful per-task **Harness²** ([arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)) — exposed to Pi users as `/solve`, `/solve --deep`, and fast `/adapt` alongside `/learn`.

All experiments below ran on the same frozen local model (`qwen4-35b-a3b-unlocked`) for both worker and improver (`--concurrency 4`), with `task.check` strictly stripped during solve/adapt and graded afterward inside the network-less `bubblewrap` grader (`safeGrade`).

---

## 1. Why static global overlays failed (reproducing Paper Figure 7)

Across three independent studies (`study-v1`, `study-v2`, and `study-v3` baseline on `eval-v2`), training on 3 tasks and consolidating into a single static global `APPEND_SYSTEM.md` / skill overlay pasted blindly onto 9 unrelated unseen `DEV` tasks consistently trailed the bare model:

| Study | Evaluator | Bare model (`empty`) | Static global overlay | Delta | Root cause |
|---|---|---:|---:|---:|---|
| `study-v1` (final) | `eval-v1` (`20`-turn cap) | 78.2% | 74.4% | −3.8 pts | Training burnouts + formatting overfitting |
| `study-v2` (final, `v0.1.2`) | `eval-v1` (`20`-turn cap) | 77.8% | 75.1% | −2.7 pts | −60% `/learn` tokens, 0 burnouts, still blind global prompt |
| `study-v3` baseline (`v0.1.2`) | `eval-v2` (`t13-http-router`) | 77.9% | 74.1% | −3.8 pts | Budget cutoffs rose `56% → 69%` (9-for-9 correlation with task loss) |

Re-reading `arXiv:2610.14224v1` explained why:
1. **Harness² has no static global consolidator.** Every task $q_t$ runs **Propose → Probe → Compose** *for that task* using a growing Experience Library (§2.1–§2.3).
2. **Appendix F & Figure 7** explicitly showed that blind zero-shot refinement without target-task execution degrades Code (`73.4% → 63.2%`, −10.2 pts) and Web (`69.9% → 65.0%`, −4.9 pts).
3. **Appendix H** explicitly encourages encoding verified workspace facts (`"In this workspace, ..."`) into the task-local harness — whereas `pi-autotune`'s global `forbidden` tripwire banned them.
4. **Table 3** showed removing dual `inv` + `dom` scoping drops −2.9 to −3.7 pts, and **Table 1** showed Code tasks take ~30 steps (our old `20`-turn cap choked 56% of bare runs).

---

## 2. Architecture implemented on `feat/true-harness2`

- **`Job.solveTask` (`/solve` & `/solve --deep`)**: Dual `inv` + `dom` scoped editors (`SCOPES = ["inv", "dom"]`), Appendix H task-scoped prompt (`prompts/editor_task.md`) allowing verified workspace facts while keeping hidden grader leak guards enforced, `F11` unusable ref/probe filtering + single retry, mechanical `context/SUMMARY.md` ref-vs-probe telemetry table for composers and selectors, `F10` mechanical safeguard (falling back to the cleanest non-capped probe or `ref1` if a merged `final1` crashes or hits a budget cap), and Experience Library reflection.
- **`Job.adaptTask` (`/adapt`)**: Fast Figure 7 task-conditioned adaptation — 1 bounded editor call (`prompts/adapt_task.md`) reads the new task + Experience Library, copies/adapts only relevant skills/scripts while stripping stale workspace facts, and executes once.

---

## 3. Full 9-Task `DEV` Sweep (`Base` vs. `/solve` vs. Fast `/adapt`)

Config: `maxTurns = 35`, `maxOutputTokens = 40000`, `k = 1`, growing Experience Library across the 9 `DEV` tasks; `/adapt` evaluated strictly leave-one-out (each task excluded from its own library index).

| Task | Base (`ref1`) | `/solve` (`k=1` + `F10`) | Fast `/adapt` (LOO) |
|---|---:|---:|---:|
| `b9-json-patch` | 100.0% (36t, cap) | **100.0%** (**8t**) | **100.0%** (10t) |
| `b13-cron` | 92.3% (32t) | 92.3% (36t, cap) | 92.3% (**17t**) |
| `b15-patch-apply` | 100.0% (10t) | **100.0%** (10t, `F10`) | **100.0%** (27t) |
| `b17-template` | 100.0% (10t) | 90.0% (27t) | **100.0%** (**7t**) |
| `b20-log-reducer` | 100.0% (13t) | **100.0%** (11t, `F10`) | 93.8% (8t) |
| `b21-state-machine` | 100.0% (15t) | **100.0%** (14t) | 94.4% (21t) |
| `b24-ledger-audit` | 100.0% (9t) | **100.0%** (18t) | **100.0%** (9t) |
| `b28-event-sourcing-migration` | 71.4% (28t, 9 err) | 71.4% (**13t**, 1 err) | 64.3% (22t) |
| `b29-go-dag-scheduler` | 0.0% (36t, cap) | **100.0%** (36t, `verify.sh`) | **100.0%** (36t) |
| **9-Task Mean** | **84.86%** (21.0t, 2/9 cap) | **94.86%** (**+10.00 pts**, 19.2t) | **93.87%** (**+9.01 pts**, **17.4t**, 1/9 cap) |

---

## 4. Multi-Replicate Hard-Task Confirmation (`b13`, `b17`, `b28`, `b29`)

Because bare `qwen4-35b-a3b` already saturates 5–6 of the 9 tasks at 100% under a 35-turn cap, we ran **5 fresh independent confirmation replicates** (each starting from an empty library) on the 4 hardest unsaturated tasks:
- **3 replicates of `/solve` (`k=1` + `F10`)** = 12 paired runs
- **2 replicates of `/solve --deep` (`k=2` parallel + anonymized selector + `F10`)** = 8 paired runs

### `/solve` (`k=1` + `F10`, `R=3`, 12 paired runs)

| Replicate | Base | `/solve` (`k=1`) | Delta | Avg Turns | Budget Hits |
|---|---:|---:|---:|---:|---:|
| Rep 1 | 59.15% | **64.15%** | **+5.00 pts** | 28.5 → 26.0 | 2/4 → 2/4 |
| Rep 2 | 57.27% | **73.52%** | **+16.25 pts** | 32.0 → 21.0 | 3/4 → 1/4 |
| Rep 3 | 55.93% | 55.93% | +0.00 pts | 26.2 → 26.2 | 2/4 → 2/4 |
| **Mean (`n=12`)** | **57.45%** | **64.54%** | **+7.08 pts** | **28.9 → 24.4** | **7/12 → 5/12** |

Win / Tie / Loss across 12 runs: **3 / 9 / 0** (tool errors `35 → 23`, −34%).

### `/solve --deep` (`k=2` parallel + anonymized selector + `F10`, `R=2`, 8 paired runs)

| Replicate | Base | `/solve --deep` (`k=2`) | Delta | Avg Turns | Budget Hits |
|---|---:|---:|---:|---:|---:|
| Rep 1 | 58.24% | **67.86%** | **+9.62 pts** | 34.2 → 19.2 | 3/4 → 1/4 |
| Rep 2 | 49.06% | **84.11%** | **+35.05 pts** | 28.5 → 17.0 | 2/4 → 0/4 |
| **Mean (`n=8`)** | **53.65%** | **75.98%** | **+22.33 pts** | **31.4 → 18.1** | **5/8 → 1/8** |

Win / Tie / Loss across 8 runs: **4 / 4 / 0** (tool errors `35 → 17`, −51%):
- `b13-cron`: `61.5% → 100.0%` (+38.5 pts, 36t→11t) and `92.3% → 100.0%` (+7.7 pts, 13t→5t)
- `b17-template`: `100.0% → 100.0%` (36t→8t) and `20.0% → 90.0%` (+70.0 pts, 36t→8t)
- `b28-event-sourcing-migration`: `71.4% → 71.4%` (29t→22t) and `71.4% → 71.4%` (`KEEP_BASE`)
- `b29-go-dag-scheduler`: `0.0% → 0.0%` and `12.5% → 75.0%` (+62.5 pts, 36t→26t)

### Combined All 20 Hard-Task Confirmation Runs (`R=3` `k=1` + `R=2` `k=2`)

- **Base accuracy:** `55.93%` → **True Harness²:** **`69.11%`** (**`+13.18 pts`**)
- **Win / Tie / Loss:** **`7 / 13 / 0`** (**zero regressions out of 20 paired runs**)
- **Exact paired sign-flip permutation p-value:** **`p = 0.0078`** (`< 0.01`)
- **Average turns:** `29.9` → **`21.9`** (**−27%**)
- **Budget cutoffs:** `12/20` (60%) → **`6/20` (30%, cut in half)**
- **Tool errors:** `70` → **`40`** (**−43%**)

---

## 5. Frontier Model Validation (`openrouter/deepseek/deepseek-v4.1-flash-1214`, `v0.3.0`)

To test full `v0.3.0` Harness² parity (parallel `k=2`, harness-blind artifact selection via `src/render.ts`, structured reflector `<edits>`, live Internet fetching inside WSL2 `bwrap`, and zero-over-editing safety) on a fast 1M-context frontier reasoning model, we ran isolated evaluations (`maxTurns = 35`, `maxOutputTokens = 40000`, `--k 2 --mode parallel --with-adapt`) across 10 newly authored tasks (`b30`–`b39`):

- **Hard multi-source & JobBench-grade suites (`b30`–`b36`, 7 tasks):**
  - Bare `deepseek-v4.1-flash-1214` saturated all 7 tasks (`100%` on `b30`–`b35` and `b36` after comma-format normalization in `b36/check`, 5–11 turns, 0 errors).
  - Harness² (`k=2` parallel) preserved **100%** with **0 regressions** (`keepBase` on saturated tasks; `b30` turns `11t → 7t`), proving the editors and blind selector do not over-edit when base rollouts are already clean.
- **Unsaturated frontier-hard suite (`b37`–`b39`, 3 tasks: live RFC 9110/9111 HTTP cache engine, live OSV.dev + SPDX polyglot supply-chain solver, and distributed WAL/MVCC/Raft-fencing recovery engine):**

| Task | Base (`ref1`) | Harness² (`k=2` par) | Delta | Fast LOO `/adapt` | Notes |
|---|---:|---:|---:|---:|---|
| `b37-rfc9110-9111-http-cache-engine` (23 checks) | 8.7% (`2/23`, cap) | **100.0%** (`23/23`) | **+91.3 pts** | **95.7%** (`22/23`) | `inv1` diagnosed giant-heredoc abort, authored `deliverable-finish` skill + `verify_deliverable.py`; blind selector picked `23/23` |
| `b38-live-osv-spdx-supplychain-solver` (17 checks) | 100.0% (`17/17`) | **100.0%** (`17/17`) | +0.0 pts | 94.1% (`16/17`) | Live OSV.dev + SPDX JSON; blind selector preserved 100% |
| `b39-distributed-wal-kv-recovery` (13 checks) | 76.9% (`10/13`) | 76.9% (`10/13`) | +0.0 pts | 76.9% (`10/13`) | All runs fixed all 8 engine bugs; disagreed on `applied_lsn` (`15` vs `14`) |
| **3-Task Mean** | **61.87%** (1/3 cap) | **92.31%** (0/3 cap) | **+30.43 pts** | **88.90%** (+27.02 pts) | 2 new library entries + 14 structured `<edits>` rows persisted |
