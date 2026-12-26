# Changelog

All notable changes to `pi-autotune` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Detailed experimental logs live in [review/REVIEW.md](review/REVIEW.md); visual trends live in [review/PROGRESS.md](review/PROGRESS.md).

- **Round 25 (2026-12-26) — NULL / inconclusive, with a real finding (worker-wandering leak).**
  Promoted b24-ledger-audit to `review/tasks/b24-learn` (the only in-band hard task whose reference run
  completes — 534s) to run the M5 recursion ablation on a completable task. **k=1 arm CLEAN**: reference
  rc=0/154.6s/14 calls, full pipeline ran, `b24-learn` adopted (harness changed, lesson saved). **k=2
  arm LEAK-SKIPPED**: `probe_dom1`'s trajectory hit a leak — the model wandered outside its workspace and
  ran a filesystem scan listing `review/bench/*/task.md` (including the held-out source), so the task-dir
  hidden-marker leaked into `pool/dom1/rollout.md` → compose1 saw it → skipped. The k>1 path DID engage
  (`running 2 independent composers` fired) but the leak aborted it before the selector. The wandering is
  **non-deterministic** (k=1 probe runs: 0 bench-path mentions; k=2 probe_dom1: 100). Root cause: a worker
  can `ls`/`find` its way out of the workspace into the repo's held-out task folders. Verdict: the
  recursion ablation is still inconclusive, but the round surfaced a genuine leak-hardening target — a
  worker sandbox that cannot reach held-out tasks would protect every future task, not just b24.

## [Unreleased]

### Added
- **Round 23 k>1 parallel-recursion smoke test (2026-12-26, infra):**
  - M5's `k > 1` task-level recursion (parallel composers + anonymized selector, Harness² §2.2) was fully wired in `src/engine.ts` but no test exercised it, and the live ablation is expensive (full /learn jobs, 10-40 min each). Added a fake-pi smoke test in `test/engine.test.ts` that drives the real `Job.trainTask` with `recursionK: 2, recursionMode: "parallel"` and asserts the k>1-specific stages fire — "running 2 independent composers" AND "anonymized selector choosing among N candidates".
  - To make the composers produce DISTINCT but VALID trees (so dedup keeps >1 unique composition and the selector actually runs), the fake-pi COMPOSER branch now appends a composer-specific line to `APPEND_SYSTEM.md` — but ONLY when `k > 1`, so the k=1 single-composer path is unchanged (a k=1 composer that changed the tree would trigger the merged-fix "check" stage and break the k=1 recursion test). A stray `.txt` marker was rejected by the validator as an off-surface path, so the marker had to be on-surface.
  - **Red/green proven:** the test FAILS when `recursionK` is forced to 1 (the k>1 stages do not fire), and passes when restored. `npm test` 78 green (+2: the round-22 zero-settle integration test and this k>1 smoke test), typecheck clean.
  - Outcome `infra` — de-risking M5's live ablation, not a gain. The k>1 mechanism is now proven wired end-to-end, so a future live ablation starts from a verified mechanism.
- **Round 22 zero-settle glitch guard proven at the integration layer (2026-12-26, infra):**
  - Round 17 unit-proved the parser-level `zeroSettle` flag (`src/events.ts`) but its retro flagged the integration-layer gap. Added a deterministic `ZERO_SETTLE` trigger to `test/fake-pi.mjs` (emits a settle with zero tool calls — the round 16 provider-glitch shape) and an engine integration test in `test/engine.test.ts` that drives the real `Job.execute` and asserts `meta.zeroSettle === true`, `meta.toolCalls === 0`, and that a normal (untriggered) run is NOT flagged.
  - **Red/green proven:** the test FAILS when `s.zeroSettle = s.toolCalls === 0` is reverted to `false` in `src/events.ts` (2 failures), and passes when restored — so it exercises the real guard end-to-end, not the fake-pi alone. `npm test` 77 green (+1), typecheck clean.
  - Outcome `infra` — measurement hygiene, not a gain. The guard can no longer silently rot, and future bench runs that hit a provider glitch are reliably excluded from means.
