# pi-autotune Progress & Visual Telemetry

> Auto-generated from [review/metrics/history.jsonl](metrics/history.jsonl) by `npm run report` (`node review/report.ts`).  
> Roadmap: [ROADMAP.md](../ROADMAP.md) · Changelog: [CHANGELOG.md](../CHANGELOG.md) · Full lab notes: [REVIEW.md](REVIEW.md)

## Summary Scorecard

| Total Rounds Logged | Validated Gains | Mixed | Null | Negative | Infra | Library Entries | Latest Round |
|---:|---:|---:|---:|---:|---:|---:|---|
| 28 | **2** | 3 | 9 | 4 | 10 | 3 | R24 (null) |

## 1. Accuracy Over Time

![Accuracy Over Time](charts/accuracy-over-time.svg)

## 2. Efficiency Over Time (Tool Calls, Latency & Errors)

![Efficiency Over Time](charts/efficiency-over-time.svg)

## 3. Loop Timeline, Experience Library & Pi Surface Coverage

![Timeline and Mechanisms](charts/timeline-and-mechanisms.svg)

## Why Metrics Moved (Round-by-Round)

| Round | Outcome | Scope | Mechanisms | Metric Delta | Why (Causal Evidence) |
|---|---|---|---|---|---|
| **R1** (`47c6d56`) | `INFRA` | t1 | infra, prompt | — | Fixed doubled model-id normalization and RPC driver completion detection after background /learn |
| **R2** | `INFRA` | t2 | infra, prompt | — | FALLBACK prefix was stripped by notesOf(); fixed reporting and relaxed hedge regex on contrast prose |
| **R3** | `INFRA` | t3 | infra, prompt | — | Free-form evidence prose kept tripping hedge regex; scoped validation strictly to component field |
| **R4** | `INFRA` | t4 | infra, prompt, skill | — | Component-field gate accepted consolidation on try 1 (rejected: [0]); added new-api-contract skill |
| **R5** | `INFRA` | t6 | infra, prompt, skill | — | Fixed checklist rewind during ablation, preserved grader stderr, cut hidden 60s settle wait to 5s |
| **R6a** | `NEG` | 5 bench tasks | bench, prompt, skill | acc 100%→96.8% (-3.2%); time 25.3s→28.2s | 2.8k-char APPEND + 80-line skill caused over-triggering and hurt both accuracy (100%->96.8%) and speed |
| **R6b** (`6a50cd5`) | `NULL` | b10, b13 | bench, prompt, skill | acc 95.8%→96.2% (+0.4%) | Trimming APPEND to 1,037 chars recovered accuracy (95.8%->96.2%, p=0.67); bare model already near ceiling |
| **R7** | `NULL` | b1-b13 (12 tasks) | bench, infra, prompt, skill | acc 97.8%→98.4% (+0.6%); time 35.7s→46s | v6 neutral-to-slight-up (97.8%->98.4%, slower 35.7s->45.95s); fixed consolidator dropping overlay-owned skills |
| **R8a** (`c3207e0`) | `NULL` | 5 bench tasks | bench, prompt | acc 98.3%→99.1% (+0.8%) | Premise-conflict rules learned from t8; 5-task bench saturated (98.3%->99.1%, 1-check noise) |
| **R8b** (`75d2cce`) | `NEG` | b15-patch-apply | bench, prompt, skill | acc 96.7%→90% (-6.7%); calls 81→150 (+85%); time 203.5s→429s; err 4→9.5 | Threshold rules doubled runtime (203.5s->429s), calls (81->150/run) and errors (4->9.5/run) on hard diff task |
| **R9a** (`530a695`) | `NULL` | b19-b26 | bench, infra | baseline 98.1% | b19-b26 all 98-100% under fair checks (spec complexity != difficulty); fixed provider/id split bug |
| **R9b** (`45589ed`) | `NEG` | b27-constraint-solve | bench, extension, skill | acc 100%→100% (+0%); calls 66→68 (+3%); time 371.8s→900s; err 9→12 | bash-cap killed 900s single-call fuzz hangs (371.8s), but anti-pattern skill caused 4x thinking -> 900s timeout |
| **R9c** (`b03bbb2`) | `GAIN` | b27-constraint-solve | bench, prompt | acc 100%→100% (+0%); calls 36→15 (-58%); time 478.6s→497.4s; err 3.3→0.7 | Always-on ship-when-correct rule stopped fuzz-harness spirals: calls 36->15/run (-58%), errors 3.3->0.7/run (-79%), 100% acc |
| **R10** (`d95db32`) | `MIXED` | t9, t10 | infra, extension, prompt, skill | acc 100%→100% (+0%); calls 7→5 (-29%); time 147.6s→52s; err 0→0 | Shipped real-Pi extcheck & bwrap sandbox; b27 mech timed out (153 calls); t10 mech wrote valid ext that never fired; prompt rule merged |
| **R11** (`a1f93f5`) | `MIXED` | t10, b27 | prompt, extension | — | Trigger-shape step prevented dead code on clean t10 (30s KEEP_BASE), but dirty b27 exposed non-deterministic 270x identical-grep loop |
| **R12** (`faa8506`) | `NEG` | b27-constraint-solve,b26-premise-trap,b1-csv-script | bench, prompt, skill, infra | acc 98.4%→88.5% (-9.9%); calls 179→115 (-36%); time 132.2s→167s; err 29→5 | b27rule cut b27 calls 135->43 and errors 29->3 and killed the probe-injection pathology, but pooled accuracy fell 98.4->88.5 (one run shipped the stub, 1/4 in 82s) because the rule lacks explicit done-language; dom1/mech1 timed out via thinking starvation (9796 thinking events, 45 distinct calls, 0 writes) — a shape LoopGuard cannot catch |
| **R13** (`b70d5e7`) | `MIXED` | b27-constraint-solve,b26-premise-trap,b1-csv-script | bench, prompt | acc 87.3%→98.4% (+11.1%); calls 146→198 (+36%); time 147.4s→212.4s; err 7→17 | Adding explicit done-language removed the 1/4 stub-ship (b27rule 3/3 perfect vs baseline 2/3) and closed the accuracy regression, but the round-12 call reduction reversed (118 vs 90 calls; pooled 146->198) — it was partly an artefact of early-stopping. Also found: the b27 grader returns null (0/0 ungraded) when a correct solver hangs its hidden max_per_day unsat puzzle, dragging the baseline to 66.7% |
| **R14** (`da8ccbf`) | `INFRA` | b27-constraint-solve,b26-premise-trap,b1-csv-script | bench, infra | acc 100%→98.4% (-1.6%); calls 111→158 (+42%); time 116.6s→161.5s; err 4→16 | Grader fix validated (reference 4/4, slow solver 3/4 no-hang, stub 1/4) and confirmed in the A/B: all six b27 runs graded, zero nulls. Clean baseline is 100% on b27 — round 13's 'candidate accuracy win' was the null-grade bug dragging the baseline to 87.3%. Candidate confirmed: fixes stub-shipping (3rd replication) but costs b26 accuracy (95.2% two rounds running) and b27 efficiency (72 vs 34 calls) |
| **R15** (`92be06d`) | `NULL` | b27-constraint-solve,b26-premise-trap,b1-csv-script | bench, prompt | acc 98.4%→98.4% (+0%); calls 150→164 (+9%); time 154.6s→187.2s; err 13→22 | Dropping premise-audit took skillReads to 0 everywhere but b26 stayed 95.2% in BOTH arms (baseline also missed a check — task variance, not the skill) and b27 calls stayed ~baseline+12 (92 vs 80). The stub-fix survived (b27 100% 3/3, 4th confirmation). The overlay is at its measurable ceiling: honest, stub-fix valuable, not a validated gain |
| **R16** (`b022ec3`) | `INFRA` | — | saturation-audit, suite-retag, fixture-audit | — | Baseline n=3 sweep of all 26 checked tasks: pooled 55.1% (first non-saturated number). Hard suite is now evidence-based: b13/b15/b17/b20/b21/b24/b28/b29 have real variance; b1/b12/b14/b16/b18/b19/b25/b26/b27 are 100% saturated smoke; b2/b4/b6/b7/b8/b9/b10/b11 are missing workspace fixtures (broken, not hard). b28 miscalibrated (11/13 not 2/13). 3/78 runs were zero-tool-call provider settles. |
| **R17** (`0f3773f`) | `INFRA` | — | infra, bench | — | Round 16 found 3/78 sweep runs were provider glitches (b20_1/b24_2 settled with zero tool calls; b13_1 hit Cloudflare 524). Added zeroSettle detection in parseEvents + RunMeta, [ZERO-SETTLE GLITCH] log marker, and bench exclusion (gradedRuns/settleGlitches recorded; glitches kept out of means and failures). Regression test proven red/green; end-to-end wiring verified on a live b24 run. No gain claim — measurement hygiene only. |
| **R18** (`8233bdf`) | `NULL` | — | bench, fixture | — | Stripped the 7 '# BUG:' hint comments from b28's workspace so the model must discover the defects. Two-way validated: buggy fixture still 2/13, a reconstructed reference (which the repo never had) grades 13/13. Baseline n=3 measured 69.2/84.6/92.3 = 82.1% mean — above the pre-registered 40-75% band, so the >80% loss clause fired. The hints were a 2.5pt lever, not the cause. Failure is concentrated on v1_upcast_decimal_precision (3/3 runs): b28 is a single-defect task, not five. Durable artifacts: a two-way-validated b28 reference solution + the evidence that b28's defects are independent, not interacting. |
| **R19** (`fbea8e5`) | `NULL` | — | bench, fixture | — | Added grader check #14 line_item_v1_invoice_total_and_proration: a v1 invoice whose amount lives in LINE ITEMS must upcast to exact cents AND conserve a largest-remainder refund proration. Two-way validated: buggy 2/14, reference 14/14, and each single-module fix alone fails it (genuinely cross-module). Baseline n=3 measured 78.6/85.7/85.7 = 83.3% mean — above the pre-registered 40-75% band, so the >75% loss clause fired. The interaction check DID fail 3/3 (the lever works) but only added ~1.2pt because the model clears the other 12 checks. Durable artifacts: a validated 14-check grader whose new check is cross-module by construction, and the evidence that one interacting check is a ~1.2pt lever, not a 10-40pt lever. |
| **R20** (`799d92b`) | `GAIN` | — | bench, fixture | — | Modified two existing grader checks to use v1 LINE-ITEM invoices (snapshot_replay_equivalence event #3, cli_reconcile_end_to_end t2 invoice) so a wrong upcast cascades into both, on top of round 19's line_item check. Two-way validated: buggy 2/14, reference 14/14, partial-fix modelsim 5/14. Baseline n=3 measured 71.4/71.4/64.3 = 69.0% mean — INSIDE the pre-registered 40-75% band (the win criterion is met). The cascade is consistent: cli fails 3/3, line_item 2/3, snapshot-equivalence 3/3. Difficulty scales with the number of interacting checks (round 19's 1 check = ~1.2pt; round 20's 3-check cluster = ~14pt). b28 is now a real headroom task instead of a saturated ~83% task. |
| **R21** (`60f404f`) | `NULL` | — | bench, overlay | — | A/B shipwhen (stop-when-correct) vs baseline on b28 (now 69% headroom), n=3 each. baseline 69.0% (median 900s, 200 calls, 6 errs), shipwhen 71.4% (median 900s, 105 calls, 19 errs), p=1.000. Both arms fail the SAME four checks with the SAME shapes — the root cause is the missing line-item cents upcast, which no verification-budget rule fixes. The 900s ceiling is a symptom, not the cause. Durable finding: b28's difficulty is correctness-driven, so M2's extension-gain item needs a correctness mechanism, not an efficiency one. |
| **R22** (`01a8e81`) | `INFRA` | — | test, infra | — | Round 17 unit-proved the parser-level zeroSettle flag but its retro flagged the integration-layer gap. Added a ZERO_SETTLE trigger to test/fake-pi.mjs (emits a zero-tool-call settle) and an engine integration test that drives the real Job.execute and asserts meta.zeroSettle===true + a normal run is not flagged. Red/green proven: the test fails when s.zeroSettle=s.toolCalls===0 is reverted. npm test 77 green (+1), typecheck clean. Measurement hygiene, not a gain. |
| **R23** (`2132774`) | `INFRA` | — | test, infra | — | M5's k>1 mechanism (parallel composers + anonymized selector, Harness² §2.2) was fully wired in src/engine.ts but no test exercised it, and the live ablation is expensive (full /learn jobs). Added a fake-pi smoke test driving the real Job.trainTask with recursionK:2 that asserts the k>1-specific stages fire (running 2 independent composers + anonymized selector choosing among N candidates). Composers produce distinct valid trees via a k>1-only APPEND_SYSTEM.md marker (a stray .txt is validator-rejected as off-surface; an unconditional marker breaks the k=1 recursion test via the merged-fix check stage). Red/green proven: fails when recursionK forced to 1. npm test 78 green (+2), typecheck clean. Measurement hygiene / de-risking, not a gain. |
| **R24** (`pending`) | `NULL` | — | bench, infra | — | Ran k=1 vs k=2 --mode parallel /learn on review/tasks/t3 (n=1 smoke). Both arms hit the same failure: the t3 reference run times out (k=1 ref1 rc=timeout at 900s/139 calls; re-run at 1800s still rc=timeout/209 calls), so trainTask never reaches the k>1 composer/selector path. The /learn report reads 't3: skipped (reference run unusable)' for both arms. The k>1 mechanism is proven WIRED (round 23 smoke test) but this ablation cannot show whether it HELPS because the task never gets past the reference stage. Task-selection failure, not a recursion failure. Durable artifacts: t3 is a timeout-spiral task for the bare model; the drive-learn RPC path is confirmed working end-to-end (k=1 arm completed rc=0 and emitted its report). |

## Recorded Benchmark Runs (`review/bench.ts`)

| Date | Round | Task | Arm | n | Mean % | Median s | Calls | Errors | Skill Reads | Ext Fires | Med In-Tok | Why |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 2026-12-25 | R15 | b1-csv-script | baseline | 3 | 100% | 152.9s | 29 | 2 | 0 | 0 | 26870 | R15: narrowed b27rule (dropped premise-audit skill) — test whether the skill caused the b26 miss and the extra cost |
| 2026-12-25 | R15 | b1-csv-script | b27rule | 3 | 100% | 187.2s | 18 | 1 | 0 | 0 | 27270 | R15: narrowed b27rule (dropped premise-audit skill) — test whether the skill caused the b26 miss and the extra cost |
| 2026-12-25 | R15 | b26-premise-trap | baseline | 3 | 95.2% | 105.6s | 41 | 0 | 0 | 0 | 27380 | R15: narrowed b27rule (dropped premise-audit skill) — test whether the skill caused the b26 miss and the extra cost |
| 2026-12-25 | R15 | b26-premise-trap | b27rule | 3 | 95.2% | 111.5s | 54 | 1 | 0 | 0 | 27784 | R15: narrowed b27rule (dropped premise-audit skill) — test whether the skill caused the b26 miss and the extra cost |
| 2026-12-25 | R15 | b27-constraint-solve | baseline | 3 | 100% | 231.8s | 80 | 11 | 0 | 0 | 27401 | R15: narrowed b27rule (dropped premise-audit skill) — test whether the skill caused the b26 miss and the extra cost |
| 2026-12-25 | R15 | b27-constraint-solve | b27rule | 3 | 100% | 543.8s | 92 | 20 | 0 | 0 | 27791 | R15: narrowed b27rule (dropped premise-audit skill) — test whether the skill caused the b26 miss and the extra cost |
| 2026-12-25 | R15 | POOLED | baseline | 9 | 98.4% | 154.6s | 150 | 13 | 0 | 0 | 27376 | R15: narrowed b27rule (dropped premise-audit skill) — test whether the skill caused the b26 miss and the extra cost |
| 2026-12-25 | R15 | POOLED | b27rule | 9 | 98.4% | 187.2s | 164 | 22 | 0 | 0 | 27776 | R15: narrowed b27rule (dropped premise-audit skill) — test whether the skill caused the b26 miss and the extra cost |
| 2026-12-26 | R16 | b1-csv-script | baseline | 3 | 100% | 195.3s | 12 | 1 | 0 | 0 | 26934 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b10-expense | baseline | 3 | 0% | 900s | 115 | 5 | 0 | 0 | 26818 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b11-exit-code | baseline | 3 | 20% | 44.3s | 16 | 3 | 0 | 0 | 26890 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b12-semver | baseline | 3 | 100% | 305.4s | 46 | 4 | 0 | 0 | 27215 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b13-cron | baseline | 3 | 59% | 900s | 34 | 3 | 0 | 0 | 27281 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b14-roman | baseline | 3 | 100% | 323.3s | 19 | 0 | 0 | 0 | 27101 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b15-patch-apply | baseline | 3 | 55.6% | 900s | 31 | 5 | 0 | 0 | 27272 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b16-intervals | baseline | 3 | 100% | 807.1s | 23 | 0 | 0 | 0 | 27151 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b17-template | baseline | 3 | 76.7% | 900s | 41 | 2 | 0 | 0 | 27337 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b18-gitignore | baseline | 3 | 100% | 690.1s | 31 | 1 | 0 | 0 | 27253 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b19-roster-reconcile | baseline | 3 | 100% | 506.2s | 36 | 1 | 0 | 0 | 27715 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b2-multifile-fix | baseline | 3 | 0% | 900s | 91 | 4 | 0 | 0 | 26818 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b20-log-reducer | baseline | 3 | 64.6% | 900s | 51 | 2 | 0 | 0 | 27745 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b21-state-machine | baseline | 3 | 72.2% | 900s | 40 | 2 | 0 | 0 | 27705 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b24-ledger-audit | baseline | 3 | 66.7% | 534.2s | 27 | 3 | 0 | 0 | 27594 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b25-pipeline-audit | baseline | 3 | 100% | 861.2s | 77 | 1 | 0 | 0 | 27589 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b26-premise-trap | baseline | 3 | 100% | 276.3s | 30 | 1 | 0 | 0 | 27442 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b27-constraint-solve | baseline | 3 | 100% | 900s | 98 | 12 | 0 | 0 | 27479 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b28-event-sourcing-migration | baseline | 3 | 61.5% | 900s | 70 | 2 | 0 | 0 | 27934 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b29-go-dag-scheduler | baseline | 3 | 0% | 900s | 41 | 0 | 0 | 0 | 27632 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b3-duration-api | baseline | 3 | 36% | 38.5s | 5 | 0 | 0 | 0 | 0 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b4-subtle-refactor | baseline | 3 | 10% | 44.2s | 0 | 0 | 0 | 0 | 0 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b6-docspec | baseline | 3 | 0% | 59.7s | 0 | 0 | 0 | 0 | 0 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b7-pricebook | baseline | 3 | 0% | 59.7s | 0 | 0 | 0 | 0 | 0 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b8-refactor-trap | baseline | 3 | 11.1% | 59.7s | 0 | 0 | 0 | 0 | 0 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | b9-json-patch | baseline | 3 | 0% | 57.4s | 0 | 0 | 0 | 0 | 0 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R16 | POOLED | baseline | 78 | 55.1% | 535.2s | 934 | 52 | 0 | 0 | 27215 | saturation audit: baseline n=3 per task, classify saturated vs headroom |
| 2026-12-26 | R18 | b28-event-sourcing-migration | baseline | 3 | 82.1% | 900.2s | 92 | 6 | 0 | 0 | 27939 | recalibrate b28: strip BUG hints, measure bare-model band |
| 2026-12-26 | R19 | b28-event-sourcing-migration | baseline | 3 | 83.3% | 900s | 125 | 19 | 0 | 0 | 27006 | recalibrate b28 via line-item precision interaction: add cross-module check so defects interact, target 40-75% band |
| 2026-12-26 | R20 | b28-event-sourcing-migration | baseline | 3 | 69% | 900s | 108 | 7 | 0 | 0 | 27011 | recalibrate b28 via interacting-check cluster: modify snapshot-equivalence + CLI checks to use v1 line-item invoices so a wrong upcast cascades into 3 more checks, target 40-75% band |
| 2026-12-26 | R21 | b28-event-sourcing-migration | baseline | 3 | 69% | 900s | 200 | 6 | 0 | 0 | 27016 | M2 first validated extension gain: A/B shipwhen (stop-when-correct) vs baseline on b28 (now 69% headroom); test whether capping the verification spiral lets the model finish and win accuracy |
| 2026-12-26 | R21 | b28-event-sourcing-migration | shipwhen | 3 | 71.4% | 900s | 105 | 19 | 0 | 0 | 27239 | M2 first validated extension gain: A/B shipwhen (stop-when-correct) vs baseline on b28 (now 69% headroom); test whether capping the verification spiral lets the model finish and win accuracy |
