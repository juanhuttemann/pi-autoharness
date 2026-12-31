# True Harness² Empirical Validation (`pi-autotune`)

This report documents the empirical pivot from static global overlays (`v0.1.1`/`v0.1.2`) to per-task Harness² ([arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)), exposed in Pi as `/solve`, `/solve --deep`, and `/adapt` alongside `/learn`.

In Sections 1–4, all runs used the same frozen local model (`qwen4-35b-a3b-unlocked`) for both worker and improver (`--concurrency 4`). Across every section, `task.check` was stripped during solve and adapt runs and graded afterward inside the network-less `bubblewrap` grader (`safeGrade`).

## 1. Why static global overlays failed (reproducing Paper Figure 7)

Across three independent studies (`study-v1`, `study-v2`, and `study-v3` baseline on `eval-v2`), training on 3 tasks and consolidating into a single static global `APPEND_SYSTEM.md` / skill overlay pasted onto 9 unrelated unseen `DEV` tasks consistently trailed the bare model:

| Study | Evaluator | Bare model (`empty`) | Static global overlay | Delta | Root cause |
|---|---|---:|---:|---:|---|
| `study-v1` (final) | `eval-v1` (`20`-turn cap) | 78.2% | 74.4% | −3.8 pts | Training burnouts + formatting overfitting |
| `study-v2` (final, `v0.1.2`) | `eval-v1` (`20`-turn cap) | 77.8% | 75.1% | −2.7 pts | −60% `/learn` tokens, 0 burnouts, still blind global prompt |
| `study-v3` baseline (`v0.1.2`) | `eval-v2` (`t13-http-router`) | 77.9% | 74.1% | −3.8 pts | Budget cutoffs rose `56% → 69%` (9-for-9 correlation with task loss) |

Re-reading `arXiv:2610.14224v1` explained why:
1. **Harness² has no static global consolidator.** Every task $q_t$ runs Propose → Probe → Compose *for that task* using a growing Experience Library (§2.1–§2.3).
2. **Appendix F & Figure 7** showed that blind zero-shot refinement without target-task execution degrades Code (`73.4% → 63.2%`, −10.2 pts) and Web (`69.9% → 65.0%`, −4.9 pts).
3. **Appendix H** encourages encoding verified workspace facts (`"In this workspace, ..."`) into the task-local harness, whereas `pi-autotune`'s global `forbidden` tripwire banned them.
4. **Table 3** showed removing dual `inv` + `dom` scoping drops −2.9 to −3.7 pts, and **Table 1** showed Code tasks take ~30 steps (our old `20`-turn cap choked 56% of bare runs).

## 2. Architecture implemented on `feat/true-harness2`

- **`Job.solveTask` (`/solve` and `/solve --deep`):** Uses dual `inv` + `dom` scoped editors (`SCOPES = ["inv", "dom"]`) and the Appendix H task-scoped prompt (`prompts/editor_task.md`), which allows verified workspace facts while enforcing hidden grader leak guards. It also adds `F11` unusable ref/probe filtering with a single retry, a mechanical `context/SUMMARY.md` ref-vs-probe telemetry table for composers and selectors, `F10` mechanical fallback (reverting to the cleanest non-capped probe or `ref1` if a merged `final1` crashes or hits a budget cap), and Experience Library reflection.
- **`Job.adaptTask` (`/adapt`):** Fast Figure 7 task-conditioned adaptation. One bounded editor call (`prompts/adapt_task.md`) reads the new task and the Experience Library, copies or adapts only relevant skills and scripts while stripping stale workspace facts, and runs once.

## 3. Full 9-Task `DEV` Sweep (`Base` vs. `/solve` vs. Fast `/adapt`)

Config: `maxTurns = 35`, `maxOutputTokens = 40000`, `k = 1`, growing Experience Library across the 9 `DEV` tasks; `/adapt` was evaluated leave-one-out (each task excluded from its own library index).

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

## 4. Multi-Replicate Hard-Task Confirmation (`b13`, `b17`, `b28`, `b29`)

Because bare `qwen4-35b-a3b` already saturates 5–6 of the 9 tasks at 100% under a 35-turn cap, we ran 5 fresh independent confirmation replicates (each starting from an empty library) on the 4 hardest unsaturated tasks:
- 3 replicates of `/solve` (`k=1` + `F10`) = 12 paired runs
- 2 replicates of `/solve --deep` (`k=2` parallel + anonymized selector + `F10`) = 8 paired runs