- **Round 21 shipwhen A/B on b28 (2026-12-26, null):**
  - A/B tested the `shipwhen` overlay (stop-when-correct rule) against baseline on b28 (now 69% headroom), n=3 each (`bench-2026-12-26T05-15-19`): baseline 69.0% (median 900s, 200 tool calls, 6 errors), shipwhen 71.4% (median 900s, 105 tool calls, 19 errors), pooled permutation **p = 1.000**.
  - **Null** — no validated gain. The +2.4pt accuracy edge is within noise; tool calls halved but errors rose and median time stayed at the 900s ceiling for both arms. Both arms fail the SAME four checks with the SAME shapes (`v1_upcast_decimal_precision`, `snapshot_replay_equivalence`, `cli_reconcile_end_to_end`, `line_item_v1_invoice_total_and_proration`).
  - Durable finding: b28's difficulty is a **correctness** gap (the missing line-item cents upcast), not a **budget** gap (verification spiral) — the 900s ceiling is a symptom, not the cause. M2's "extension gain on hard task" item needs a correctness mechanism, not an efficiency one; efficiency overlays do not transfer to correctness-driven hard tasks.
- **Round 20 b28 calibration GAIN — first 40-75% band anchor (2026-12-26):**
  - Modified two existing grader checks in `review/bench/b28-event-sourcing-migration/check` to use v1 LINE-ITEM invoices instead of top-level amounts — `snapshot_replay_equivalence` (event #3 becomes a v1 line-item invoice with `unit_price: 33.33`) and `cli_reconcile_end_to_end` (the t2 invoice becomes a v1 line-item invoice with `unit_price: 5.55`). A wrong upcast (no line-item cents conversion) now cascades into BOTH checks, on top of round 19's `line_item_v1_invoice_total_and_proration`. The grader stays at 14 checks.
  - Two-way validated: buggy workspace grades 2/14 (the two modified checks now fail), the reconstructed reference grades 14/14, and a simulated partial-fix model (fixes everything except line-item upcast) fails 5/14 — the cascade reaches 3 additional checks beyond round 19's single check.
  - Measured baseline n=3 (`bench-2026-12-26T04-48-57`): 71.4/71.4/64.3 = **69.0% mean** — INSIDE the pre-registered 40-75% band (the win criterion is met). The bare model dropped from round 19's 83.3% to 69.0% — a 14.3pt drop into the target band. The cascade is consistent across all 3 runs (cli fails 3/3, line_item 2/3, snapshot-equivalence 3/3 with varying error shapes).
  - Durable artifacts: b28 is now a real 40-75% headroom task (69% mean) instead of a saturated ~83% task — the hard suite's first reliable mid-band anchor alongside b29's clean 0%. The interacting-check cluster is the validated lever: difficulty scales with how many checks the interaction touches (round 19's 1 check = ~1.2pt; round 20's 3-check cluster = ~14pt), confirming round 8's interacting-constraint hypothesis at scale.
- **Round 19 b28 interaction-lever attempt (2026-12-26, null):**
  - Added grader check #14 `line_item_v1_invoice_total_and_proration` to `review/bench/b28-event-sourcing-migration/check`: a v1 invoice whose amount lives in LINE ITEMS must upcast to exact integer cents (never binary float) producing the correct invoice total, AND a partial refund across those lines must conserve cents with largest-remainder tie-break. The grader is now 14 checks. Two-way validated: buggy workspace grades 2/14 (new check fails: line-item invoice total = 0), the reconstructed reference grades 14/14, and single-module variants confirm the interaction is genuine — line-upcast-only fails (proration drift), alloc-only fails (total 0).
  - Measured baseline n=3 (`bench-2026-12-26T04-28-34`): 78.6/85.7/85.7 = **83.3% mean**, above the pre-registered 40-75% band → **null** (the >75% loss clause fired). The interaction check DID fail 3/3 (the defects now interact), but it only added ~1.2pt of difficulty because the model still clears the other 12 checks. The model's `v1_upcast_decimal_precision` failure changed shape to `KeyError: 'subtotal_cents'` — it handles top-level amounts but not line items, exactly the gap the new check exposes.
  - Durable artifacts: a validated 14-check grader whose new check is cross-module by construction (each single-module fix alone fails it), and the evidence that one interacting check is a ~1.2pt lever, not a 10-40pt lever — refining round 8's hypothesis that interacting constraints add difficulty (they do, but proportionally to how many checks the interaction touches).
- **Round 18 b28 recalibration attempt (2026-12-26, null):**
  - Stripped the seven `# BUG:` hint comments from `review/bench/b28-event-sourcing-migration/workspace/ledger/*.py` (grader unchanged, 13 checks) to test whether the hints were why b28 was too easy. Two-way validated: the buggy fixture still grades 2/13 and a reconstructed reference solution — which the repo never had — grades 13/13.
  - Measured baseline n=3 (`bench-2026-12-26T02-37-00`): 69.2/84.6/92.3 = **82.1% mean**, above the pre-registered 40-75% band → **null** (the >80% loss clause fired). The hints were a 2.5pt lever, not the cause. Failure concentrates on `v1_upcast_decimal_precision` (3/3 runs): b28's real difficulty is one Decimal-precision trap, and its five defects are independent, not interacting.
  - Durable artifacts: a two-way-validated b28 reference solution (reconstructable from the grader) and evidence for round 8's interacting-constraint hypothesis as the next calibration lever.
- **Round 17 zero-settle glitch guard (2026-12-26):**
  - Added `zeroSettle` detection to `parseEvents` (`src/events.ts`): a settled run with zero tool calls is the round-16 provider-glitch shape (the model thinks, then stops without acting — b20_1/b24_2). `RunMeta` (`src/engine.ts`) carries the flag and the run log appends `[ZERO-SETTLE GLITCH]`.
  - `review/bench.ts` now excludes zero-settle runs from every mean (per-task and pooled), counts them separately as `settleGlitches`, records `gradedRuns`/`settleGlitches` in `history.jsonl`, and lists them under a new `## Settle glitches` section instead of letting them drag the pooled percentage down or pollute `## Failures`. `review/metrics.ts` `BenchRecord` gained optional `gradedRuns`/`settleGlitches`.
  - Regression test proven red/green (fails with the fix reverted, passes with it); end-to-end wiring verified on a live b24 run (`meta.zeroSettle`, `gradedRuns`/`settleGlitches` in the recorded row). 76 tests green, typecheck clean. Outcome `infra` — measurement hygiene, not a gain.
- **Round 16 saturation audit & evidence-based hard suite (2026-12-26):**
  - Ran the first full-suite baseline calibration sweep (all 26 checked tasks, n=3, pinned model, `bench-2026-12-25T23-31-44`): pooled bare-model score **55.1%** — the first non-saturated number this suite has produced. Classified every task: 9 saturated smoke (b1/b12/b14/b16/b18/b19/b25/b26/b27 at 100%), 8 real-headroom hard tasks (b13/b15/b17/b20/b21/b24/b28/b29, 0–77%), and 8 broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11 at 0–20%, missing their gitignored `workspace/` inputs — infrastructure damage, not headroom).
  - Retagged suite membership to match measurement: `hard` is now b13/b15/b17/b20/b21/b24/b28/b29; **b27 moved `hard`→`core`** (measured 100% 3/3 — saturated, not hard). Loader verified; `npm test` (75) + typecheck green.
  - Found 3/78 runs were provider glitches, not model failures: b20_1 and b24_2 settled after a large thinking block with zero tool calls / zero files written; b13_1 hit Cloudflare 524. b3's two 38.5s 1/25 runs are the same fast-settle shape. Documented as a standing measurement-hygiene target (flag/retry zero-tool-call settles).
  - Recorded the saturation table, classification, and the broken-fixture / miscalibrated-b28 findings in `review/REVIEW.md` (round 16) and `review/metrics/history.jsonl`.