### `/solve` (`k=1` + `F10`, `R=3`, 12 paired runs)

| Replicate | Base | `/solve` (`k=1`) | Delta | Avg Turns | Budget Hits |
|---|---:|---:|---:|---:|---:|
| Rep 1 | 59.15% | **64.15%** | **+5.00 pts** | 28.5 → 26.0 | 2/4 → 2/4 |
| Rep 2 | 57.27% | **73.52%** | **+16.25 pts** | 32.0 → 21.0 | 3/4 → 1/4 |
| Rep 3 | 55.93% | 55.93% | +0.00 pts | 26.2 → 26.2 | 2/4 → 2/4 |
| **Mean (`n=12`)** | **57.45%** | **64.54%** | **+7.08 pts** | **28.9 → 24.4** | **7/12 → 5/12** |

Win / Tie / Loss across 12 runs: 3 / 9 / 0 (tool errors `35 → 23`, −34%).

### `/solve --deep` (`k=2` parallel + anonymized selector + `F10`, `R=2`, 8 paired runs)

| Replicate | Base | `/solve --deep` (`k=2`) | Delta | Avg Turns | Budget Hits |
|---|---:|---:|---:|---:|---:|
| Rep 1 | 58.24% | **67.86%** | **+9.62 pts** | 34.2 → 19.2 | 3/4 → 1/4 |
| Rep 2 | 49.06% | **84.11%** | **+35.05 pts** | 28.5 → 17.0 | 2/4 → 0/4 |
| **Mean (`n=8`)** | **53.65%** | **75.98%** | **+22.33 pts** | **31.4 → 18.1** | **5/8 → 1/8** |

Win / Tie / Loss across 8 runs: 4 / 4 / 0 (tool errors `35 → 17`, −51%):
- `b13-cron`: `61.5% → 100.0%` (+38.5 pts, 36t→11t) and `92.3% → 100.0%` (+7.7 pts, 13t→5t)
- `b17-template`: `100.0% → 100.0%` (36t→8t) and `20.0% → 90.0%` (+70.0 pts, 36t→8t)
- `b28-event-sourcing-migration`: `71.4% → 71.4%` (29t→22t) and `71.4% → 71.4%` (`KEEP_BASE`)
- `b29-go-dag-scheduler`: `0.0% → 0.0%` and `12.5% → 75.0%` (+62.5 pts, 36t→26t)

### Combined All 20 Hard-Task Confirmation Runs (`R=3` `k=1` + `R=2` `k=2`)

- Base accuracy: `55.93%` → True Harness²: `69.11%` (+13.18 pts)
- Win / Tie / Loss: `7 / 13 / 0` (zero regressions out of 20 paired runs)
- Exact paired sign-flip permutation p-value: `p = 0.0078` one-sided (`p = 0.0156` two-sided)
- Note on extra-attempts control: these paired comparisons compare Harness² against a single base attempt (`e0`), not against a compute-matched Best-of-N plain-retry baseline using the same blind selector; extra attempts plus `KEEP_BASE`/F10 fallback contribute to the zero-regression rate (`research/eval_harness2.ts --best-of-n <N>` supports running that control directly). Single-pass leave-one-out `/adapt` and Section 6.3 cross-model transfer run only one attempt with no fallback.
- Average turns: `29.9` → `21.9` (−27%)
- Budget cutoffs: `12/20` (60%) → `6/20` (30%, cut in half)
- Tool errors: `70` → `40` (−43%)

## 5. Frontier Model Validation (`openrouter/deepseek/deepseek-v4.1-flash-1214`, `v0.3.0`)

To test `v0.3.0` Harness² parity (parallel `k=2`, harness-blind artifact selection via `src/render.ts`, structured reflector `<edits>`, live Internet fetching inside WSL2 `bwrap`, and zero-over-editing safety) on a fast 1M-context frontier reasoning model, we ran isolated evaluations (`maxTurns = 35`, `maxOutputTokens = 40000`, `--k 2 --mode parallel --with-adapt`) across 10 newly authored tasks (`b30`–`b39`):

- **Hard multi-source & JobBench-grade suites (`b30`–`b36`, 7 tasks):**
  - Bare `deepseek-v4.1-flash-1214` saturated all 7 tasks (`100%` on `b30`–`b35` and `b36` after comma-format normalization in `b36/check`, 5–11 turns, 0 errors).
  - Harness² (`k=2` parallel) stayed at 100% with 0 regressions (`keepBase` on saturated tasks; `b30` turns `11t → 7t`), showing that the editors and blind selector did not over-edit clean base rollouts.