- **Editor thinking-starvation fix, parallel `--suite hard` bench & multi-file hard tasks (2026-12-25):**
  - Added `config.editorThinkingLevel` (default `"low"`) passed to `makeEditorAgent` and `runPi --thinking`, plus `LoopGuard.commitNudge` (live RPC `steer` after 25 calls or 40% of editor budget with zero harness writes) to fix Round 12's thinking-starvation timeout and Round 10's orientation spiral.
  - Upgraded `review/bench.ts` to execute interleaved runs concurrently up to `config.concurrency` (`--concurrency N`, cutting 18-run cloud benchmarks ~3–4× faster) and added `--suite hard|core|all` filtering via `task.json`.
  - Tagged `b15-patch-apply` and `b27-constraint-solve` as `"suite": "hard"` and added two new multi-file hard benchmark tasks with two-way validated graders: `b28-event-sourcing-migration` (Python 8-file event-sourced ledger: buggy 2/13, ref 13/13) and `b29-go-dag-scheduler` (Go concurrent DAG scheduler under `-race`: buggy 0/8 with data race, ref 8/8).
- **Round 15 review artifacts (2026-12-25):**
  - Narrowed `review/overlays/b27rule/` to `APPEND_SYSTEM.md` only (dropped the premise-audit skill; its validated core is carried by the prompt paragraph).
  - Recorded the round-15 A/B (b27+b26+b1, n=3 per arm, `--keep`): a null that closed a question — the skill was NOT the b26 cause (the baseline also missed a check; task variance), and dropping it did not recover the efficiency cost (it lives in the verification paragraphs). The stub-fix survived (4th confirmation); outcome `null`.