- **Unsaturated frontier-hard suite (`b37`–`b39`, 3 tasks: live RFC 9110/9111 HTTP cache engine, live OSV.dev + SPDX polyglot supply-chain solver, and distributed WAL/MVCC/Raft-fencing recovery engine):**

| Task | Base (`ref1`) | Harness² (`k=2` par) | Delta | Fast LOO `/adapt` | Notes |
|---|---:|---:|---:|---:|---|
| `b37-rfc9110-9111-http-cache-engine` (23 checks) | 8.7% (`2/23`, cap) | **100.0%** (`23/23`) | **+91.3 pts** | **95.7%** (`22/23`) | `inv1` diagnosed giant-heredoc abort, authored `deliverable-finish` skill + `verify_deliverable.py`; blind selector picked `23/23` |
| `b38-live-osv-spdx-supplychain-solver` (17 checks) | 100.0% (`17/17`) | **100.0%** (`17/17`) | +0.0 pts | 94.1% (`16/17`) | Live OSV.dev + SPDX JSON; blind selector preserved 100% |
| `b39-distributed-wal-kv-recovery` (13 checks) | 76.9% (`10/13`) | 76.9% (`10/13`) | +0.0 pts | 76.9% (`10/13`) | All runs fixed all 8 engine bugs; disagreed on `applied_lsn` (`15` vs `14`) |
| **3-Task Mean** | **61.87%** (1/3 cap) | **92.31%** (0/3 cap) | **+30.43 pts** | **88.90%** (+27.02 pts) | 2 new library entries + 14 structured `<edits>` rows persisted |

## 6. M4 / M5 Live Empirical Ablations (Post-`v0.3.0`)

To validate the M4 parity additions (`<edits>` feedback loop, `finalSelectAtK1`, `GUARDRAILS.md` / `TOOL_GUIDANCE.md`, opt-in `C8` extensions) and M5 mechanisms (parallel vs. sequential `k = 2`, `--probes 2`, component activation, and cross-model Fig. 7 transfer), we ran 7 paired solve arms (`n = 28` paired runs) on `openrouter/deepseek/deepseek-v4.1-flash-1214` across the 4-task hard suite (`b28`, `b29`, `b37`, `b39`; `maxTurns = 35`, `maxOutputTokens = 40000`) plus 1 cross-model transfer arm seeding the DeepSeek Flash library into local `qwen4-35b-a3b-unlocked`.

### 6.1 DeepSeek Flash Ablation Matrix (`b28`, `b29`, `b37`, `b39`)

| Arm | Config | Base (`e0`) | Harness² (`e'`) | Delta | W/T/L | Budget Hits | Tokens | Notes |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `exp1_par_k2` | `k=2` parallel, `--with-adapt` | 94.23% | **100.00%** | **+5.77 pts** | 1/3/0 | 0 → 0 | 8.86M | First **100%** on `b39` (`76.9% → 100.0%`, 9t→6t); 20 `<edits>` rows |
| `exp1_seq_k2` | `k=2` sequential, `--with-adapt` | 64.26% | **87.09%** | **+22.83 pts** | 1/3/0 | 1 → 0 | 12.25M | `b37` `8.7% → 100.0%`; 4/4 library entries, 3 revisions, 22 `<edits>` rows |
| `exp2_k1_off` | `k=1`, `k1sel=off` | 64.26% | **87.09%** | **+22.83 pts** | 1/3/0 | 1 → 0 | 3.97M | `b37` `8.7% → 100.0%` via `final1` |
| `exp2_k1_novel` | `k=1`, `k1sel=novel` (default) | 62.48% | **87.09%** | **+24.61 pts** | 2/2/0 | 1 → 0 | **2.99M** | `b28` `+7.1 pts`, `b37` `+91.3 pts`; cheapest arm (~3× cheaper than `k=2`) |
| `exp2_k1_always` | `k=1`, `k1sel=always` | 85.30% | 85.30% | +0.00 pts | 0/4/0 | 1 → 1 | 3.05M | `select_k1` kept `TOOL_GUIDANCE.md` on `b29` (`10t → 5t`), 0 regressions |
| `exp2_k1_probes2` | `k=1`, `--probes 2`, `k1sel=novel` | 90.97% | **94.23%** | **+3.26 pts** | 1/3/0 | 1 → 0 | 6.71M | `b37` `87.0% → 100.0%` via `APPEND_SYSTEM.md` + `TOOL_GUIDANCE.md` |
| `exp3_ext_k1` | `k=1`, `--enable-extensions` | 71.40% | **94.23%** | **+22.83 pts** | 1/3/0 | 1 → 0 | 4.47M | `b37` `8.7% → 100.0%` with `TOOL_GUIDANCE.md` + `block-big-heredoc.ts` + `select_k1` |
| **Pooled (`n=28`)** | **All 7 solve arms** | **76.13%** | **90.72%** | **+14.59 pts** | **7/21/0** | **6 → 1** | **42.3M** | **Zero regressions; exact paired sign-flip `p = 0.0078` one-sided (`0.0156` two-sided)**; 79 `<edits>` rows |

### 6.2 Takeaways (M4 & M5)

- **Parallel vs. sequential `k = 2`:** Parallel `k = 2` reached 100.00% (including the first 100% on `b39`) using 28% fewer tokens (`8.86M` vs. `12.25M`) and 38% less wall-clock time (`28m` vs. `45m`), supporting `parallel` as the default for `/solve --deep`. Sequential `k = 2` still delivered `+22.83 pts` with 0 regressions and built the densest library (4/4 entries, 3 revisions).
- **`k = 1` blind selection (`finalSelectAtK1`):** Fired twice (`b37` novel `final1` in `exp3_ext_k1` at `$0.0013`, and `b29` reused probe in `exp2_k1_always` at `$0.0046`), picking the winning or faster deliverable both times with 0 false rejections. Keeping `"novel"` as default guards unseen merged `final1` outputs at negligible cost.
- **Component activation and `C8` attribution:** Across all 7 arms, editors proposed and adopted `APPEND_SYSTEM.md` (56 proposed / 11 adopted), `skills/` (46 / 9), `skill-scripts` (12 / 3), and M4.3's new `TOOL_GUIDANCE.md` (`C4`: 8 proposed / 3 adopted, lifting `b29` `10t→5t`, `b37` `8.7%→100%`, and `b37` `87%→100%`). `GUARDRAILS.md` (`C2`) was proposed 3× (0 adopted), standalone `scripts/` (`C7`) 3× (0 adopted), and `MEMORY.md` (`C3`) / `sub_agents/` (`C5`) 0× on single-task code benches. In `exp3_ext_k1`, `compose1` authored `extensions/block-big-heredoc.ts` and it passed real-Pi `bubblewrap` canary checks with 0 runtime errors, but it triggered 0 live blocks during `final1` because `TOOL_GUIDANCE.md` already prevented oversized heredocs upfront. Keeping `enableExtensions: false` as default remains justified.
- **`<edits>` feedback loop:** 79 structured edit rows were persisted across the 7 arms and surfaced in `INDEX.md` and `EDITS.md` (including `NO_EXPERIENCE` runs). Inspection caught reflector variant suffixes like `(dom1 variant)`, which are now normalized in `Library.editStats()`.

### 6.3 Cross-Model + Cross-Domain Library Transfer (Paper Fig. 7)

We seeded `exp2_k1_novel`'s 2-entry DeepSeek Flash library (`b28`, `b37`) into local `qwen4-35b-a3b-unlocked` and ran single-pass leave-one-out `/adapt` (`--adapt-only`) on the 4 local-hard tasks (`b13`, `b17`, `b28`, `b29`):

| Task | Transfer Type | Bare `qwen4-35b-a3b` | Fast `/adapt` (DeepSeek Library) | Delta | Adapted Files |
|---|---|---:|---:|---:|---|
| `b13-cron` | Cross-model + unseen domain | 92.3% (24t) | **100.0%** (36t) | **+7.7 pts** | `APPEND_SYSTEM.md`, `skills/cron-schedule/SKILL.md` |
| `b17-template` | Cross-model + unseen domain | 30.0% (36t) | **100.0%** (36t) | **+70.0 pts** | `APPEND_SYSTEM.md`, `skills/template-renderer/SKILL.md` |
| `b28-event-sourcing-migration` | LOO excluded | 71.4% (30t) | 71.4% (36t) | +0.0 pts | *(none — `keepBase=true`)* |
| `b29-go-dag-scheduler` | Cross-model + unseen domain/Go | 12.5% (36t) | **62.5%** (36t) | **+50.0 pts** | `APPEND_SYSTEM.md`, `skills/dag-scheduler-contract/SKILL.md` |
| **4-Task Mean** | | **51.56%** | **83.48%** | **+31.92 pts** | **3/1/0 W/T/L, zero regressions** |