- **Round 14 review artifacts (2026-12-25):**
  - Fixed `review/bench/b27-constraint-solve/check`: each hidden puzzle now runs in its own child process with a 20s timeout, so a correct-but-slow solver FAILS that puzzle (3/4) instead of hanging the grader and nulling the whole grade (0/0). Validated against the reference solution (4/4), the extracted slow solver (3/4, no hang), and the stub (1/4).
  - Recorded the round-14 A/B (b27+b26+b1, n=3 per arm, `--keep`): zero null grades (fix confirmed), clean baseline 100% on b27 — round 13's "candidate accuracy win" was the null-grade bug dragging the baseline down; outcome `infra` with a decisive negative sub-result for the candidate (b26 95.2% two rounds running, b27 calls 72 vs 34).
  - Documented the null-grade / saturated-task lessons in `references/loop-quirks.md`.
- **Round 13 review artifacts (2026-12-25):**
  - Added explicit done-language to `review/overlays/b27rule/APPEND_SYSTEM.md` (a working solution passing the given input plus 2-3 hand-picked cases is DONE; a stub or partial implementation is not done) — the evidence-authorized fix for round 12's stub-shipping regression.
  - Recorded the round-13 A/B (b27+b26+b1, n=3 per arm, `--keep`): the done-language removed the 1/4 stub-ship (b27rule 3/3 perfect) and closed the accuracy regression, but the round-12 call reduction reversed (efficiency win was partly the early-stop artefact); outcome `mixed`.
  - Documented the b27 grader null-grade defect and the "efficiency win as bug artefact" lesson in `references/loop-quirks.md`.
- **Round 12 review artifacts & candidate (2026-12-25):**
  - Added `review/overlays/b27rule/` — the `/learn` product on the b27 spiral evidence (`APPEND_SYSTEM.md` spec-as-sole-source + standalone-repro rule, plus the `premise-audit` skill), validated with `review/overlay.ts check`.
  - Recorded the round-12 A/B (b27+b26+b1, n=3 per arm): efficiency win on b27 (calls 135→43, errors 29→3, probe-injection pathology eliminated) with an accuracy regression (pooled 98.4%→88.5%, one run shipped the stub) — outcome `negative`, honestly recorded.
  - Documented the mechanism editor's fourth failure shape (thinking starvation: 9,796 thinking events, 45 distinct tool calls, zero writes, LoopGuard correctly silent) in `references/loop-quirks.md`.