## 7. M6 Adaptive Recursion Budget Frontier (`fixed_k1` vs. `adaptive_k1_2` vs. `fixed_k2`)

To evaluate Paper Appendix F/G adaptive budget allocation on a mixed workload combining 3 saturated tasks (`b29`, `b30`, `b33`) and 3 hard tasks (`b28`, `b37`, `b39`), we ran 3 parallel arms on `openrouter/deepseek/deepseek-v4.1-flash-1214` (`maxTurns = 35`, `maxOutputTokens = 40000`):

| Arm | Config | Base (`e0`) | Harness² (`e'`) | Delta | Budget Hits | Tokens | Wall Time | Adaptive Decisions |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `fixed_k1` | `--k 1` | 94.49% | 94.49% | +0.00 pts | 0 → 0 | 1.90M | 11m 05s | — (`100%` `keepBase`, `b37` clean in `e0`) |
| **`adaptive_k1_2`** | `--k 1 --adaptive --adaptive-max-k 2` | **72.90%** | **88.12%** | **+15.22 pts** | **1 → 0** | **6.88M (−52% vs `k=2`)** | **29m 43s (−20%)** | `fast_exit` ×2 (`b33` 14s, `b28` 23s), `standard` ×3 (`b29`,`b30`,`b39`), **`escalate k=1→2` ×1 (`b37`: `8.7% → 100.0%`, `+91.3 pts`)** |
| `fixed_k2` | `--k 2 --mode parallel` | 76.17% | **94.70%** | **+18.53 pts** | 1 → 1 | 14.24M | 36m 57s | — (`b28` `71.4% → 100.0%`, `b37` `8.7% → 91.3%`; spent 409s on saturated `b29`) |

Findings from the M6 live runs:
- **52% token reduction vs. fixed `k = 2` (`6.88M` vs. `14.24M`):** `adaptive_k1_2` automatically escalated `b37` (`budgetExceeded` + empty deliverable) from `k = 1 → 2` parallel, lifting it from `8.7% → 100.0%` (`+91.3 pts`, compared with `91.3%` for `fixed_k2`) and cutting `b37` budget hits `1 → 0`.
- **Premature-stop guard added from live evidence:** On `b28` in `adaptive_k1_2`, `ref1` stopped after 2 tool calls (`64.3%`, 0 tool errors) and triggered `fast_exit` before running tests. `decideAdaptiveBudget()` now requires `toolCalls >= 4` and at least one shell verification call (`bash`/`powershell`) before allowing `fast_exit`, so unverified premature stops do not bypass refinement while clean verified tasks still fast-exit (`b33`: 13 calls, 14s).

## 8. M8 Multi-Turn RPC Replay & `CORE` Release Gate (`v0.4.0` Prep)

To validate multi-turn turn-by-turn RPC session replay inside Linux `bubblewrap` and check for regressions across the 7-task `CORE` suite (`b1`, `b12`, `b14`, `b19`, `b25`, `b26`, `b27`):

- **Multi-turn benchmark (`b40-multiturn-api-evolution`, 3 sequential user turns + recorded `session.jsonl`, 14 checks; 3-way validated: starter `3/14`, reference `14/14`, partial wrong `10/14`, non-atomic wrong `13/14`):**
  - `openrouter/deepseek/deepseek-v4.1-flash-1214` (`--adaptive`): `92.9% → 92.9%` (11t, 1 err, `0.48M` tokens, 0 leaks/crashes).
  - Local `qwen4-35b-a3b-unlocked` (`--adaptive`): M6 auto-escalated `k = 1 → 2` parallel on `maxTurns` + 9 errors, lifting `85.7% → 92.9%` (`+7.1 pts`) and cutting tool errors `9 → 5` (−44%) via `scripts/verify_ratelimit.py` (`C7`) + `skills/ratelimit-evolution/SKILL.md`.
- **7-task `CORE` regression gate (`openrouter/deepseek/deepseek-v4.1-flash-1214`, `--adaptive`):**
  - `100.00% → 100.00%` (0 regressions, `7m 46s`, `2.08M` tokens).
  - `b1`, `b12`, and `b14` fast-exited in `11.7s`–`26.0s`; `b19` auto-escalated on 3 errors and cut turns `11t → 4t` (`3 → 0` err) via `TOOL_GUIDANCE.md`; `b25` cut turns `7t → 3t` (`2 → 0` err). Overall `CORE` mean turns dropped `6.1 → 4.6` (−25%) and tool errors dropped `7 → 2` (−71%).