- **Editor reliability, full Pi surface & Harness² `k > 1` parity (M2–M4, 2026-12-25):**
  - Added live RPC repeat-call loop breaker (`src/loopguard.ts` + `runPiRpc()` in `src/pi.ts`) that detects degenerate editor repetition (Round 11's 270× grep loop) and sends `steer` → `abort` over Pi's RPC channel; sandboxed editor & reflector sessions in bubblewrap.
  - Added `rollout_evidence` trigger-grounding validation to `src/extcheck.ts` so extension checks verify their trigger string actually occurred in the reference rollout before running Pi.
  - Added true turn-by-turn RPC session replay (`Task.turns` + `runPiRpc()` in `src/pi.ts`), sending multi-turn session prompts sequentially (`prompt` → `agent_settled` → next turn) instead of flattening all turns into one message.
  - Expanded editable overlay surface (`src/surface.ts`, `src/agentdir.ts`, `src/install.ts`) with Pi prompt templates (`prompts/<name>.md`) and allowlisted runtime settings (`settings.overlay.json` merged into `settings.json`: `defaultTools` +/- deltas incl. `+codemode`/`+tool_search`/`+grep`/`+find`, `codemode`, `defaultThinkingLevel`, `compaction`), backed up & restored cleanly by `/learn undo`.
  - Added Pi SDK subagent (`prompts/patterns/subagent-tool.ts`) and persistent memory (`prompts/patterns/memory-context.ts`) worked patterns, and expanded `REFERENCE_DOCS` to 9 Pi docs (`sdk.md`, `rpc.md`, `codemode.md`, `prompt-templates.md`, `skills.md`, `settings.md`, `extensions.md`, `compaction.md`, `message-types.md`).
  - Implemented Harness² §2.2 task-level recursion (`--k`, `--mode parallel|sequential`) with anonymized selector (`prompts/select.md`) and App. E.6 multi-run probes (`--probes <n>`).
- **Roadmap & visual telemetry (M1, 2026-12-25):**
  - Added phased [ROADMAP.md](ROADMAP.md) covering governance, editor reliability, full Pi platform leverage (SDK/RPC/templates/codemode/settings/subagents), Harness² paper parity (`k > 1`, anonymized selector, 8 components), and unsaturated open-world benchmarks.
  - Added structured append-only benchmark/round metrics log (`review/metrics/history.jsonl`) and shared schema (`review/metrics.ts`); `review/bench.ts` now persists every run automatically (`--round`, `--why`, `--no-record`) and tracks extension fires, extension errors, and input/output tokens.
  - Added zero-dependency visual report generator (`review/report.ts`, `npm run report`) producing `review/charts/accuracy-over-time.svg`, `review/charts/efficiency-over-time.svg`, `review/charts/timeline-and-mechanisms.svg`, and `review/PROGRESS.md` with annotated "why" markers.
- **Mechanism editor & code-checked extensions (Round 10, 2026-12-24):**
  - Added a third editor scope (`prompts/propose_mech.md`) that writes Pi extensions: tools, `tool_call`/`tool_result` hooks, finish checks (`agent_before_settle`), context and compaction hooks. Editors receive the running Pi's docs and worked examples (`prompts/example/`).
  - Extensions ship a `.check.json` and are executed in the real Pi with a scripted canary model (`src/extcheck.ts`, `src/canary.ts`), both with and without the extension, before any model budget is spent.
  - Added Linux `bubblewrap` worker sandboxing (`src/sandbox.ts`, disabled with `"sandbox": false`).
  - Added `review/unattended.ts` to run sandboxed, test-gated review rounds on a local branch (`--rounds 0` for continuous mode, `--push-on-gain` to push only when validated gains are found).
  - Added `review/overlay.ts` (`check`, `install`, `undo`, `status`) and `review/overlays/` candidates (`bashcap`, `efficiency`, `shipwhen`).
- **Benchmark suite & tasks (Rounds 6–10, 2026-12-19 – 2026-12-24):**
  - Added reusable held-out accuracy benchmark (`review/bench.ts`) with alternating arms, permutation tests, tool-call/error metrics, and `--keep` record retention.
  - Added held-out benchmark tasks `b1`–`b27` (including premise-trap `b26` and constraint-solver efficiency task `b27`) and training tasks `t1`–`t10` (including spiral-shape `t10`).
- **Autotune review loop skill (Round 9, 2026-12-24):**
  - Added `.agents/skills/autotune-loop/` (`SKILL.md`, `references/paper-method.md`, `references/loop-quirks.md`) encoding the Harness² self-improvement loop.

### Changed
- **Continuous loop & push-on-gains discipline (2026-12-25):**
  - Updated `autotune-loop` `SKILL.md` to run continuously across roadmap items instead of stopping after one round to ask, to require `CHANGELOG.md` and visual report updates, and to push commits only when validated gains are found.
  - Removed benchmark phrasing ("the grade") from `review/overlays/shipwhen/overlay.json`.
- **Mechanism editor prompt (Round 11, 2026-12-25):**
  - Added session-budget pressure and mandatory rollout trigger-shape verification to `prompts/propose_mech.md` (validated on clean `t10` rollout: stopped dead-code extension; dirty `b27` rollout exposed a non-deterministic repetition loop targeted for M2).
- **Honest worker arms (Round 10, 2026-12-24):**
  - Workers run the user's Pi plus the candidate overlay and nothing else. Moved the bash timeout cap to an ordinary candidate (`review/overlays/bashcap`) and removed the unverified `programmable` layer.
- **Lean consolidation & settle grace (Rounds 5–6, 2026-12-19):**
  - Updated consolidator prompt to prefer lean overlays and concise task-agnostic skills.
  - Reduced Pi child settle watcher grace from 60s to 5s.

### Fixed
- **Registry-qualified model refs (Round 9, 2026-12-24):** `resolveRole` in `src/index.ts` now stores `${model.provider}/${model.id}` so slash-containing model IDs (e.g. `inference-loan/arc-inference/qwen4-35b-a3b-unlocked`) do not drop their real provider.
- **Workspace-less task folders (Round 9, 2026-12-24):** `loadFolderTasks` treats a missing `workspace/` directory as an empty starting directory instead of throwing.
- **Hand-placed `APPEND_SYSTEM.md` tracking (Round 10, 2026-12-24):** A marked block placed in `APPEND_SYSTEM.md` by hand now counts as active in reference runs and is restored by `/learn undo`.
- **Hook errors & editor timeouts (Round 10, 2026-12-24):** Extension hook errors are recorded as `extensionErrors` / `[HARNESS ERROR]`; editors hitting their timeout record `TIMED OUT` instead of masquerading as `KEEP_BASE`; side-requests from `pi-memory` are no longer counted as agent turns in canary checks.
- **Overlay-owned skill collisions (Round 7, 2026-12-19):** Added `ValidateOpts.ownedSkills` so the consolidator no longer drops skills that `pi-autotune` itself installed.
- **Consolidator evidence gate & fallback reporting (Rounds 2–3, 2026-12-19):** Scoped the hedge gate strictly to the component field (between arrows) and extracted `<notes>` before prepending `FALLBACK (validator: ...)` so fallback reasons are never lost.
- **Driver & verification fixes (Rounds 1, 5, 2026-12-19):** `review/drive-learn.mjs` treats the custom report message as completion instead of waiting for idle timeout; `src/tasks.ts` keeps stderr alongside JSON grader output; `src/index.ts` prevents library ablation sub-stages from rewinding the `verify` progress step.
- **Diff headers, arg validation, snapshot budget, live skill refresh (2026-12-18):**
  - `treeDiff` emits GNU-compatible unified-diff hunk headers.
  - `/learn --verify` and `--runs` require values; `--yes` skips `--verify` cost confirmation.
  - Session-start snapshot runs under a 5s budget and cleans up partial state on expiry.
  - Skill-collision checks refresh from the live config before each task.
  - `runProc` stops accumulating stdout once `maxCapture` is reached; `looksLocal` recognizes `172.16/12` and IPv6 ULA; ledger records adopted harness hashes.

### Benchmarks & Validated Findings
- **Round 9 (`shipwhen` rule on `b27`):** Replicated efficiency gain — cut tool calls ~58% (`33→14`, `75→31` over `n=2+1`) and tool errors ~67% (`10→2`) at `100%` accuracy (wall-clock unchanged).
- **Rounds 6–9 (saturation & bloat findings):** Empty baseline scores `96–100%` on `b1`–`b26`; bloated prompt rules hurt accuracy (`100%→96.8%` in R6) and doubled runtime/calls on `b15-patch-apply` (`203s→429s` in R8).

## [0.1.0] - 2026-11-19

First release.

- `/learn`: learns from the session you're in, in the background, and asks before
  applying. The folder's starting state is saved when each session starts, or rebuilt
  for older sessions, so the work can be replayed from where it began. Live progress:
  current step, a checklist of steps, elapsed time.
- `/learn <task-folder>...` learns from task folders instead. `--verify <dir>` measures
  the proposal on held-out task folders (alternating arms, permutation tests) before
  you decide.
- `/learn undo` restores the backup taken before the last apply. `/learn stop` cancels
  a running job.
- An evolving experience library, the paper's harnessing-level recursion. Entries are
  reused selectively and re-verified. Every reuse is tracked (cited, provenance, survived
  the probes). Reused entries are revised with new evidence, and contradicted or superseded
  ones are retired. Each report shows how the improvement process learned, and
  `--verify` runs the w/o-library ablation on held-out tasks.
- Per-provider request limit, enforced by a local proxy for every pi process the tool
  starts, subagents included. Asked on first use; defaults to 1 for local servers.
- Validator for structure, portability, scripts and generality, plus an evidence gate on
  the consolidated overlay.
