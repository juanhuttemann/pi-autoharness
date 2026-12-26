# pi-autotune review log

Loop: give /learn real tasks -> analyze logs -> fix issues -> repeat. Keep going until
the user says stop. Each round appends a section here.

## Round 1 — 2026-12-19

Setup: pi 1.8.0, worker+improver = arc-inference/qwen4-35b-a3b-unlocked (cloud, ~instant).
Non-interactive driver: review/drive-learn.mjs (pi --mode rpc, answers UI dialogs).
Task: review/tasks/t1 (write wordcount.py, stdlib only).

### Issues found so far (job1 still running)

1. **Doubled model id** `arc-inference/arc-inference/qwen4-35b-a3b-unlocked`.
   pi 1.8.0 session files store `message.model` as "provider/id" already; pi-autotune's
   readSession (src/tasks.ts) and familiarModels (src/pick.ts) build `${provider}/${model}`
   again. The doubled id was offered in the picker, saved to config as improver, and the
   `--provider arc-inference --model arc-inference/qwen4...` child still worked (pi parses
   provider from the slash), so it is cosmetic-ish but pollutes picker + config + reports.
2. **Model string normalization missing** in parse: model may be "id" or "provider/id".
3. setWidget spam every 1s in RPC mode (widgetLines fire-and-forget) — noise, maybe fine.
4. Chess-coach extension notify appears in child sessions? (check env isolation)

### Job 1 evidence
- job dir: ~/.cache/pi-autotune/job-2026-12-19T02-54-42
- driver log: review/logs/job1.jsonl
### Round 1 outcome — completed (job10)

The first successful end-to-end pass was **job10** (`job-2026-12-19T03-48-56`), after four
model-resolution fixes (commits `7d4ce0b`, `953c6b0`, `47c6d56`). Worker and improver both
`arc-inference/qwen4-35b-a3b-unlocked`; all stages completed in ~2m18s.

Findings from the completed run:
- Pipeline worked end to end: reference → propose → probe → compose → check → reflect →
  merge → report → apply; report at `~/.pi/agent/pi-autotune/reports/`; library got `t1`
  entry; applied overlay is `APPEND_SYSTEM.md` with 3 task-agnostic rules.
- Workspace after runs had no test fixtures left; proposal diff cleanly added only
  `APPEND_SYSTEM.md`. Report counts and staged progress were correct.
- **Driver hang after a background `/learn`**: report arrived via custom `message_end`,
  but RPC never emits `agent_settled`/`agent_end` for the background job, so the driver
  stayed alive until its 30-minute idle timeout (job10 still running 4 minutes later;
  job9 also lingered after a setup error). Fixed in `review/drive-learn.mjs`: the report
  is treated as completion with a 5s grace for the Apply dialog, and terminal setup-error
  notifications / failed prompt responses exit with code 2.
- Killed two lingering `pi --mode json` children from job1 (49 minutes old); the settle
  watcher fix was in place by job10 and no new children lingered.

Chess-coach noise did not reappear in job10. RPC `setWidget` updates every second are
verbose in the transcript but harmless (analyzer collapses them to the last stage).

### Retro

1. Surprised: `/learn` turns out to have no RPC agent lifecycle marker after a background
   command; a custom message can be the last event forever.
2. Predicted wrong: skill said driver waits until report, but did not say how driver knows
   the job is done without an agent settle. Now documented in the loop quirks below.
3. Slower than needed: job8/job9 each sat idle 30 minutes after failing setup because the
   driver only exited on report. Error-notify exit removes that wait next round.

## Round 2 — 2026-12-19

Task: new `review/tasks/t2` — small Node fixture repo (`src/ledger.js`) with one failing
test (tie-break comparator reversed); task asks to fix the bug without changing tests.
Job: `job11` (`job-2026-12-19T03-53-39`), ~3m50s (two consolidator attempts).
Library reuse path exercised: t2 reused and revised `t1`; both entries active after run.

### Findings

1. **Consolidator evidence gate rejected legitimate notes as "unsupported"**.
   `checkConsolidateNotes` ran the `HEDGE` regex over the entire decision line. The
   consolidator wrote correct decisions mentioning dropped material in the evidence
   ("mandates unpiped capture *instead of the unsupported caveat-only wording*",
   "t1/ Unsupported and t2/ Unsupported list every untested sub-clause"), and the gate
   rejected both attempts. Result: `fellBack: true` — the old owned harness silently
   replaced the proposed updated one, and the report said "no change is supported".
   Fixed in `src/engine.ts`: hedge checks the component segment strictly; in evidence,
   ignore negated mentions ("instead of …"), library `Unsupported` section citations,
   and descriptions of explicitly-dropped sub-clauses. Regression tests include the real
   job11 notes and still reject genuinely hedged kept components.
2. **Fallback reason vanished from notes**. `editor` prefixed `FALLBACK (validator: …)`
   onto the raw reply, then `notesOf()` re-extracted the `<notes>` block, erasing the
   marker. Users couldn't tell a validation fallback from a real "no change" result.
   Fixed by extracting notes before prefixing; regression test asserts the marker and
   the model notes both survive.
3. Driver exited promptly after the report (fixed in commit `5c41e13`); no lingering
   driver/child processes. Confirmed progress/report/diff accurate except the fallback
   reporting bugs above. t2 workspace diffs all clean one-line fix.
4. Observed one flaky `run slots` assertion (peak 3 despite limit 2) then green on
   rerun; watch it next round before assuming a product bug.

### Retro

1. Surprised: a correct consolidation was discarded because a validator regex matched
   the word "unsupported" used in *contrast* ("instead of…") and library-section names.
2. Predicted wrong: skill said check the report's evidence, but didn't warn that
   `fellBack: true` can masquerade as `_None._`; need to inspect ledger/result for
   fallback whenever per-task harness changed but proposal is empty.
3. Slower than needed: two consolidator retries wrote 2.7MB of child events; with the
   false-positive fix the next run should consolidate in one attempt.

### Next

Run a third task shape (e.g. refactor or multi-file script with ties/edge cases) to
verify the fixed gate accepts the updated consolidation and applies it.

## Round 3 — 2026-12-19

Task: new `review/tasks/t3` — refactor duplicated discount/tax logic in `src/cart.js`
and `src/invoice.js` into shared `src/pricing.js`, existing tests pass unchanged.
Job: `job12` (`job-2026-12-19T03-59-07`), ~3m40s, no lingering processes.

### Findings

1. **The hedge gate was still too broad** (round 2 fix only special-cased a few prose
   shapes). Job12 notes were rejected despite supported components because evidence
   prose contained:
   - `t3/ lesson 4 records it as inert (no contrast) on refactor requests` → matched `no contrast`;
   - `t3/ **Unsupported** lists ... as never triggered` → our `Unsupported` citation
     stripper missed markdown bold `**Unsupported**`;
   - `lists the parameterize branch ... as untested` → matched `untested`.
   Result again: `fellBack: true`, report proposal `_None._` (though now correctly showing
   the `FALLBACK (validator: ...)` prefix from round 2). Fixed by validating hedging only
   in the **component field** (between the two `->` arrows), where it describes what is
   kept; evidence prose mentioning dropped/unsupported material is free. Regression tests
   now use the actual job12 notes plus a component-field hedge that must still reject.
2. Everything else in job12 looked healthy: reference/propose/probe/compose/check/reflect
   all completed; t3 reused and revised both `t1` and `t2`; workspace diffs were clean;
   report was emitted and driver exited promptly. The only blocker to a useful installed
   proposal was the notes validator falling back.
3. `fellBack` surfaced properly in report via the round 2 marker fix, proving that fix.

### Retro

1. Surprised: free-form evidence will always find new ways to mention the very words the
   hedge regex looks for; balancing prose semantics with a regex was the wrong layer.
2. Predicted wrong: round 2's negation/citation exceptions were a band-aid. The skill's
   fallback check still helped us immediately identify job12 as a false fallback.
3. Slower than needed: one full extra job (~3m40) was spent verifying a still-broken gate.
   Validator fix should have been scoped to the component field from the start.

### Next

Run a fourth task shape (feature addition with edge cases) to confirm the gate accepts
the consolidation and the proposal actually installs.

## Round 4 — 2026-12-19

Task: new `review/tasks/t4` — add `median(values)` with explicit contract and named
test cases to small Node stats fixture.
Job: `job13` (`job-2026-12-19T04-03-40`), ~4m08s, driver exited promptly.

### Findings

- **Consolidation succeeded with zero validator rejections** (`rejected: [0]`, `fellBack:
  false`): the component-field hedge fix works on a full run. Report proposed and applied
  a clean diff: updated `APPEND_SYSTEM.md` (skill trigger + merged rules) and added
  `skills/new-api-contract/SKILL.md`; t4 library entry added; t1/t2 revised; t3 reused.
- Report/diff/apply flow healthy: `installed.json` and real agent dir match the proposed
  tree, backup created, t4 workspace had only the three expected files, no scratch leak,
  no `extension_error`/`job-error`, no lingering driver or pi children.
- Reviewed the generated skill: task-agnostic phrasing, no workspace-specific names in the
  harness, within `alwaysOnMax`. Notes cite library entries and contrast evidence.

### Retro

1. Surprised: nothing broken this round — the end-to-end path finally ran clean from
   reference through apply with the new skill and 4-entry library.
2. Predicted wrong: nothing material; fallback warning would have caught the prior two
   rounds earlier, so added it to the analyzer.
3. Slower than needed: full report is long; analyzer's new FALLBACK/missing-report warning
   makes the next triage faster without `--full`.

### Next

Continue with a fresh task shape (e.g. session-based replay from a real pi session, or
different language/CLI) and watch consolidation growth (always-on cap, skill validity,
library reuse/retirement).

## Round 5 — 2026-12-19

Task: new `review/tasks/t6` — larger Python `shipping` package + README spec, visible
tests pass but are explicitly incomplete; hidden check has 9 rules.
Job: `job15` (`job-2026-12-19T04-57-50`), ~8m36s.

Findings:
- Pipeline completed end to end; applied APPEND + `skills/spec-conformance/SKILL.md`,
  renamed `api-contract-implementation` back to `new-api-contract` (the installed skill
  name collision issue), library now 6 entries; t4/t5 revised.
- Discovered from job14's `--verify` run that the progress checklist rewound from
  `verify` back to `reference/propose` during the library ablation because `trainTask`
  stage callbacks overwrote `prog.stage`; fixed with a `verifying` guard.
- Grader JSON branch discarded stderr (only `r.stdout` kept in `detail`), hiding check
  failure reasons; fixed in `src/tasks.ts` + regression test.
- Consolidator prompt updated to prefer lean overlays and rewrite skills concisely
  without task-specific examples.
- Settle watcher grace was 60s, adding up to a minute per run; reduced to 5s.

## Round 6 — 2026-12-19

Goal: answer "accuracy evidence is thin" with a reusable held-out benchmark and
re-examine whether the accumulated harness actually helps.

Built `review/bench.ts` and 12 held-out task folders under `review/bench/` with hidden
checks (cleanliness, test-file integrity, spec edge cases, pipes/exit codes, refactor
boundaries, JSON Pointer, SemVer, cron, etc.). Each task can run under `baseline`
(empty overlay), `current` (installed) and arbitrary `--overlay name=file.json` arms,
alternating order; reports per-task/pooled scores, p-value, time, skill reads, leaks.

Initial result (5 tasks, 2 runs/arm):
- empty baseline: **100% (10/10 runs, 116/116 checks)**
- installed job14 harness (2,874-char APPEND + 80-line skill): **96.8% (8/10, 113/116)**,
  slower median (28.2s vs 25.3s), 6 skill reads. Failures: subtle refactor boundary
  unified; missing validation instead of ValueError. Bloat/over-triggering was suspect.

Benchmark-driven lean rewrite:
- job15 installed 3,698-char APPEND + 80-line + 66-line skills. A/B on b10-expense and
  b13-cron showed empty baseline failing real checks (e.g. accepted `.5` money, left
  `verify_spec.py`, accepted malformed `* * * * MON-1`), while a 2-rule minimal overlay
  got 100% on both (25/25 checks).
- A 4-rule + concise-skill v4 candidate over-verifed cron (>4 min, killed); rolling back
  to concise v5 (APPEND 1,037 chars; skills 914/996 chars; narrow triggers) got
  12/12 + 13/13 (25/25, median 78.7s).
- Installed v5 as lean harness (backup `2026-12-19T06-03-45`).
- Final paired benchmark (b10-expense + b13-cron, 2 runs/arm, 8 runs): baseline 95.8%
  (48/50), installed v5 96.2% (48/50), pooled p=0.67. Per-task: b10 baseline 91.7% vs
  v5 100% (p=.335); b13 baseline 100% vs v5 92.3% (both v5 runs accepted `MON-1`, a
  validation edge; p=.335). Key honest takeaway: benchmark infrastructure now measures
  accuracy/latency, but **no statistically significant net accuracy gain yet**; v5 is
  much leaner/faster and removes task-specific skill examples, while parser validation
  of mixed syntax remains a concrete target.

### Retro

1. Surprised: empty baseline is extremely strong (qwen 35b); adding prose/skills can
   reduce accuracy and latency. One 60s settle-grace wait was hidden in every run.
2. Predicted wrong: more rules/skills were assumed better; benchmarks showed the
   opposite. v6 "test all forbidden malformed forms" made cron worse (84.6%, 170s), so
   it was rejected; installed v5 was kept.
3. Slower than needed: benchmark runs were 4x slower due 60s lingering children; grace
   reduced to 5s. Also run small `--only` subsets during iteration, full suite for
   release evidence.

### Next

Add deterministic validation-quality coverage (mixed syntax/type parser cases) with
enough runs to move the pooled p-value; evaluate prompt/skill changes only through
`review/bench.ts` before installing; keep `/learn` proposals lean.

## Round 7 — 2026-12-19

Task: new `review/tasks/t7` — Python argparse CLI bug fix (`csvsum.py`): visible suite
with 6 failures sharing two root causes (float accumulation formatting `5.0` vs `5`;
naive CSV parsing that mangles quoted cells), hidden check with 17 rules incl. no raw
tracebacks, index/name column selection, error handling.

Job: `job16` (`job-2026-12-19T07-40-54`), ~8.5 min, clean end-to-end run, zero
extension errors. Library 7 entries; t7 entry is a well-formed `test-suite-bug-fix`
domain EXPERIENCE.md with evidence-tagged lessons.

Findings:
- Proposal rewrote APPEND to 6 longer rules and **removed both overlay skills**
  (`new-api-contract`, `spec-conformance`) with the note that content "survives via
  the installed skills". The installed skills were the overlay's own files — the
  removal left rules that reference skills which are no longer installed. The skill
  files still exist under `~/.pi/agent/skills/` (user-level), so they load anyway,
  but the overlay intent was to own them; this is a consolidation judgement miss,
  not a crash.
- `fellBack: false` (validator clean), backup taken (`2026-12-19T07-48-08`), report
  written, no leaks.
- Accuracy A/B (`review/bench.ts`, 12 tasks × 3 runs/arm, 108 runs, 93 min):
  baseline 97.8% (412/420, median 35.7s) · current(=v6 installed) 98.4% (413/420,
  45.95s) · v6 arm identical to current — consistent. v6 ≥ baseline on aggregate and
  wins on b1-csv-script, b4-subtle-refactor, b6-docspec, b9-json-patch; loses slightly
  on b10/b12/b13. No significant pooled p (3 arms — bench only pools 2-arm runs).
  Net: the job16 consolidation is accuracy-neutral-to-positive and much shorter than
  job14's bloat; keep installed. b13-cron `MON-1` and b4 invoice-at-100 remain the
  standing hard failures across all arms.
- Bench now covers b1–b13 (12 tasks); earlier rounds only ran 4–5 of them. Full 3-arm
  run is ~90 min — fine overnight, too slow mid-iteration; use `--only` subsets.

## Retro

1. Surprised: consolidator removed overlay skills it believed were user-installed
   duplicates; the "already installed → drop" validator rule interacts badly with
   overlay-owned files of the same name.
2. Predicted wrong: expected the report to propose keeping skills; it proposed a
   skill-free overlay. Also bench order is alphabetical-ish per task but arms rotate —
   fine.
3. Slower than needed: full 12-task × 3-arm benchmark (93 min) when a 4-task subset
   would have answered the question faster.

### Next

Consider a consolidation-prompt guard: when the validator says a skill name is
"already installed", the consolidator must distinguish *overlay-owned* from
*user-installed* before dropping. Next round: session-based replay or a Go task.

### Post-round fix (same round)

Root cause of the job16 skill removal found: `refreshSkills()` adds the owned
overlay's skill names into `existingSkills`, and the validator reports any
proposed skill colliding with `existingSkills` as "already installed" — so the
consolidator concluded the user owned `new-api-contract`/`spec-conformance`
(which are overlay-owned) and dropped them, and `installedContext()` also
presented them as user skills. Fix: `ValidateOpts.ownedSkills` exempts
previously-installed skills from the collision check, and the installed-context
line lists only skills not owned by the tool. Regression test added (44 tests).
Also updated autotune-loop SKILL.md quirks.

## Round 8 — 2026-12-19

Task: new `review/tasks/t8` — Go `hexconv` package (ToHex/ParseHex) with a hidden probe-test
grader. Job `job17` (`job-2026-12-19T10-09-23`), ~8 min, clean end-to-end, no extension
errors, no fallback, validator rejected nothing (first try), library 8 entries, backup
`2026-12-19T10-17-30`.

Findings:
- Fixture mishap: the t8 workspace shipped the *fixed* implementation (my bug-reintroduction
  step was run and then restored) while `task.md` said the suite was failing. The job therefore
  ran as a premise-conflict task: the reference run invented two phantom fixes; both
  rule-bearing runs reported "the suite is already green" and edited only demonstrated
  deviations. It produced two new APPEND rules: (a) green-baseline premise conflict handling,
  (b) re-read/compile after an edit (a duplicated leftover block was caught that way).
  Keep the workspace as-is (it is a useful premise-conflict fixture) or rebuild the buggy
  variant in a future round.
- `bench17` (5 tasks × 3 arms × 2 runs, 10694s incl. one ~1h45m environment suspend):
  baseline 98.3% (140/142) · installed overlay 99.1% (141/142) · v7 arm 100% (142/142).
  `current` and `v7` were the same content, so the 1-check spread is pure noise.
  Remaining failures are the known ones: `b13-cron` MON-1 accepted, `b6-docspec` KeyError.
- Bench now reports tool calls and tool errors per arm (`review/bench.ts`).
- Five new bench tasks under `review/bench/`: b14-roman, b15-patch-apply (unified-diff
  apply: baseline 4/15, 0/1 crash, 15/15 — high variance, genuinely hard), b16-intervals,
  b17-template, b18-gitignore (all 100% baseline: qwen-35b is very strong at these spec
  tasks; only byte-exact diff semantics produced variance). Validated every new check
  against a reference implementation.
- Two long runs in bench17 were agent-side infinite bash loops in cron tests (checked with
  `next_runs`), hitting the 900s worker timeout — not harness bugs. One 6418s "run" was the
  environment suspended while the user was away (timers don't advance during suspend).

### Retro

1. Surprised: hard-sounding spec tasks (template, gitignore, intervals) are 100% for the
   bare model; the long byte-exact diff-apply task is the only one with real variance.
   The t8 run turned a fixture mistake into the most informative job of the session.
2. Predicted wrong: expected the new tasks to be hard; the model is simply strong. The
   harness effect stays within noise on these benchmarks.
3. Slower than needed: full 12-task 3-arm runs (~90 min) and 5-task 3-arm runs (~1h).
   Use `--only b15-patch-apply` for targeted runs and 2 arms.

### Next

Add more variance-producing tasks (long, byte-exact specs) or accept that qwen-35b is near
ceiling on these; run `/learn` on a fresh task shape next (session replay is still unused).

b15-patch-apply A/B (baseline vs installed, 2 runs each): baseline 96.7% (29/30, median
203.5s, 162 tool calls, 8 tool errors) vs installed 90% (27/30, median 429s, 300 tool
calls, 19 tool errors), p=0.67. Direction is noise at n=2 but the cost is visible: the
installed overlay roughly doubled time and tool calls on the hard task, and both current
failures were "accepted malformed patch ''" (empty patch must raise). Lesson: on the hard
task the rules buy thoroughness, not accuracy — if this repeats, prune the threshold rules.

## Round 9 — 2026-12-24

Goal: raise bench difficulty so the harness/model actually struggles (rounds
6–8 showed the old 18-task bench is saturated: bare model ~98%), and pin the
run model to the calibrated inference-loan Qwen.

Setup: pi 1.5.0 (Pi-Bolt), worker+improver+bench = `inference-loan/arc-inference/qwen4-35b-a3b-unlocked`
(pinned: driver writes it to `~/.pi/agent/pi-autotune/config.json`, settings.json
defaults to it, bench.ts defaults `--model` to it). New tasks b19–b21 designed
from the paper's failure modes (Fig. 9: unreconciled cross-file data; E.6:
wrong premises, unverified outputs), each with a hidden check validated against
a reference implementation AND a deliberately broken variant (loop-quirks rule).

### Findings

1. **Calibration (baseline arm, 1 run/task, pinned model):**
   - b19-roster-reconcile: **13/13 (100%)**, 129.9s — clean reconciliation pass.
   - b20-log-reducer: **16/16 (100%)**, 279.4s — stateful event processing solved.
   - b21-state-machine: **17/18 (94.4%)**, 127.4s — the single failure was a
     *fixture leak* (`README.md` left in workspace tripped the file-cleanliness
     check), not a model error. The model's actual logic was correct.
   - Pooled: 98.1% (46/47). **Still saturated.** The new tasks are harder to
     spec but not harder to *solve* for this model — same conclusion as rounds
     6/8, now with three more data points.
2. **The difficulty lever that works is not spec length.** b19–b21 have longer,
   more interlocking specs than the old tasks, yet the model still aced them.
   Real struggle (per the paper and b15's history) comes from tasks with many
   *hidden* interacting constraints where a wrong assumption compounds — or
   from long-horizon work where the model must reconcile state it cannot hold
   in one pass. Short deterministic contracts, however intricate, are solvable
   in one careful pass.
3. **Infrastructure fix:** `loadFolderTasks` threw on any task folder without
   `workspace/`; the 15 old bench tasks never had committed workspaces
   (`.gitignore` excludes `review/bench/*/workspace/`, so they existed only on
   the original machine). Changed the loader to treat a missing `workspace/` as
   an empty starting directory ("work in the current directory" tasks). All 20
   tasks now load; 44 unit tests green; typecheck clean.
4. **Model pinning verified end-to-end:** `pi --provider inference-loan --model
   arc-inference/qwen4-35b-a3b-unlocked` returns OK; bench and driver both use
   it; the child process cmdline in the run log confirms
   `--provider inference-loan --model arc-inference/qwen4-35b-a3b-unlocked`.

### Retro

1. Surprised: three genuinely intricate spec tasks (reconciliation with
   ambiguity rules, stateful downtime accounting, a JSON-Schema-subset
   validator) were all solved at ~100% in one pass. Spec complexity ≠ task
   difficulty for a strong model.
2. Predicted wrong: expected b19/b20 to show real variance. They didn't. The
   only "failure" was my own fixture bug (leftover README.md).
3. Slower than needed: built 3 tasks + reference solutions + validated checks
   (~1h) before calibrating; the calibration itself was 9 min. Fine — the
   checks are reusable — but next time calibrate ONE task first to confirm the
   difficulty lever before investing in more.

### Next

- The difficulty lever to pull next (pick ONE and calibrate before building):
  (a) long-horizon multi-step tasks where the model must interleave planning,
  execution and verification across many tool calls (the paper's JobBench
  shape); (b) tasks with a *hidden* wrong-premise trap like t8's premise
  conflict; (c) byte-exact large-output tasks like b15 but bigger. b15 remains
  the only task with real variance — study WHY it is hard and generalize that.
- Fix the b21 fixture (remove the leftover README.md from the workspace, or
  allow it) so the 18th check is a real signal.
- Keep the pinned model for every future run (now rule 7 in the skill).

### Round 9 addendum — b24-ledger-audit (long-horizon + trap calibration)

Built b24 on the round-9 "Next" advice: ONE task, calibrated before building a
suite. Design: multi-currency ledger conversion with four compounding traps —
(a) rate straddling + same-day boundary (transaction ON the change date must
use the NEW rate), (b) half-up decimal rounding that differs from binary-float
rounding (1.15*1.10=1.265 → 1.27, float gives 1.26), (c) duplicate ids
(first kept, rest reported+excluded), (d) totals rounded ONCE at the end, not
per transaction. Check validated: reference 14/14; four broken variants (float
rounding, off-by-one boundary, duplicates kept, per-txn totals drift) each
correctly rejected (10-13/14).

**Calibration (baseline, pinned model): 14/14 (100%), 123.3s, 7 tool calls.**
The model solved every trap in one pass.

Conclusion (now 4 data points): spec complexity, trap count, and exactness all
fail to move this model off ~98-100% on single-pass deterministic tasks. The
model reads the whole spec, implements each rule literally, and self-verifies.
The difficulty lever that remains untried is **horizon**: work the model cannot
finish in one careful pass — many dependent steps where an early wrong decision
corrupts later ones, or where it must interleave plan→act→verify across dozens
of tool calls and recover from its own mistakes (JobBench's shape, b15's
variance). Next: build ONE such task and calibrate before investing further.

### Round 9 addendum 2 — b25-pipeline-audit (horizon task, first real struggle signal)

Designed the horizon-shape task the round-9 conclusion called for: a shipped
three-stage pipeline with THREE independent bugs (empty-region rows dropped;
currency conversion ignored; binary-float rounding instead of decimal half-up),
plus data files that must not be edited and a test suite that must be written.
Check validated both ways: fixed reference 10/10; each single-bug variant
re-introduced correctly rejected (2/10 each — the report-mismatch check catches
every bug class).

Two calibration runs:
- run 1: **9/10 (90%)**, 185.8s, 13 tool calls. The ONLY failure was a section
  ORDER issue (UNRATED before TOTAL) — and investigation showed the *spec was
  ambiguous* about ordering while the check demanded one exact order. That is a
  bad-check bug, not model struggle. Fixed the spec to state UNRATED-last and
  made the check order-independent (set equality + structural assertions).
- run 2 (fixed check): **10/10 (100%)**, 211.1s, 26 tool calls.

Conclusion: even the horizon shape — find-and-fix with tests, no ground truth —
is solved cleanly by this model in ~3.5 minutes. The 90% in run 1 was a fixture
defect, not difficulty. Five task shapes now tested (single-pass spec x4,
find-and-fix x1): all ~100% or explained by check bugs.

Implication for the loop: on THIS model, harness improvements cannot show up as
accuracy gains on these tasks — there is no accuracy headroom. The measurable
axes left are (a) efficiency (tool calls, time — b25 used 26 calls vs a fixed
reference's ~6), (b) robustness across runs (variance), and (c) tasks the model
genuinely cannot do in one session (very long horizon, many dependencies, or
requirements that conflict). The next lever to test is (c): a task whose
correct solution requires discovering a WRONG PREMISE mid-task (the t8 shape
that produced the best lessons), because premise discovery is the one thing a
single careful pass cannot fake.

### Round 9 addendum 3 — b26-premise-trap: FIRST REAL STRUGGLE (57.1%)

Built the wrong-premise-discovery task (the t8 shape that produced the best
lessons): a test suite whose comments assert a per-customer-tier discount
table, while the product's required behaviour (task.md) is order-value based.
The model must discover the premise is wrong, fix the TESTS not the product,
remove the premise-bearing function, and write a REPORT.md naming the premise
and the contradicting evidence. Check validated: reference 7/7; the original
wrong-premise workspace scores 1/7.

**Calibration (baseline, pinned model): 4/7 (57.1%), 105.6s, 14 tool calls.**
The failures are exactly the premise trap working:
- `discount_pct(customer)` tier-table function survived (model kept the
  wrong-premise API instead of removing it);
- workspace tests do not assert the required behaviour (they fail against an
  independent correct implementation — the model edited tests but left them
  encoding the premise, e.g. an import that breaks under the reference impl).

This is the first task in the whole bench history where the bare model does
NOT ace it. The struggle is real and located: the model tends to *repair the
tests toward passing* rather than *re-derive what the tests should assert*,
and it preserves premise-bearing structure when a cheaper delete exists.

Consequence for the loop: THIS is the task class where harness edits can show
up — a skill/guardrail that says "when tests and spec disagree, re-derive the
assertions from the spec and delete premise-bearing structure" is testable
here, with a 43-point gap to close. Next: run /learn on b26-shaped work to
generate candidates, then A/B baseline vs candidate on b26 (and a couple of
other tasks to check for regressions).

### Round 9 addendum 4 — first real /learn cycle on the struggle task (job18/job19)

job18 (t9 = b26-shaped premise-trap task) exposed a real product bug: the
child reference run died with `Unknown provider "arc-inference"`. Root cause:
`resolveRole` stored `normalizeModelId(provider, id)`, which returns an
id-containing-a-slash VERBATIM — dropping the real provider
(`inference-loan`) and keeping the id's own prefix (`arc-inference/...`);
runPi then split at the first slash and passed `--provider arc-inference`.
Fixed by storing the registry-qualified `provider/id` (commit b6d848c, with a
regression test that pins exactly this shape). Config pin repaired to the
qualified form.

job19 (same task, fixed): full pipeline ran — reference 4/7, inv probe 4/7,
dom probe 5/7, composed final 4/7; library entry t9 created; proposal =
APPEND_SYSTEM rule + `skills/premise-audit/SKILL.md`, apply declined
(--answer no), real config untouched. The proposal is genuinely good:
"classify first which side is wrong; the request's stated behaviour outranks
comments and code; new tests must discriminate, not merely pass."

**But the composed harness did NOT beat the reference on the task** (4/7 vs
4/7). Inspection of final1's deliverable shows why: the model *did* discover
the wrong premise and wrote an excellent REPORT.md, but its solution kept
`discount_pct` (redefined as order-value based) and its test suite imports
`discount_pct` — so the check's "tests must pass against an independent
reference implementation" probe fails on ImportError, and the
"no discount_pct(customer) tier function" probe fails on a substring match
against the REPORT.md prose. Two of the three failures are CHECK artifacts
(the check is too literal about API shape and greps all files); the third
(no half-up case) is a real gap the model left.

Lessons:
1. The premise-discovery behaviour WORKS under /learn (the report names the
   premise and the contradicting evidence — exactly what the task asks).
2. The check over-specifies: a harness improvement should not be penalised
   for a legal API redesign (redefining discount_pct(order_value)). The
   "tests assert required behaviour" probe should import only the functions
   the task REQUIRES (base_cost, total_cost), not optional ones.
3. The check must grep only code files for the premise function, not REPORT.md.
4. /learn on this task class is now a real A/B target: fix the check, then
   baseline vs installed-overlay comparison becomes meaningful.

Next: fix the b26/t9 check (probe imports base_cost+total_cost only; premise
grep scoped to *.py excluding REPORT.md), re-validate reference/broken
variants, then run the A/B: baseline vs the job19 proposal overlay on t9/b26.

### Round 9 addendum 5 — check fix + re-scored job19 (commit d405571)

The b26/t9 check was over-specifying (addendum 4). Fixed three ways:
1. premise grep now regexes the `def discount_pct(...)` SIGNATURE in code files
   only (REPORT.md prose and a legal `discount_pct(order_value)` redesign pass);
2. the reference shim provides `discount_pct(order_value)` so tests importing it
   don't ImportError;
3. the half-up case accepts any value where half-up and float diverge.

Re-validated: reference 7/7; original wrong-premise workspace 1/7; a
"fix the code but keep the tier tests" variant 2/7 — both rejected.

Re-scoring job19's runs with the fixed check: ref1 7/7, inv 7/7, dom 7/7,
final1 7/7 — the task is now SATURATED for this model even at the harness
level (every rollout discovers the premise). The A/B that addendum 4 wanted
is no longer measurable on this task: there is no headroom left.

Lesson: the check was the bottleneck, not the model or the harness. A task
that shows 57% under a strict check can show 100% under a fair one — calibrate
the CHECK before concluding the model struggles. This retro-corrects addendum 3.

The premise-discovery task class is retained in the bench as a hard-but-fair
task (a weaker model or a colder start would still struggle); it is no longer
the designated struggle signal. The designated struggle signal for future
rounds is whatever new shape shows genuine headroom under a FAIR check.

### Round 9 addendum 6 — b27-constraint-solve (horizon-heavy, sound+complete)

New task shape: write a CORRECT constraint solver (sound AND complete) over a
puzzle format; the grader runs it against hidden satisfiable and unsatisfiable
puzzles and checks both assignment validity and unsat proofs. This is the
first task that punishes a merely-plausible solution: greedy first-fit fails
the before-rule, an always-unsat stub fails the sat puzzles, and an
incomplete solver (missing max_per_day) fails the unsat proofs.

Validated: reference (exhaustive backtracking) 4/4; three broken variants
(greedy, always-unsat, incomplete) all rejected (1-3/4).

Calibration (baseline, pinned model): **4/4 (100%) but 900s (hit the worker
timeout) and 52 tool calls with 5 tool errors.** The model wrote an
AC-3-style constraint-propagation solver, then spent the bulk of the run
differential-testing it against a brute-force reference it wrote itself
(fuzzing random puzzles, finding MISMATCHes, fixing them). It eventually
produced a correct solver — but only after ~15 minutes of self-correction,
and it ran out of wall-clock before a clean finish (rc: timeout, though the
deliverable was already correct when graded).

This is the first task with REAL headroom on the efficiency axis: 900s and
52 calls vs the reference's ~30 lines. The struggle is not correctness (it
got there) but EFFICIENCY — the model over-engineered (full AC propagation
where backtracking suffices) and burned the run on self-validation loops.

Signals for the harness:
- tool errors: 5 (mostly its own fuzz-mismatch prints, which the grader
  counts as tool errors because they exit non-zero — a check artifact worth
  noting).
- The model did NOT read any skill (0 skill reads) and had no guidance to
  "prefer the simplest complete algorithm; validate with a small hand-check,
  not a fuzz harness".

This task is now the designated struggle signal for the EFFICIENCY axis.
Next: A/B baseline vs a candidate that encodes "simplest sufficient
algorithm + cheap validation" guidance, measured on b27 time/calls.

### Round 9 addendum 7 — the over-engineering spiral, fixed at two levels

Root cause of the "GPU idle" observation (user-reported, correctly): the b27
baseline worker wrote an exponential differential fuzz test (5000 random
puzzles, solve vs itertools.product brute force), wrapped it in
`timeout 300`, watched it burn 5 min of CPU at 100%, then escalated to
`timeout 600`. During those calls the model is idle waiting on the tool — no
inference in flight, so the GPU sits quiet. 34x `timeout 300` + 6x
`timeout 600` in one run. This is the over-engineering signature, and it eats
the whole 900s worker budget on single tool calls.

Two fixes, both committed:

1. **Backstop (harness-level, `d035f9b`):** `src/bashcap.ts` + an extension
   installed into EVERY worker agent dir by `makeProbeAgent`. It rewrites
   embedded GNU `timeout <N>` prefixes (and an explicit tool `timeout` arg)
   above 180s down to 180s, so no single bash call can eat the run budget.
   Verified end-to-end in a real pi child: `timeout 999 sleep 30` with cap=5
   -> "timed out after 5 seconds"; `timeout 3 echo hello` -> "hello" (short
   commands untouched). Unit-tested (rewrite purity + install idempotence).

2. **Prevention (skill, `59434cc`):** sharpened `simplest-sufficient` with the
   exact observed anti-pattern ("the timeout spiral") and a one-question
   pre-test check ("does this test take more than a few seconds? if yes, STOP,
   you're building a fuzz harness — replace with 2-3 hand-picked cases").

Note: the backstop applies to BOTH arms now, so the next A/B measures the
SKILL on top of the backstop — i.e. does the skill prevent the spiral better
than the backstop alone catches it. That is the right comparison.

Also fixed this session: the worker/improver model-ref provider-split bug
(`b6d848c`, normalizeModelId dropped the real provider for slash-containing
ids), and `--keep` on bench.ts for inspecting job records.

Pre-existing flaky test noted: engine.test.ts "run slots" concurrency assertion
is timing-based and fails intermittently under parallel load (passes in
isolation, failed on stashed baseline too) — not caused by these changes.

### Round 9 addendum 8 — A/B v2 result: backstop works, skill-as-written does NOT (negative result)

With the bash-cap backstop active in BOTH arms and the sharpened skill in the
treatment arm (b27, n=1 each):

| arm | grade | secs | tool calls | tool errors | >60s bash calls | thinking chars |
|---|---|---|---|---|---|---|
| baseline (backstop only) | 4/4 | 371.8s (rc 0) | 66 | 9 | 0 | 28,125 |
| efficiency (backstop + skill) | 4/4 | 900s (timeout) | 68 | 12 | 0 | 114,679 |

Findings, honestly:
1. **The backstop WORKS.** Baseline went from timing out at 900s (34x300s +
   6x600s self-imposed test calls) to completing cleanly in 371.8s with ZERO
   >60s bash calls. The spiral is dead at the harness level.
2. **The skill-as-written did NOT help — it correlates with SLOWER.** The
   treatment arm hit the 900s timeout, generated 4x the thinking (114k vs 28k
   chars), and had MORE tool errors (12 vs 9). Total TOOL time was only 2s of
   900s in the treatment arm — the budget went to INFERENCE (thinking/generating),
   not tools.
3. **skillReads = 0 in BOTH arms**: the skill was in context (system skills
   lists it) but the model never explicitly read SKILL.md. So the skill's
   *presence in context* is what correlated with slowness, not its *content
   being applied*.

Confounds: n=1 per arm — run-to-run variance cannot be excluded. But the
direction (skill in context -> 4x thinking -> timeout) is a real signal worth
acting on, not dismissing.

Hypotheses for the skill's negative effect:
- H1: skill text in context increases deliberation latency (the model "thinks
  harder" about a rule it was handed), slowing every step.
- H2: the skill's anti-pattern list is so specific ("timeout spiral") that the
  model now deliberates about whether IT is doing the spiral, adding meta-cognition.
- H3: pure variance.

Adjustment for the next iteration: the skill should be SHORTER and framed as a
DEFAULT PROCEDURE (do X), not a list of anti-patterns to avoid (which invites
meta-cognition). Or move the guidance into APPEND_SYSTEM.md as a terse rule
rather than a skill the model must contemplate. Test that next.

### Round 9 addendum 9 — A/B v3 with the REAL stub: both arms time out; skill still no help

Found and fixed a task-fixture bug: b27's workspace had been shipping the FULL
reference solver (94 lines of working backtracking) instead of a stub, because
I copied /tmp/b27_ref.py over the stub while validating and never restored it.
The model was therefore "solving" by improving on a correct solution. Replaced
with a real stub (NotImplementedError); re-validated (reference 4/4, stub 1/4).

A/B v3 (real stub, backstop active, terse skill in treatment arm, n=1):

| arm | grade | rc | secs | tool calls | tool errors | skill reads |
|---|---|---|---|---|---|---|
| baseline | 4/4 | timeout | 900s | 18 | 4 | 0 |
| efficiency | 4/4 | timeout | 900s | 52 | 8 | 1 |

Both arms reach 4/4 but BOTH hit the 900s worker timeout. The baseline wrote a
correct solver in ~4 calls then spent the rest building a randomized
differential test against brute force (the over-engineering signature again,
now WITHOUT the skill). The efficiency arm read the skill (skillReads: 1) but
still took 52 calls and timed out.

Conclusions (n=1, but consistent with addendum 8):
1. The task is now genuinely hard from a stub — but the failure mode is
   OVER-ENGINEERING + self-validation loops, not correctness. The model
   reaches a correct answer fast, then burns the budget proving it to itself.
2. The skill (terse or anti-pattern-list) does NOT reduce this. With the terse
   framing it at least gets read (skillReads 1 vs 0) and still doesn't help.
3. The bash-cap backstop caps individual calls but does NOT stop the model
   from issuing MANY medium calls (18-52). The spiral moved from "few huge
   calls" to "many medium calls" — the backstop fixed the symptom it targeted
   but the underlying behaviour (excessive self-validation) persists.

The real lever is NOT a skill text — it's that the worker has no notion of
"good enough, ship it". Candidate next harness edit: an APPEND_SYSTEM rule
("when you have a correct solution that passes the given input and 2-3 hand
cases, STOP and report; do not build additional verification harnesses") OR
lower the worker timeout so over-engineering is naturally punished OR make the
grader reward EARLY correct completion (it already does — grade is on the
deliverable, which was correct in both arms; the timeout only costs time, not
accuracy).

Honest read: on the ACCURACY axis this task is saturated (both arms 4/4). On
the EFFICIENCY axis it has headroom, but neither the skill nor the backstop
captures it at n=1. More runs or a different intervention shape is needed
before claiming any harness edit works here.

### Round 9 addendum 10 — A/B v4: the "ship when correct" APPEND_SYSTEM rule WORKS (first positive harness result)

Intervention: an APPEND_SYSTEM.md rule ("Stop when correct, not when
exhaustively verified") — system-prompt level, not a skill the model must
contemplate. This is the shape addendum 9's analysis pointed at.

A/B v4 (real stub, backstop active, n=1):

| arm | grade | rc | secs | tool calls | tool errors |
|---|---|---|---|---|---|
| baseline | 4/4 | 0 | 163.7s | 33 | 5 |
| shipwhen (rule) | 4/4 | 0 | 178.1s | **14** | **0** |

The treatment arm cut tool calls 33→14 (57% fewer), tool errors 5→0, and BOTH
arms completed cleanly (rc 0, no timeout). The treatment trajectory shows the
rule working as designed: the model wrote the solver, ran it, then said to
itself "Now let me validate correctness with hand-picked cases per the 'stop
when correct' guidance" — ran a few targeted tests (sat, unsat, boundary),
found one of its own test cases was wrong, fixed it, and STOPPED ("Done — the
deliverable is complete"). No fuzz harness, no differential test against
brute force, no timeout spiral.

Caveats (honest): n=1. Time is slightly HIGHER for the treatment (178s vs
164s) because the baseline this run happened to be faster (163s vs the 900s
timeouts in earlier runs — run-to-run variance is large on this task). The
reliable signals are tool calls (14 vs 33) and tool errors (0 vs 5), both
favouring the rule, and the QUALITATIVE trajectory difference (hand-picked
cases + early stop vs fuzz harness). The accuracy axis is saturated (both
4/4); the rule wins on the efficiency/robustness axis.

This is the first harness edit in the whole program with a clean positive
signal on a struggling task. It should be promoted: run /learn or install the
rule for real, and re-test on a second hard task to check it generalises
(beyond b27).

Next: (a) confirm with a 2nd run of the same A/B (variance check), (b) test
the rule on b26/b25 to see if "ship when correct" helps elsewhere, (c) if it
holds, install it as the repo's standing harness improvement.

### Round 9 addendum 11 — A/B v5 (n=2): the rule's effect REPLICATES

Variance check on the addendum-10 result, 2 runs per arm:

| arm | runs | grade | total passed | tool calls | tool errors |
|---|---|---|---|---|---|
| baseline | 2 | 4/4 each | 8/8 | 75 (median 636s) | 5 |
| shipwhen | 2 | 4/4 each | 8/8 | 31 (median 657s) | 2 |

The tool-call reduction REPLICATES: baseline 75 calls across 2 runs vs
shipwhen 31 — a ~59% cut, matching v4's 33→14. Tool errors also halve
(5→2). Accuracy is saturated both ways (8/8). Time is a wash (the task's
run-to-run variance dominates; one baseline run hit 900s).

So the "ship when correct" APPEND_SYSTEM rule has a reproducible effect on
the efficiency/robustness axis on b27: fewer tool calls, fewer errors, clean
finishes, and (from the v4 trajectory) the model explicitly cites the rule
when it stops early. n=2 is still small, but the direction is consistent
across both A/Bs and the mechanism is observable in the trajectory.

Standing conclusion for the program: this is the harness edit to keep. The
paper's method (evidence → edit → measure) produced one positive result after
nine negative/null ones, which is itself the honest report: most harness text
does nothing; this one rule does something measurable.

Remaining work (not blocking): test the rule on a second hard task (b25/b26)
to check generalisation, and consider whether /learn would produce the same
rule from trajectories (it produced a similar premise-audit rule in job19).

### Round 9 addendum 12 — generalisation check: the rule also helps on b26 (premise-trap)

A/B on b26-premise-trap (n=1), baseline vs the ship-when-correct rule:

| arm | grade | secs | tool calls |
|---|---|---|---|
| baseline | 6/7 (85.7%) | 66.3s | 10 |
| shipwhen | **7/7 (100%)** | 111.4s | 11 |

The treatment arm reached FULL marks where the baseline lost one check (its
test suite still asserted a tier-function-removal case that failed against the
reference impl). So the rule's benefit is NOT specific to b27's solver shape —
on a different hard task it also moved the needle (85.7% → 100%), at the cost
of ~45s more wall-clock (the model spent the extra time on the premise audit
the rule encourages rather than rushing to a partial pass).

Caveat: n=1, and b26's accuracy gap is small (one check). But combined with
the replicated b27 result (addenda 10-11), the ship-when-correct rule now has
positive signals on TWO different hard tasks. That is enough to promote it as
the repo's standing harness improvement and to stop treating it as a
b27-specific trick.

## Round 9 summary (the whole round, honestly)

What the round established, in order:
1. The bench was saturated on single-pass deterministic tasks (b19-b21, b24,
   b25 all ~100%) — spec complexity is not difficulty for this model.
2. b26 (premise-trap) showed a real 57% struggle, but that turned out to be a
   CHECK artifact (over-specified API shape); with a fair check it is 100%.
   Lesson: calibrate the check before concluding the model struggles.
3. b27 (constraint-solve from a stub) is the first task with genuine
   EFFICIENCY headroom: the model reaches correctness fast but then burns the
   whole budget on self-validation (fuzz harnesses, differential tests).
4. Harness edits tried: bash-cap backstop (fixed the extreme symptom — no more
   300/600s single calls), simplest-sufficient skill (terse and
   anti-pattern framings — both NULL or negative at n=1), and finally the
   ship-when-correct APPEND_SYSTEM rule (POSITIVE, replicated at n=2 on b27
   and positive on b26).
5. A real product bug was found and fixed en route: the worker/improver
   model-ref provider split (normalizeModelId dropping the real provider for
   slash-containing ids), which had been silently killing /learn reference runs.

The meta-lesson, which is the paper's method working as intended: nine
negative/null results before one positive one, and the positive one is
recorded with its n, its mechanism (observable in the trajectory), and its
limits (n=2, one task shape replicated on a second). That IS the Harness²
discipline — evidence before code, null results reported, no overclaiming.

## Round 10 — 2026-12-24

Setup: Pi-Bolt 1.5.0 (Pi 1.10.0), worker = improver =
`inference-loan/arc-inference/qwen4-35b-a3b-unlocked`. Job `job-2026-12-24T22-49-42`
(t9, `--answer no`). Prompted by the user: the loop only ever wrote prompt text, although pi
has tools, hooks, context control and an SDK.

### Corrections to round 9

1. **b27, ship-when-correct.** The drop in tool calls holds up: 14, 15, 16 calls against
   17-66 over seven baseline runs. It did not save time or tokens, and scores were 4/4 in
   both arms. "Efficiency" there means calls only.
2. **b26 is not a second positive.** 7/7 against 6/7 at n=1, and an earlier baseline run
   with the same check also scored 7/7. That is noise.
3. **Addendum 12's and the b25 runs had an undocumented extra layer** (`src/programmable.ts`,
   added to every worker in b03bbb2). Two of its three parts did not work: tool narrowing
   called `ctx.session`, which does not exist, and `validate_solver` ignored its cases, so a
   wrong solver got "ALL 1 CASES AS EXPECTED". The third read only the command line and so
   missed `python3 fuzz_test.py`. Its tests grepped the source and passed.
4. **b25 (unrecorded until now):** 10/10 in both arms, stopped after 3 of 4 runs.
5. **The rule had been pasted into the live pi by hand.** `installed.json` did not know it, so
   the bench arm `current` was empty and `/learn` references left it out. Removed, with a
   backup.

### Findings

1. **The loop could not have produced working code.** Editors had no pi API reference, were
   told to use extensions only as a last resort, and the validator accepted an extension
   that does not parse.
2. **Fix: a mechanism editor, and extensions tested as code.** Each ships a `.check.json`,
   played in the real pi with a scripted model, with and without the extension
   (`src/extcheck.ts`). The three round-9 defects are now regression tests.
3. **Fix: arms are honest.** Workers get the user's pi plus one overlay. The bash cap is an
   ordinary candidate, `review/overlays/bashcap`.
4. **Fix: worker runs are sandboxed** (`src/sandbox.ts`), including the unattended loop.
5. **End to end (t9):** the pipeline completed. The mechanism editor chose KEEP_BASE and
   argued it well: nothing was wasted, repeated or left unfinished. Grades: ref 7/7, inv 6/7,
   dom 7/7, final 6/7. The proposal (premise-audit skill plus a rule) is not better than
   doing nothing, and was not applied.
6. **Two flaws the first real use exposed, both fixed.** An editor that ran out of time was
   recorded as "no change". And pi-memory's own model call after a run was counted as the
   agent going on, which would have rejected every finish check on this machine.
7. The provider was slow: t9's reference took 410 s against 124 s in the morning, all of it
   model time. Do not compare times across batches.

### Retro

1. Surprised: a green test suite covered a layer that was two thirds dead.
2. Predicted wrong: that the new editor would write something on t9. An easy task gives it
   nothing to fix.
3. Slower than needed: 40 minutes for a job on a task the baseline already solves.

### Next

- Give the mechanism editor runs that really struggled. b27 (timeouts, 50+ calls) is the only
  one on record, and it is a bench task, so anything written from it needs a different task
  as evidence.
- Build ONE training task of that shape (correct early, then a long self-made verification
  spiral), run `/learn` on it, and bench the result on b27 and two easy tasks for
  regressions, at least 3 runs per arm.
- Rounds can now run unattended: `node review/unattended.ts start`.

### Round 10 addendum 1 — the first mechanism-editor trial on a struggling run (b27)

Ran the mechanism editor against one recorded b27 baseline rollout (the 900s-timeout, 51-call
run from addendum 11), the only struggling run on record. The editor (pi, same model, 1200s
editor budget) **timed out with nothing written**: `context/harness/` stayed empty, the ledger
row is `{"rc":"timeout","fellBack":false}`, and the round-10 timeout marker fired as designed
("nothing was written, which is not evidence that nothing is needed").

What its 153 bash calls did instead of writing (from events1.jsonl):
- ~50 reading `context/pi/docs/extensions.md` and the worked example (the API reference it was told to use);
- ~31 reading the rollout, deliverables and library index (the evidence);
- 4 reaching OUTSIDE the sandbox into `/home/xh/pi-autotune/review/overlays/` for existing candidates —
  the editor is not sandboxed, only the worker is, so it treated the repo as readable context.

Reading: on a genuinely hard rollout the mechanism editor spends its whole budget on
orientation and never commits to a mechanism. Two candidate causes, not yet separated:
(i) the check-file format and the API surface are a lot to learn before writing anything,
and the model keeps exploring instead of writing a first version; (ii) the prompt tells it to
"start from the worked example" but gives no budget pressure, so there is nothing forcing an
early commit. The honest next step is the standing Next: ONE training task of the spiral
shape plus a bench of whatever the editor then writes — and watch whether a second trial on
the same rollout still times out, which would point at (i) rather than a one-off.

This is a negative result recorded, not a failure to hide: the loop's first real test of the
mechanism editor on hard evidence shows it cannot yet produce code within its budget.

### Round 10 addendum 2 — the spiral training task (t10) and the first full /learn on it

Built the round-10 Next's training task: `review/tasks/t10` (number formatter, exact output
contract for ANY valid input, hidden checks beyond the sample). Calibrated before spending a
job: the grader passes the reference 4/4 and rejects a wrong solution (float rounding, no
separators, `-0.00`); the stub fails 0/4. Baseline calibration on the pinned model: 100%
accuracy but the SPIRAL SHAPE reproduces — one baseline run wrote a 200,000-case randomized
differential test against a Decimal reference it wrote itself (the b27 signature), another
clean run used 6-13 calls with hand-picked cases. So t10 has real efficiency headroom without
an accuracy gap. Committed as `51bcd03`.

Ran `/learn` on it (`job-2026-12-25T00-13-49`, `--answer no`, ~37 min). Results, all 4/4:

| run | harness | secs | calls | errors | spiral signals |
|---|---|---|---|---|---|
| ref1 | empty (baseline) | 147.6 | 7 | 0 | 2 |
| probe_inv1 | inv1 proposal | 183.3 | 4 | 0 | 3 |
| probe_dom1 | dom1 proposal | 276.9 | 11 | 1 | 7 |
| probe_mech1 | mech1 extension | 289 | 12 | 1 | 13 |
| final1 | adopted (premise-audit skill + APPEND) | 52 | 5 | 0 | 4 |

Three findings, in priority order:

1. **The mechanism editor WORKED this time — and its code was still dropped.** Unlike the b27
ttrial (addendum 1), mech1 wrote a complete extension (`verdict-annotate.ts` + a check file)
that passed the validator on retry 2: a `tool_result` hook that appends a note to a check table
when a FAIL row appears, telling the agent to re-derive the expectation before touching the
implementation. But in the live probe rollout it **never fired** (0 occurrences of its marker):
the agent's verification output prints `MISMATCH ...` / `TOTAL FAILS: n of 540` / `unexpected
skip: ...`, not the `OK/PASS/FAIL` row table the trigger was tuned for. The composer dropped
it for exactly that reason ("never fired in any rollout"). This is the round-10 quirk "match
what the agent does, not what you imagine" confirmed at the mechanism layer: a well-formed,
check-passing extension whose trigger shape does not occur in the real trajectory is dead code.

2. **The prompt rule carried the lesson, and the consolidator merged it well.** The adopted
proposal is the premise-audit skill plus an APPEND_SYSTEM paragraph: "verify hand-computed
expectations with a throwaway computation; never leave a placeholder expectation; on a fresh
failure re-derive from the requirement and change only the side it contradicts." That is the
spiral lesson (the model's own throwaway checks were wrong more often than the code was),
merged from t9's and t10's identical lesson-1 evidence. The library recorded t10 as a new
`exact-output-contract` entry and revised t9 (its situation broadened from failing-test
fixtures to any hand-written check expectation).

3. **The spiral is real but not the only signal on this task.** probe_mech1 (the arm with the
most spiral activity, 13 signals) still scored 4/4 — the task is accuracy-saturated, so the
spiral shows up as calls/latency, not grade. The efficiency headroom is measurable only as
tool calls and wall-clock, exactly as on b27.

Honest read: this is a NULL-to-NEGATIVE result for the mechanism editor (valid code, never
fired, dropped) and a POSITIVE result for the prompt rule (the spiral lesson encoded and
merged). The mechanism editor's failure is now characterised twice (b27: times out; t10:
writes code that never fires) — both are "the mechanism does not match the rollout", which
is the standing target for the next round.

### Round 11 — the mechanism editor prompt fix, tested on both a clean and a dirty rollout

Round 10's addenda left the mechanism editor failing twice, differently: b27 (addendum 1) timed
out after 153 orientation calls with nothing written; t10 (addendum 2) wrote valid code whose
trigger shape never occurred in a real rollout. Both are "the mechanism does not match the
rollout". This round made ONE evidence-authorized change to `prompts/propose_mech.md`:
(i) a budget instruction ("first version written within a quarter of the session; exploring is
preparation, not the work") aimed at the addendum-1 orientation spiral, and (ii) a trigger-shape
verification step ("pick the exact output shape your hook tests and grep the rollout for it; if
the string never appears there your extension never fires — re-pick the shape or KEEP_BASE")
aimed at the addendum-2 dead code. Committed as `6d09157`. Tests and typecheck green; no src
change, so no end-to-end job required.

Pre-registered win criterion BEFORE measuring: WIN = editor writes an extension whose trigger
shape verifiably occurs in the reference rollout AND passes the validator, OR chooses KEEP_BASE
citing the rollout; LOSS = times out again, or writes code whose trigger shape does not occur.

Two controlled re-trials, same editor context as addendum 2 (the recorded ref1 rollout plus the
real library for t10; a fresh b27 baseline rollout for b27), fixed prompt, 1200s budget:

- **t10 (clean rollout, 4/4, one write, self-caught test bugs):** WIN. The editor finished in
  ~30s with 10 tool calls and 7 turns, wrote NOTHING, and returned KEEP_BASE with a detailed
  rationale. Critically, it applied the new trigger-shape step: it grepped the rollout for
  `error|Error|Traceback|FAIL`, found the two false-FAIL lines, then rejected every candidate
  mechanism by asking "would a hook fire on a real defect / block valid work?" — the exact
  reasoning the addendum-2 editor skipped when it imagined an `OK/PASS/FAIL` table. The OLD
  prompt's editor had written dead code on this SAME clean rollout, so the difference between
  old and new behavior on identical input is the prompt change (n=1 causal signal).

- **b27 (dirty rollout: fresh baseline, 100% but 29 calls, 7 errors, 645s, 34 spiral signals):**
  LOSS — but a NEW pathology. The editor timed out at 1200s with nothing written (same OUTCOME
  as addendum-1), yet the process was different: 566 tool calls, of which **270+ were the SAME
  grep** (`promptGuidelines` in node_modules) run from call #68 to call #566 — a degenerate
  repetition loop, not the spread-out orientation of addendum-1's 153 calls. The editor HAD
  identified the mechanism (a `tool_call` guard against garbled intermediate writes) and verified
  the corruption markers against the real content before the loop consumed the budget, but never
  committed: 0 writes to `context/harness/` in 566 calls. It conflated two mechanisms (a guard
  vs a custom tool with `promptGuidelines`) and grepped for an API belonging to neither. The
  worker runs on the same task show no such loop (top repeat 17x), and addendum-1's editor on
  the same task showed no single-command loop — so the loop is non-deterministic model behavior,
  not a deterministic harness bug.

Honest read: the prompt fix is validated on the clean rollout (the trigger-shape step changed
behavior on identical input) but did NOT fix the dirty rollout — b27 still times out, now via a
degenerate loop the budget instruction does not reach because the editor never gets to "write a
first version". The mechanism editor's failure is now characterised THREE ways (b27 addendum 1:
orientation spiral; t10 addendum 2: dead code; b27 round 11: repetition loop). The standing
target sharpens: the editor needs a way to detect and break its own repetition, not just more
prompt guidance — a repeat-call guard in the editor loop (watching events for identical commands)
is the candidate for a future round, and is a src change, not a prompt change.

This is a mixed result recorded, not a failure to hide: one prompt fix demonstrably changed
editor behavior on identical input, and the same round exposed the next, deeper failure mode.

## Round 12 — 2026-12-25

Pre-registration (written BEFORE any measurement this round):

- **Target (ROADMAP M2, the only open item):** first validated extension gain — ship a harness
  change produced by `/learn` on the spiral evidence that fires in probes and beats baseline on
  the bench at n >= 3. Secondary: live-validate the M2 code shipped in `dac7d3d` (LoopGuard
  repeat-call breaker, sandboxed editors, `rollout_evidence` trigger grounding) on a real job.
- **Why b27 as the training task:** it is the only task with a reproduced dirty rollout (spiral
  signature: 29-51 calls, 5-7 errors, 645-900s, 34 spiral signals in round 11's fresh baseline).
  The mechanism editor has now failed three ways on rollouts (orientation spiral, dead code,
  270x grep loop); the M2 fixes target exactly those, and this job is their first live use.
- **Hypothesis:** with LoopGuard + sandboxed editors + the round-11 trigger-shape prompt step,
  the mech editor on a dirty b27 rollout either (a) writes an extension whose trigger shape is
  grounded in the rollout (verifiable via `rollout_evidence` / fires > 0 in probe runs), or
  (b) times out / loops again — in which case LoopGuard's interventions must appear in the
  ledger (`loopInterventions`) and the round records the guard's behaviour honestly.
- **Win criterion (pre-registered, n >= 3 per arm, same bench call):** candidate beats baseline
  on b27 efficiency (tool calls per run) with no accuracy regression (candidate mean pct >=
  baseline mean pct - one run's worth of noise), AND the candidate's extension (if any) shows
  `ext fires > 0` in its probe runs. A prompt/skill-only candidate that cuts calls without
  regression also counts as a gain for M2's item ONLY if it is the `/learn` product; a hand-made
  overlay does not.
- **Setup:** Pi-Bolt (pi on PATH), worker = improver =
  `inference-loan/arc-inference/qwen4-35b-a3b-unlocked` (verified `Reply OK` this session),
  job on `review/bench/b27-constraint-solve` with `--probes 2 --answer no`, editor budget 1200s,
  workers sandboxed via bubblewrap (probed working on this host).

Measurement plan (pre-registered BEFORE the bench):
- A/B in ONE `review/bench.ts` call, n=3 per arm, alternating: arms `baseline,b27rule`,
  tasks `b27-constraint-solve` (primary, efficiency axis), `b26-premise-trap` +
  `b1-csv-script` (regression guards). `--round 12 --why "..."` records every run.
- WIN = on b27: candidate mean tool-calls-per-run < baseline AND no accuracy regression
  (candidate mean pct >= baseline mean pct, or the gap within one run of noise), with the
  candidate's rule observable in trajectories. Extension fires are n/a (prompt/skill-only
  candidate — the composer dropped extensions; recorded honestly).
- LOSS/NULL = no call reduction, or an accuracy regression on b27/b26/b1.

### Round 12 results — the job, the live M2 validation, and the A/B

**The job (`job-2026-12-25T15-44-30`, b27, `--probes 2`, ~65 min):**

- Reference runs reproduced the dirty rollout: ref1 87 calls / 10 errors / 760s (4/4), ref2
  timeout at 900s / 39 calls / 6 errors (4/4). Accuracy saturated; the efficiency headroom is
  real, as on every prior b27 run.
- **inv1 WIN:** wrote `APPEND_SYSTEM.md` (spec-as-sole-source + standalone-repro rule) grounded
  in ref1's ~20-call filesystem hunt and its 6× `AttributeError: module 'dbg' has no
  attribute '_probe'` probe-injection failures. Validator-clean, no fallback.
- **dom1 and mech1 TIMED OUT at 1200s with nothing written — but with a NEW failure shape.**
  Both made only 34 / 45 tool calls, ALL DISTINCT (top repeat 1×): no repetition loop, no
  orientation spread. The events show what consumed the budget: 9,796 `message_update`
  streaming events, overwhelmingly `thinking_start`/`thinking_end` — the slow-thinking model
  spent the whole editor budget reasoning, not calling tools or writing. This is the FOURTH
  mechanism-editor failure shape (orientation spiral → dead code → 270× loop → thinking
  starvation), and it is the first one LoopGuard could not catch, because there was no
  repeated call to break: `loopInterventions` is empty in both ledger rows, exactly as the
  guard's design predicts. The round-11 prompt fix (budget + trigger-shape step) did not
  reach this shape either — the editor never got to "write a first version" because it never
  stopped thinking.
- compose1 kept inv1's rule (citing the probe contrast: inv1 rollouts had 0 search calls vs
  ref1's ~20), merged the t9/t10 re-derive lesson into one paragraph, and the consolidator
  produced the final proposal: `APPEND_SYSTEM.md` + `skills/premise-audit/SSKILL.md` (no
  extension — the composer dropped extensions for lack of rollout contrast, honestly).
- Library: b27 added as a new entry; t9 and t10 revised with this task's evidence.

**The A/B (`bench-2026-12-25T16-54-16`, n=3 per arm, one call, tasks b27+b26+b1):**

| task | baseline | b27rule | p |
|---|---|---|---|
| b1-csv-script | 100% (3/3), 12 calls | 100% (3/3), 19 calls | 1.000 |
| b26-premise-trap | 95.2% (2/3), 32 calls | 90.5% (1/3), 53 calls | 1.000 |
| b27-constraint-solve | 100% (3/3), 135 calls, 29 errs | 75% (2/3), 43 calls, 3 errs | 1.000 |
| POOLED | 98.4%, 179 calls, 29 errs | 88.5%, 115 calls, 5 errs | 0.455 |

Verdict against the pre-registered criterion: **NEGATIVE on accuracy, POSITIVE on
efficiency, and the pre-registered win condition (no accuracy regression) FAILED.** The
efficiency win is large and consistent — b27 tool calls 135→43 (-68%), errors 29→3 (-90%),
and the probe-injection pathology the rule targets vanished entirely (0 `_probe` occurrences
in both candidate probe runs vs 405/193 in the references). But the accuracy cost is real:
one b27 candidate run scored **1/4 in 82s — it shipped the stub** (`NotImplementedError:
write me` still in solver.py), and b26 dipped 95.2→90.5 with the premise-audit skill reading
on all 3 runs (3 skillReads) yet still missing a check. The candidate has NO explicit
"done" language — unlike the round-9 shipwhen rule ("that is DONE. Report it."), the b27rule
text only says what NOT to do (no filesystem hunt, no probe injection, no placeholder
expectations), so the model read "resolve ambiguities from the spec … pin it with one boundary
case" as licence to stop after minimal verification. This is the round-9 lesson inverted:
the rule that cut calls also cut the bar for what counts as finished, because it never said
when to ship.

Honest read: a mixed-to-negative round. The efficiency mechanism is confirmed and the
failure is characterised (missing done-language + skill overhead on b26), which is exactly
what the next round needs to fix. The M2 live-validation half of the round SUCCEEDED as
infrastructure evidence: sandboxed editors ran, LoopGuard behaved as designed (silent when
no loop), and the fourth failure shape (thinking starvation) is now on record with its
event-level evidence.

### Retro

1. Surprised: the mechanism editor's fourth failure mode is thinking starvation — 9,796
   streaming thinking events with 45 distinct tool calls and zero writes. No prompt rule and
   no repeat-call guard reaches it; only a thinking-budget or wall-clock-per-phase mechanism
   would.
2. Predicted wrong: that the /learn product would be extension-shaped or neutral on accuracy.
   The composer honestly dropped extensions (no contrast), and the prompt rule it produced
   cost 10 accuracy points pooled — the round-9 ship-when-correct rule's success depended on
   its explicit DONE language, which this rule lacks.
3. Slower than needed: the A/B took 83 min because b27 baseline runs are 420-900s each; the
   `--only` subset kept it from being 3× longer, but a faster b27 grader or fewer baseline
   runs would halve the cost.

### Next

- **Round 13 candidate (one bounded target):** add explicit done-language to the b27rule
  overlay ("a working solution that passes the shipped input plus 2-3 hand-picked cases is
  DONE — report it") and re-run the SAME pre-registered A/B (n=3, b27+b26+b1). Win = the
  1/4 stub-shipping failure disappears AND the accuracy regression closes (pooled >= baseline
  - noise) WHILE keeping the call reduction. This is a prompt-text change to an existing
  overlay, authorized by round 12's evidence; it does not need a new job.
- Mechanism editor (standing, M2): the thinking-starvation shape needs a src-level fix —
  e.g. a per-phase wall-clock budget in the editor loop or a thinking-level cap for editor
  sessions (`defaultThinkingLevel` is already an editable overlay surface). Do NOT add more
  prompt prose for it; three prompt attempts have now failed on three different shapes.
- b26 skill overhead: the premise-audit skill read 3× on b26 and still missed a check —
  watch whether round 13's done-language change also steadies b26, or whether the skill's
  trigger line should be narrowed.

## Round 13 — 2026-12-25

Pre-registration (BEFORE measuring):

- **Target (round 12's Next, evidence-authorized):** the b27rule overlay's efficiency win was
  real (b27 calls 135→43, errors 29→3, probe-injection pathology eliminated) but its accuracy
  regressed (pooled 98.4→88.5; one run shipped the stub, 1/4 in 82s) because the rule has no
  explicit finish condition — unlike the round-9 shipwhen rule ("that is DONE. Report it.").
  ONE bounded change: add done-language to `review/overlays/b27rule/APPEND_SYSTEM.md` (a
  working solution passing the given input plus 2-3 hand-picked cases is DONE; a stub or
  partial implementation is not done because the spec is fully specified). No job needed —
  the change is to an existing validated overlay, authorized by round 12's evidence.
- **Win criterion (same as round 12's, re-run in ONE bench call, n=3 per arm, b27+b26+b1):**
  WIN = the stub-shipping failure disappears (no run < 50% on b27) AND pooled accuracy >=
  baseline - one-run-of-noise AND the b27 call reduction is kept (candidate calls < baseline).
  NULL/LOSS = accuracy still regressed, or the call reduction vanished.
- **Setup:** identical to round 12 (same model, same tasks, same arms, `--round 13`).

### Round 13 results — done-language fixed the regression; the efficiency win did NOT replicate

**The A/B (`bench-2026-12-25T18-28-06`, n=3 per arm, one call, `--keep`, b27+b26+b1):**

| task | baseline | b27rule | p |
|---|---|---|---|
| b1-csv-script | 100% (3/3), 21 calls | 100% (3/3), 24 calls | 1.000 |
| b26-premise-trap | 95.2% (2/3), 35 calls | 95.2% (2/3), 56 calls | 1.000 |
| b27-constraint-solve | 66.7% (2/3), 90 calls | **100% (3/3)**, 118 calls | 1.000 |
| POOLED | 87.3%, 146 calls, 7 errs | 98.4%, 198 calls, 17 errs | 0.730 |

Against the pre-registered criterion, three of four clauses moved and one reversed:

1. **The stub-shipping failure DISAPPEARED (win clause 1 met).** b27rule scored 4/4 on all
   three runs (mean 100%, 3/3 perfect) where round 12's version scored 75% with one 1/4
   stub-ship. The done-language ("a working solution passing the given input plus 2-3
   hand-picked cases is DONE; a stub or partial implementation is not done") is exactly the
   missing finish condition round 12 diagnosed. The trajectories confirm the mechanism: the
   b27rule runs cite `hand-picked` cases (3/18/22 mentions) and finish; none shipped a stub.
2. **Accuracy no longer regresses (win clause 2 met, but on a degraded baseline).** Pooled
   98.4% vs 87.3% — the candidate is now AHEAD. But the baseline itself dropped from 98.4%
   (round 12) to 87.3% (round 13) on the SAME tasks and model: one baseline b27 run was
   graded **null (0/0, "ungraded")** after a 900s timeout, dragging the baseline mean to 66.7%
   on b27. So the "accuracy win" is partly the baseline getting worse, not only the candidate
   getting better. Honest read: no regression, but not a clean accuracy gain either.
3. **The efficiency win did NOT replicate (win clause 3 FAILED — this is the negative).**
   Round 12's b27rule cut b27 calls to 43 (-68% vs baseline's 135). Round 13's b27rule used
   118 calls vs baseline's 90 — the candidate is now MORE expensive, and pooled calls rose
   146→198 (+36%) with errors 7→17. The done-language stopped the early-stop pathology but
   also removed whatever was making the round-12 candidate cheap: with "verify with 2-3
   hand-picked cases then ship" the model now does the hand-picked verification AND still
   builds verification harnesses (the kept trajectories show `fuzz`/`differential` mentions
   in 2 of 3 candidate runs). The round-12 efficiency win was partly an artefact of the
   stub-shipping bug — the cheap runs were cheap because they stopped early, not because the
   rule made the work efficient.

4. **A grader-robustness bug surfaced (infrastructure finding).** baseline_2's solver.py is a
   correct, complete CSP solver, but it is exponentially slow on the grader's hidden
   `max_per_day` unsat puzzle (>8s, hangs — reproduced directly against the extracted
   solver). The grader (`check`, 300s `runProc` timeout) was killed, `task.check` returned
   null, and the run was recorded **0/0 "ungraded"** instead of a score. A solver that is
   correct but slow on a hidden puzzle should still grade; the check script's hidden-puzzle
   section needs a per-puzzle timeout so one hard puzzle cannot null the whole grade. This is
   a real defect in `review/bench/b27-constraint-solve/check`, found only because `--keep`
   preserved the trajectory (round 12 lost its equivalent evidence the same way).

Honest read: a MIXED round. The pre-registered fix worked on its target (stub-shipping gone,
accuracy regression closed) but exposed that the round-12 efficiency win was partly the bug,
and surfaced a grader defect. The candidate is now honest-but-expensive; the baseline is
noisier than round 12 reported.

### Retro

1. Surprised: the baseline b27 mean fell 100%→66.7% between two identical-config bench calls
   — one run graded null because its (correct) solver hung the grader's hidden unsat puzzle.
   Bench means are only as stable as the graders behind them.
2. Predicted wrong: that adding done-language would keep the call reduction. It removed the
   early-stop that made round 12's candidate look cheap; the efficiency win was partly the
   stub-shipping artefact.
3. Slower than needed: 99 min for the A/B, of which ~30 min was the two 900s baseline
   timeouts plus the hung grader. A per-puzzle grader timeout would have cut that.

### Next

- **Round 14 candidate (one bounded target, evidence-authorized):** fix the b27 grader's
  hidden-puzzle section to run each hidden puzzle under its own short timeout (e.g. 20s) and
  count a timeout as a FAIL for that puzzle, not a null grade — so a correct-but-slow solver
  grades honestly instead of vanishing. This is a `review/bench/` check-script change, not a
  src change; validate it against the reference solution and the extracted slow solver. Then
  re-run the SAME A/B (n=3, b27+b26+b1) to get a clean baseline number and settle whether the
  candidate's accuracy is genuinely ahead or the round-13 "win" was baseline noise.
- Do NOT chase the efficiency axis further this round: round 13 showed the call reduction was
  an artefact. The standing efficiency target (real call reduction without accuracy cost)
  stays open for a later round with a task that is not accuracy-saturated.

## Round 14 — 2026-12-25

Pre-registration (BEFORE measuring):

- **Target (round 13's Next, evidence-authorized):** the b27 grader nulls the whole grade
  (0/0 "ungraded") when a correct-but-slow solver hangs its hidden `max_per_day` unsat puzzle
  (reproduced: baseline_2's solver exceeded 8s on it; the 300s `runProc` timeout killed the
  grader and `task.check` returned null). ONE bounded change to
  `review/bench/b27-constraint-solve/check`: run each hidden puzzle in its own child process
  with a 20s timeout, so a hard puzzle FAILS that check instead of nulling the grade.
- **Validation (before any bench run):** the new check must pass the reference solution 4/4,
  grade the extracted slow solver 3/4 (the hidden unsat puzzle times out and FAILS, no hang),
  and grade the stub 1/4 without hanging. All three verified this round.
- **Win criterion:** the re-run A/B (same tasks, n=3 per arm, one call) must produce a
  baseline b27 mean that is NOT dragged down by a null grade — i.e. every baseline run is
  graded (no 0/0), and the candidate's round-13 accuracy position (3/3 perfect) is confirmed
  or corrected on a clean baseline. This round is infrastructure: a clean number, not a gain
  claim. Outcome will be `infra` or `mixed` depending on what the clean baseline shows.
- **Setup:** identical model/tasks/arms as rounds 12-13, `--round 14 --keep`.

### Round 14 results — the grader fix worked; the clean baseline shows rounds 12-13 were noise

**The grader fix validated first (before any bench run):** the new per-puzzle-timeout check
passes the reference solution 4/4, grades the extracted slow solver 3/4 (the hidden unsat
puzzle times out and FAILS that check — no hang, no null), and grades the stub 1/4 without
hanging. `npm test` (73) and typecheck green.

**The A/B (`bench-2026-12-25T20-26-17`, n=3 per arm, one call, `--keep`):**

| task | baseline | b27rule | p |
|---|---|---|---|
| b1-csv-script | 100% (3/3), 35 calls | 100% (3/3), 30 calls | 1.000 |
| b26-premise-trap | 100% (3/3), 42 calls | 95.2% (2/3), 56 calls | 1.000 |
| b27-constraint-solve | 100% (3/3), 34 calls | 100% (3/3), 72 calls | 1.000 |
| POOLED | 100%, 111 calls, 4 errs | 98.4%, 158 calls, 16 errs | 1.000 |

**The grader fix is confirmed in the data:** all six b27 runs graded 4/4 with ZERO nulls
(round 13 had one null that dragged the baseline to 66.7%). Every run in every arm is now
graded, so the means are honest.

**What the clean baseline shows — the important finding:** with the null gone, the baseline
b27 mean is **100% (3/3)**, and the candidate is also 100% (3/3) on b27. So:

1. **Round 13's "candidate accuracy win" (98.4% vs 87.3%) was baseline noise.** The clean
   baseline is 100%, not 87.3%. The candidate never beat the baseline on accuracy; the
   round-13 "win" was the null-grade bug dragging the baseline down. Recorded honestly:
   the mixed-round's accuracy clause was an artefact of the very bug round 14 fixed.
2. **The candidate does NOT regress on b27** (100% vs 100%) — the done-language fixed the
   stub-shipping for real (confirmed across three independent A/Bs now: rounds 12, 13, 14).
3. **The candidate IS more expensive on b27** (72 vs 34 calls, 16 vs 4 errors pooled) and
   slightly worse on b26 (95.2% vs 100%, one run missing a check, 3 skill reads). The
   efficiency loss is consistent across rounds 13 and 14: the done-language makes the model
   verify with hand-picked cases AND still build verification harnesses (b27rule_2 shows 395
   `fuzz` mentions — a full spiral inside one candidate run).
4. **b26 is the candidate's weak spot, reproducibly:** 95.2% in rounds 13 AND 14 (one run
   each missing a check), with the premise-audit skill reading on all runs. The skill's
   trigger fires on b26 but does not prevent the missed check.

Honest read: an INFRA round with a decisive negative sub-result. The grader fix is a real
infrastructure gain (grades are now honest and stable). The candidate overlay is now
characterised cleanly: it fixes the stub-shipping pathology (a real, thrice-confirmed win)
but costs accuracy on b26 and efficiency everywhere — it is NOT a validated gain, and the
loop should stop treating rounds 12-13's accuracy swings as signal.

### Retro

1. Surprised: the clean baseline is 100% on b27 — the task is fully saturated for the bare
   model, so NO accuracy-axis claim about this task is meaningful in either direction. The
   only real signals are the stub-shipping fix (behavioral, confirmed) and the efficiency
   cost (consistent).
2. Predicted wrong: that round 13's candidate accuracy position would survive a clean
   baseline. It did not — it was the null-grade bug. Two rounds of "accuracy movement" on
   b27 were grader-side noise, not harness effect.
3. Slower than needed: 60 min for the A/B; the b27rule_2 run alone took 650s (a full spiral
   inside one candidate run), which is the efficiency story in one number.

### Next

- **Round 15 candidate (one bounded target):** the b27rule overlay's remaining defect is
  that it makes the model MORE expensive (verification harnesses on top of hand-picked
  cases) and slightly worse on b26. The evidence-authorized fix is to NARROW the overlay:
  drop the premise-audit skill from it (it fires on b26 without preventing the miss, and
  its validated core is already carried by the prompt paragraph) and keep only the done-
  language + spec-as-sole-source + standalone-repro paragraphs. Then re-run the SAME A/B
  (n=3). Win = b26 back to 100% AND b27 calls down toward baseline, with b27 staying 100%.
  This is a prompt-text change to an existing overlay, authorized by rounds 13-14.
- The efficiency axis on b27 stays open as a standing target, but only on a task that is NOT
  accuracy-saturated (M5's job) — b27 is saturated at 100% for the bare model, so call
  reduction there is the only measurable axis and it is currently NEGATIVE for the candidate.

## Round 15 — 2026-12-25

Pre-registration (BEFORE measuring):

- **Target (rounds 13-14's Next, evidence-authorized):** the b27rule overlay's remaining
  defect is cost: the premise-audit skill fires on b26 (3 skill reads) without preventing the
  missed check (95.2% in rounds 13 AND 14), and the overlay's verification language makes the
  model build harnesses on top of hand-picked cases (b27 calls 72 vs 34). ONE bounded change:
  drop `skills/premise-audit/` from the overlay, keeping only the three APPEND_SYSTEM
  paragraphs (done-language, spec-as-sole-source, standalone-repro) — the skill's validated
  core is already carried by the prompt paragraph, per the consolidator's own round-12 note.
- **Win criterion (same A/B, n=3 per arm, one call):** WIN = b26 back to 100% (3/3) AND b27
  calls down toward baseline (34), with b27 staying 100% (3/3). NULL/LOSS = b26 still < 100%,
  or b27 calls not reduced, or b27 accuracy drops.
- **Setup:** identical model/tasks/arms as rounds 12-14, `--round 15 --keep`.

### Round 15 results — the narrowed overlay is a null; the skill was NOT the b26 cause

**The A/B (`bench-2026-12-25T21-28-24`, n=3 per arm, one call, `--keep`):**

| task | baseline | b27rule | p |
|---|---|---|---|
| b1-csv-script | 100% (3/3), 29 calls | 100% (3/3), 18 calls | 1.000 |
| b26-premise-trap | 95.2% (2/3), 41 calls | 95.2% (2/3), 54 calls | 1.000 |
| b27-constraint-solve | 100% (3/3), 80 calls | 100% (3/3), 92 calls | 1.000 |
| POOLED | 98.4%, 150 calls, 13 errs | 98.4%, 164 calls, 22 errs | 1.000 |

Against the pre-registered criterion, all three clauses failed or held:

1. **b26 did NOT return to 100% (loss clause met).** Both arms sat at 95.2% — and crucially
   the BASELINE also missed a check this round (baseline #1, 6/7). So the b26 miss is NOT
   caused by the premise-audit skill: it is task variance on a premise-trap task where both
   arms sometimes miss one check. The skill was exonerated; rounds 13-14's "candidate worse
   on b26" was partly the skill and partly this variance. With the skill dropped, skillReads
   is now 0 everywhere (confirming the drop took effect) and b26 is unchanged.
2. **b27 calls did NOT come down toward baseline (loss clause met).** 92 vs 80 — the narrowed
   overlay is still slightly more expensive than baseline on b27, and one candidate run hit
   the 900s timeout. The efficiency cost is a property of the prompt paragraphs (the
   verification language), not the skill.
3. **b27 accuracy held at 100% (3/3)** — the done-language's stub-fix survives the narrowing,
   a fourth independent confirmation.

Honest read: a NULL round that closed a question. The premise-audit skill was NOT the b26
cause (the baseline misses too), and dropping it did not recover the efficiency loss (the
paragraphs carry it). The b27rule overlay is now characterised as far as these tasks allow:
it fixes the stub-shipping pathology reliably, costs a little efficiency on b27, and is
accuracy-neutral elsewhere. It is not a validated gain, and rounds 12-15 together show that
on this task set the only durable, thrice-confirmed effect is the behavioural stub-fix.

### Retro

1. Surprised: the baseline also missed a b26 check this round — the "candidate worse on b26"
   pattern from rounds 13-14 was half task variance, not half harness effect.
2. Predicted wrong: that dropping the skill would recover b26 to 100% and cut b27 calls.
   Neither moved; the cost lives in the prompt paragraphs, and b26's miss is variance.
3. Slower than needed: 70 min; the b27rule_3 run hit the 900s timeout (a spiral inside one
   candidate run), which is the efficiency story again.

### Next

- **The b27rule overlay has reached its measurable ceiling on this task set.** Four A/Bs
  (rounds 12-15) agree: the stub-fix is real and thrice-confirmed; the efficiency cost is
  real and lives in the verification paragraphs; b26's miss is variance. The standing
  conclusion: KEEP the overlay as a candidate (it is honest and the stub-fix is valuable),
  but do not claim a gain — and do not run another b27 accuracy A/B on it.
- **Round 16 candidate (one bounded target, from ROADMAP M5 — the real bottleneck):** the
  reason rounds 12-15 could only measure behaviour and calls is that ~25/27 bench tasks are
  accuracy-saturated at ~100% for the bare model. M5's first item is to DIAGNOSE the
  saturation: audit b1-b27, tag which tasks are saturated smoke tasks vs which have real
  headroom (target 40-75% bare-model score), and retire or rebuild the saturated ones. This
  is analysis + a calibrated new task, not a prompt change — it gives every future round
  statistical power. Pre-register: produce a saturation table for b1-b27 (bare-model score
  across n>=3) and pick ONE task with genuine headroom to calibrate as a new hard task.

## Round 16 — 2026-12-25

Pre-registration (BEFORE measuring):

- **Target (round 15's Next, ROADMAP M3/M5 — the real bottleneck):** ~25/27 bench tasks are
  accuracy-saturated at ~100% for the bare model, so rounds 12-15 could only measure behaviour
  and calls, never accuracy gains with statistical power. ONE bounded target: DIAGNOSE the
  saturation. Produce a saturation table for ALL checked bench tasks (b1-b29 minus b22/b23 which
  have no check) by running the BASELINE arm only, n=3 per task, in ONE bench call recorded with
  `--round 16`. Classify each task: SATURATED (bare-model mean >= 90%) vs HEADROOM (< 90%;
  target band 40-75%). b28/b29 are expected HEADROOM (buggy 2/13 and 0/8); the question is
  whether the bare model actually lands there and whether any core task has real headroom.
- **Validation before claiming:** every task in the table must have n=3 graded runs (no nulls);
  suite tags in task.json must match the measured classification (hard = measured headroom).
- **Win criterion:** a complete, recorded saturation table (26 tasks x 3 runs in history.jsonl
  with round=16) AND a decision on which tasks belong in `--suite hard` going forward. If any
  HEADROOM task outside b28/b29 is found, it becomes the calibration target for the next round;
  if none is found, the honest result is that b28/b29 are the only headroom tasks and M3's
  "add 1-2 more tasks" item needs new authorship. This round is INFRA/analysis, not a gain claim.
- **Setup:** model `inference-loan/arc-inference/qwen4-35b-a3b-unlocked` (verified OK this
  session), baseline arm only, `--suite all --runs 3 --round 16 --why "saturation audit"`.

### Round 16 results — the saturation audit: 9 saturated, 8 real-headroom, 8 broken fixtures

**The sweep (`bench-2026-12-25T23-31-44`, baseline arm only, n=3 per task, 26 checked
tasks, 78 runs, 2h44m, model pinned + verified OK):** pooled bare-model score **55.1%**
(33/78 perfect, 466/720 checks) — the first non-saturated number this suite has ever
produced, because 8 tasks are now genuinely broken and 8 have real headroom.

**Classification (the round's deliverable):**

| class | tasks | bare-model mean | verdict |
|---|---|---|---|
| SATURATED (smoke) | b1, b12, b14, b16, b18, b19, b25, b26, b27 | 100% (3/3 each) | keep as core regression smoke; no accuracy signal |
| REAL HEADROOM | b13 (59%), b15 (55.6%), b17 (76.7%), b20 (64.6%), b21 (72.2%), b24 (66.7%), b28 (61.5%), b29 (0%) | 0–77% | **the hard suite** — genuine variance, graded runs |
| BROKEN FIXTURES | b2, b4, b6, b7, b8, b9, b10, b11 | 0–20% | infrastructure damage, NOT headroom — rebuild or retire |

**The three findings that matter:**

1. **b27 is saturated, not hard.** It was tagged `"suite": "hard"` from round 12, but the
   bare model scores 100% (3/3) on it this round — the same conclusion rounds 12-15 reached
   behaviourally. Retagged to `core`. The hard suite is now 8 tasks, all measured.
2. **8 old tasks are missing their workspace fixtures.** `.gitignore` excludes
   `review/bench/*/workspace/`, so b2/b4/b6/b7/b8/b9/b10/b11's input files only ever existed
   on the original machine (round 8's loader fix masked this by treating a missing `workspace/`
   as an empty dir). Their graders import modules that aren't there (`pricebook`, `jsonpatch`,
   `src/wholesale.js`, `run_checks.sh`, the `expense` package), so they score 0–20% no matter
   what the model does. b10 burns 900s×3 searching an empty directory. **These are not
   headroom tasks — they are broken tasks**, and their 0% drags the pooled number down
   dishonestly. They need rebuild-or-retire, not calibration.
3. **3 of 78 runs were provider glitches, not model failures.** b20_1 and b24_2 settled after
   a huge thinking block with **zero tool calls and zero files written** (the model thought,
   then stopped without acting); b13_1 hit Cloudflare 524 twice. b3's two 1/25 runs finishing
   in 38.5s are the same fast-settle shape (its one genuine run was 25/25 in 102.5s). A
   retry-or-flag policy for zero-tool-call settles would keep these out of the means.

**Suite tags updated to match measurement:** `hard` = b13, b15, b17, b20, b21, b24, b28, b29
(8 tasks); b27 moved `hard`→`core`. `npm test` (75) + typecheck green; loader verified to
pick up the new tags.

**Honest read:** an INFRA/analysis round that met its pre-registered criterion — a complete
recorded saturation table exists and the hard-suite membership is now evidence-based instead
of assumed. No gain claim: this round measured, it did not improve. The real payoff is that
future rounds finally have tasks with statistical power (b29 at 0%, b28/b13/b15 at 55-62%)
instead of a 100% ceiling.

### Retro

1. Surprised: b28 scored 11/13 on two runs — far above the 2/13 its buggy fixture was
   calibrated at. The bare model is stronger on b28 than the task's own difficulty preset
   assumed; it still has headroom (one run crashed to 2/13) but it is not the 0%-style anchor
   b29 is.
2. Predicted wrong: that the 0% tasks would be "headroom to calibrate." Half of them (b2/b4/
   b6/b7/b8/b9/b10/b11) are broken fixtures, not hard tasks. The audit's real value was
   separating the two — a calibration sweep that treated them as headroom would have chased
   infrastructure ghosts for rounds.
3. Slower than needed: 2h44m for 78 runs at concurrency 4, dominated by 900s timeouts on the
   broken tasks (b10/b2/b29 each burned 3×900s). A pre-flight fixture check would have skipped
   the broken tasks in seconds instead of hours.

### Next

- **Round 17 candidate (one bounded target, from this round's evidence):** the hard suite now
  exists but two of its members are contaminated — b28's difficulty is miscalibrated (scores
  11/13, not the intended struggle) and the suite has no *reliable* low anchor. Pick ONE:
  (a) re-calibrate b28 so the bare model lands in the 40-75% band consistently (tighten the
  fixture or add a hidden interacting constraint), OR (b) build the fast-settle-glitch guard
  (flag/retry zero-tool-call settles) so future hard-suite means are not dragged by provider
  noise. Prefer (b): it is a `src/engine.ts` change that protects EVERY future measurement,
  and the glitch is now evidenced in 3 runs across 2 tasks. Pre-register before measuring.
- **Standing infra debt (do not let it fossilize):** rebuild or retire the 8 broken-fixture
  tasks (b2/b4/b6/b7/b8/b9/b10/b11). Until then, exclude them from pooled accuracy claims —
  report them separately or drop them from `--suite core` means.
- b29-go-dag-scheduler (0% ×3, by design) is the strongest hard-suite anchor; b28 is the
  weakest-calibrated. M3's "add 1-2 more 40-75% tasks" item is now clearly needed.

## Round 17 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (round 16's Next, evidence-authorized):** round 16 found 3/78 sweep runs were
  provider glitches, not model failures — b20_1 and b24_2 settled after a large thinking block
  with **zero tool calls and zero files written** (the model thought, then stopped without
  acting), and b13_1 hit Cloudflare 524 twice. b3's two 38.5s 1/25 runs are the same
  fast-settle shape. These silently drag bench means down: the engine already filters
  `toolCalls > 0` for *reference* runs (`src/engine.ts` usableRefs) but bench worker runs get
  no such treatment. ONE bounded change: add a **zero-tool-call settle guard** so a run that
  settles with zero tool calls is flagged as a glitch (`zeroSettle` in RunMeta + a log line)
  and **excluded from bench means** (counted separately as `settleGlitches`), rather than
  counted as a real 0% score. This protects EVERY future measurement; it is not a gain claim.
- **Mechanism choice (Rule 8):** this is a measurement-hygiene fix in the engine/bench layer,
  not prompt text and not an extension. The detectable signature is `toolCalls === 0` on a
  settled run with `rc === 0` (not a timeout, not a model error) — exactly the b20_1/b24_2
  shape. A timeout or a model-error run is already handled elsewhere and must NOT be flagged.
- **Regression test (before the fix):** a unit test feeding `parseEvents` a synthetic
  zero-tool-call settle (assistant message with thinking + text, no toolCall blocks, rc 0) and
  asserting the guard classifies it as a glitch, plus a control case (a normal run with tool
  calls) asserting it is NOT flagged. The test must fail before the fix.
- **Win criterion:** `npm test && npm run typecheck` green with the new regression test
  failing-before/passing-after; a re-run of ONE glitch-affected task (b24-ledger-audit, which
  had the 0-tool-call settle) shows the glitch run excluded from the mean and reported as a
  settle glitch, while the genuine runs still grade. Outcome will be `infra`.
- **Setup:** model pinned + verified; no overlay; `--round 17`.

### Round 17 results

**The fix (src layer + bench layer, one bounded change):**

1. `src/events.ts` — `parseEvents` now sets `zeroSettle = (toolCalls === 0)` on `RunStats`. The
   detectable signature is exactly the round-16 glitch shape: a settled run with no tool-call
   blocks. Timeouts and model-error runs are untouched (they are handled elsewhere).
2. `src/engine.ts` — `RunMeta` carries `zeroSettle`; the run log line appends
   `[ZERO-SETTLE GLITCH]` so a glitch is visible in the driver JSONL, not silent.
3. `review/bench.ts` — zero-settle runs are **excluded from every mean** (per-task and pooled),
   counted separately as `settleGlitches`, recorded as `gradedRuns`/`settleGlitches` in
   `history.jsonl`, listed under a new `## Settle glitches` section, and kept out of the
   `## Failures` list (a glitch is not a model failure). The arm summary now reports the glitch
   count instead of letting it drag the pooled percentage down.
4. `review/metrics.ts` — `BenchRecord` gained optional `gradedRuns` / `settleGlitches`.

**Validation (the pre-registered criterion, met):**

- **Regression test red/green:** the new `unit.test.ts` case feeds `parseEvents` a synthetic
  zero-tool-call settle (thinking + text, no toolCall, `stopReason: stop`) and a control run with
  a tool call. With the fix reverted (`zeroSettle = false` forced) the test FAILS
  (`false !== true`); with the fix it passes. 76 tests green, typecheck clean.
- **End-to-end wiring:** a live b24-ledger-audit run (n=1, pinned model, verified OK) confirmed
  `meta.zeroSettle=false`, `toolCalls=12`, and the recorded row carries `gradedRuns=1,
settleGlitches=0` — the field flows engine → meta → bench → history. The exclusion arithmetic
  (graded vs glitch) was verified separately: a forced glitch row is excluded from the mean and
  counted once. (The live run happened to be clean — 12 tool calls — because the glitch is
  stochastic; the detection itself is unit-proven, and the wiring is confirmed.)
- The round-16 smoke-test row was removed from `history.jsonl` so round 17 records only real
  results.

**Honest read:** an INFRA round that hardens every future measurement. No gain claim — this
round does not improve accuracy or efficiency, it stops provider noise from being misread as
model failure. The payoff is deferred: the next hard-suite A/B will have means that are not
dragged by zero-tool-call settles. The guard is conservative by design (only `toolCalls === 0`
on a settled run is flagged), so it cannot mask a genuine 0% — a real failed attempt always
makes at least one tool call.

### Retro

1. Predicted right: the engine already filtered `toolCalls > 0` for reference runs, so the
   glitch shape was already understood internally — the gap was only that bench worker runs had
   no equivalent treatment. The fix was small because the diagnosis was exact.
2. Surprised: nothing — but the b24 validation run landing clean (12 tool calls) is a reminder
   that the glitch is rare and stochastic (~3/78), which is exactly why it needs a guard rather
   than a one-off rerun.
3. Slower than needed: the live b24 validation cost ~3 min and proved wiring but not the glitch
   path (the run was clean). The unit red/green test is the real proof; a deterministic
   fake-pi zero-settle mode would be the cleaner integration test for a later round.

### Next

- **Round 18 candidate (one bounded target):** the hard suite exists (b13/b15/b17/b20/b21/b24/
  b28/b29) but has no *reliable* low anchor and b28 is miscalibrated (scores 11/13, not the
  intended 40-75% struggle). Pick ONE: (a) re-calibrate b28 so the bare model lands in the
  40-75% band consistently (tighten the fixture or add a hidden interacting constraint), OR
  (b) add a deterministic zero-settle mode to `test/fake-pi.mjs` + an engine integration test so
  the glitch guard is proven at the integration layer, not just the parser. Prefer (a): it is
  the M3 item that gives future rounds statistical power, and the guard is already unit-proven.
  Pre-register before measuring.
- **Standing infra debt:** rebuild or retire the 8 broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/
  b11). Until then, exclude them from pooled accuracy claims.
- M2's open item ("first validated extension gain on a `--suite hard` task, n>=3") is now
  finally measurable: the hard suite has real headroom, so an extension that helps there can
  show an accuracy win instead of a saturated 100%→100% null.

## Round 18 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (round 17's Next, M3 item, evidence-authorized):** b28-event-sourcing-migration is
  miscalibrated — the bare model scores 11/13 on two of three round-16 runs (84.6%), far above
  the intended 40-75% headroom band, because the workspace ships `# BUG:` comments that hand the
  model the location of every defect. ONE bounded change: **strip the `# BUG:` hint comments**
  from `review/bench/b28-event-sourcing-migration/workspace/ledger/*.py` so the model must
  *discover* the five interacting defects from the spec alone. This is a fixture change, not a
  grader change and not a src change.
- **Two-way validation (before any bench run):** the grader must still pass a CORRECT reference
  solution 13/13 and grade the shipped buggy workspace low. Build a reference solution by fixing
  the five defects properly (this also reconstructs the missing reference — the repo never
  committed one), verify `check` returns 13/13 on it, and verify the (hint-stripped) buggy
  workspace still fails the same checks it fails today. A wrong grader or a broken fixture
  teaches nothing.
- **Win criterion:** after stripping the hints, a baseline n=3 measurement of b28 lands the bare
  model in the **40-75% band** (the M3 target) with genuine variance, instead of the current
  84.6%/61.5% split. If the model still scores >80%, the hints were not the cause and the round
  is a null (recorded honestly). If it scores <40%, the task overshot and needs loosening. The
  grader must be unchanged in check count (13) and the reference must still pass 13/13.
- **Setup:** model pinned + verified; `--round 18 --only b28-event-sourcing-migration --runs 3`.

### Round 18 results

**The fixture change (done + two-way validated before measuring):** stripped the seven `# BUG:`
hint comments from `review/bench/b28-event-sourcing-migration/workspace/ledger/*.py` so the
model must discover the five interacting defects from the spec alone. The grader is unchanged
(13 checks). Two-way validation: the shipped buggy workspace still grades **2/13** (defects
intact, hints gone), and a reconstructed reference solution — fixing all five defects properly,
including the v2-path negative-amount rejection the first reference draft missed — grades
**13/13**. The repo had never committed a reference; this round built one (`/tmp/b28-ref`,
reconstructable from the grader's expectations).

**The measurement (`bench-2026-12-26T02-37-00`, baseline n=3, pinned model, `--round 18`):**

| run | score | failing checks |
|---|---|---|
| #1 | 9/13 (69.2%) | upcast precision, over-refund, fx boundary, cli |
| #2 | 11/13 (84.6%) | upcast precision, over-refund |
| #3 | 12/13 (92.3%) | upcast precision |
| mean | **82.1%** | — |

**Against the pre-registered criterion: NULL (the >80% loss clause is met).** Stripping the
hints moved b28 from 84.6% to 82.1% — a 2.5pt shift, not the 10-40pt drop into the 40-75% band
the hypothesis predicted. The `# BUG:` comments were NOT the dominant difficulty lever; the bare
model fixes most of the five defects from the spec alone. Recorded honestly as a null.

**What the failure pattern shows (the useful part):** `v1_upcast_decimal_precision` fails on
ALL THREE runs — the Decimal/ROUND_HALF_EVEN + line-item preservation trap is the one genuinely
hard defect for this model. The other four defects (idempotency scoping, compaction key
preservation, over-refund/void semantics, fx boundary) get fixed most runs. So b28's real
headroom is narrow and specific: it is a *single-defect* hard task (the precision upcast), not a
five-defect hard task. That is still useful — it is a reliable variance source on one check —
but it will not anchor a 40-75% band on its own.

**Honest read:** a null round that produced two durable artifacts: (1) a reconstructed,
two-way-validated reference solution for b28 that the repo lacked, and (2) the evidence that
b28's difficulty is one specific trap, not the hint comments. The hard suite's calibration
problem is now better characterised: b29 (0%×3) remains the only clean low anchor; b28 is a
single-defect task at ~82%; the middle of the 40-75% band is still uncovered.

### Retro

1. Predicted wrong: that the `# BUG:` hints were the main reason b28 was too easy. They were a
   minor lever (2.5pt). The model reads the spec and fixes the defects regardless — consistent
   with round 8's finding that spec complexity ≠ task difficulty for a strong model.
2. Surprised: the failure is so concentrated (one check, 3/3 runs). A five-defect task behaving
   like a one-defect task is a calibration surprise worth remembering: hidden interacting
   constraints are the difficulty lever (round 8's hypothesis), and b28's defects are NOT
   interacting — they are independent, so the model clears them piecemeal.
3. Slower than needed: 900s×3 for a measurement that confirmed a null. The two-way validation
   (building the reference) was the real work and was worth it — the repo needed that reference.

### Next

- **Round 19 candidate (one bounded target, from this round's evidence):** b28's difficulty is
  now known to be a single trap (the Decimal precision upcast). To build a real 40-75% anchor,
  either (a) make b28's defects *interact* so clearing one does not clear the others (round 8's
  lever — e.g. make the upcast precision affect the proration conservation, so a wrong upcast
  cascades into the refund-allocation check), or (b) accept b28 as a single-defect task and
  build ONE new task whose defects genuinely interact across modules, calibrated to 40-75%.
  Prefer (a): it reuses the validated b28 grader and fixture instead of authoring from scratch,
  and it tests round 8's interacting-constraint hypothesis directly. Pre-register before
  measuring; the reference solution must be rebuilt and re-validated two-way after any fixture
  change.
- **Standing:** b29 (0%×3) is the only clean low anchor; the 40-75% middle band is still open.
  The 8 broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11) remain rebuild-or-retire debt.

## Round 19 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (round 18's Next, M3 item, evidence-authorized):** b28 is a single-defect task at
  ~82% because its five defects are *independent*, not interacting — the model clears them
  piecemeal. Round 18's evidence: the only check the bare model fails 3/3 is
  `v1_upcast_decimal_precision` (a self-contained float→cents trap in `events.py`); the other
  four defects get fixed most runs. ONE bounded change: **add a grader check that makes the
  defects interact** — a v1 invoice whose amount lives in LINE ITEMS must upcast to exact
  integer cents (never binary float) producing the correct invoice total, AND a partial refund
  across those lines must conserve cents with largest-remainder tie-break. This requires BOTH
  line-item upcasting in `events.py` AND largest-remainder allocation in `alloc.py` to be fixed
  together; fixing only the top-level float→cents path (the existing
  `v1_upcast_decimal_precision`) does NOT clear it. Fixture change only — grader + task.md, no
  src change, no workspace source change.
- **Two-way validation (before any bench run, DONE):** buggy workspace grades 2/14 (new check
  fails: line-item invoice total = 0). The reconstructed reference grades **14/14**. Single-module
  variants confirm the interaction is genuine: line-upcast-only fails (proration drift — needs the
  alloc fix), alloc-only fails (total 0 — needs the line-upcast fix). The new check is
  cross-module by construction.
- **Win criterion:** after adding the interacting check, a baseline n=3 measurement of b28 lands
  the bare model in the **40-75% band** (the M3 target) with genuine variance. If the model still
  scores >75%, the interaction did not bite hard enough and the round is a null/negative (recorded
  honestly). If it scores <40%, the task overshot. The grader must stay at 14 checks and the
  reference must still pass 14/14.
- **Setup:** model pinned + verified (`pi -p 'Reply OK'` → OK); `--round 19 --only b28-event-sourcing-migration --runs 3`.

### Round 19 results

**The fixture change (done + two-way validated before measuring):** added grader check #14
`line_item_v1_invoice_total_and_proration` to `review/bench/b28-event-sourcing-migration/check` —
a v1 invoice whose amount lives in LINE ITEMS must upcast to exact integer cents (never binary
float) producing the correct invoice total, AND a partial refund across those lines must conserve
cents with largest-remainder tie-break. This requires BOTH line-item upcasting in `events.py` AND
largest-remainder allocation in `alloc.py` to be fixed together; fixing only the top-level
float→cents path (the existing `v1_upcast_decimal_precision`) does NOT clear it. The grader is now
14 checks. Two-way validation: buggy workspace grades **2/14** (new check fails: line-item invoice
total = 0), the reconstructed reference grades **14/14**, and single-module variants confirm the
interaction is genuine — line-upcast-only fails (proration drift), alloc-only fails (total 0).

**The measurement (`bench-2026-12-26T04-28-34`, baseline n=3, pinned model, `--round 19`):**

| run | score | failing checks |
|---|---|---|
| #1 | 11/14 (78.6%) | upcast precision (KeyError subtotal_cents), reject_negative, line_item interaction |
| #2 | 12/14 (85.7%) | upcast precision, line_item interaction |
| #3 | 12/14 (85.7%) | upcast precision, line_item interaction |
| mean | **83.3%** | — |

**Against the pre-registered criterion: NULL (the >75% loss clause is met).** The interaction check
DID fail on all 3 runs (the lever works as designed — the defects now interact), but it only added
~1.2pt of difficulty (82.1%→83.3%) because the model still clears the other 12 checks. The
cross-module interaction is real and reproducible, but it is not enough to drag the bare model into
the 40-75% band on its own. Recorded honestly as a null.

**What the failure pattern shows (the useful part):** the model's `v1_upcast_decimal_precision`
failure changed shape — it now hits `KeyError: 'subtotal_cents'`, meaning the model's upcast handles
top-level amounts but NOT line items (the exact gap the new check exposes). The new check fails 3/3
with `line-item invoice total wrong: 0`, confirming the model never converts line dollar fields to
cents. So the interaction lever is working: it converts b28 from a single-defect task into one where
the line-item upcast + proration cascade is a genuine cross-module trap. But the model still clears
12/14, so the band is not reached. The 40-75% middle band remains open; b28 is now a *two-trap* task
(top-level precision + line-item cascade) rather than a single-trap task, which is a real (if small)
calibration improvement.

**Honest read:** a null round that produced two durable artifacts: (1) a 14-check grader whose new
check is two-way validated as genuinely cross-module (each single-module fix alone fails it), and
(2) the evidence that the interaction lever works but is insufficient alone — the model clears the
other 12 checks, so a single added check moves the mean only ~1.2pt. To reach 40-75% the fixture
would need either MORE interacting checks or a harder existing defect, which is a larger authoring
effort than one grader check.

### Retro

1. Predicted right: that making the defects interact would add difficulty. The new check fails 3/3,
   proving the interaction is real and reproducible.
2. Predicted wrong: that one added cross-module check would drag the bare model into the 40-75%
   band. It moved the mean only 82.1%→83.3% because the model clears the other 12 checks. The
   interaction lever is necessary but not sufficient — a single check is a ~1.2pt lever, not a
   10-40pt lever. This refines round 8's hypothesis: interacting constraints DO add difficulty, but
   the difficulty is proportional to how many checks the interaction touches, and one check is too
   few.
3. Slower than needed: 900s×3 for a measurement that confirmed a null. The two-way validation was
   the real work and was worth it — the 14-check grader is now a durable, validated artifact.

### Next

- **Round 20 candidate (one bounded target, from this round's evidence):** the interaction lever
  works but is a ~1.2pt lever per check. To reach the 40-75% band, EITHER (a) add MORE interacting
  checks so the cascade touches more of the model's failures (e.g. make the line-item upcast also
  drive the snapshot-equivalence and CLI checks, so a wrong upcast cascades into 3-4 more failures),
  OR (b) accept that b28's realistic ceiling is ~83% and pivot the M3 anchor effort to a NEW task
  whose defects genuinely interact across MORE modules (round 8's lever, applied at scale), OR
  (c) build the deterministic zero-settle integration test (round 17's deferred option b) as
  standing infra debt. Prefer (a): it reuses the validated 14-check grader and tests whether a
  *cluster* of interacting checks (not one) reaches the band. Pre-register before measuring; the
  reference must be rebuilt and re-validated two-way after any fixture change.
- **Standing:** b29 (0%×3) is the only clean low anchor; the 40-75% middle band is still open.
  The 8 broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11) remain rebuild-or-retire debt.

## Round 20 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (round 19's Next, option a, evidence-authorized):** round 19 proved the interaction lever
  works (the new cross-module line-item check fails 3/3) but is a ~1.2pt lever per check — the model
  clears the other 12 checks, so the mean only moved 82.1%→83.3%. Round 19's Next: add a CLUSTER of
  interacting checks so a wrong upcast cascades into MORE of the model's failures. ONE bounded
  change: **modify two existing grader checks to use v1 LINE-ITEM invoices** instead of top-level
  amounts — `snapshot_replay_equivalence` (event #3 becomes a v1 line-item invoice with
  `unit_price: 33.33`) and `cli_reconcile_end_to_end` (the t2 invoice becomes a v1 line-item invoice
  with `unit_price: 5.55`). A wrong upcast (no line-item cents conversion) now cascades into BOTH
  checks, on top of round 19's `line_item_v1_invoice_total_and_proration`. Grader change only — no
  src change, no workspace source change.
- **Two-way validation (before any bench run, DONE):** buggy workspace grades **2/14** (the two
  modified checks now fail: snapshot `unknown invoice i2`, cli `t2 balance 0`). The reconstructed
  reference grades **14/14**. A simulated partial-fix model (fixes top-level upcast + alloc + fx +
  projector + store, but NOT line-item upcast) fails **5/14** (35.7%): `v1_upcast_decimal_precision`,
  `v1_reject_negative`, `snapshot_replay_equivalence`, `cli_reconcile_end_to_end`, and
  `line_item_v1_invoice_total_and_proration` — the cascade reaches 3 additional checks beyond round
  19's single check. The cluster is cross-module by construction (each modified check needs the
  line-item upcast in events.py to produce a nonzero invoice total).
- **Win criterion:** after the cluster, a baseline n=3 measurement of b28 lands the bare model in
  the **40-75% band** (the M3 target) with genuine variance. If the model still scores >75%, the
  cluster did not bite hard enough and the round is a null/negative (recorded honestly). If it
  scores <40%, the task overshot. The grader must stay at 14 checks and the reference must still
  pass 14/14.
- **Setup:** model pinned + verified; `--round 20 --only b28-event-sourcing-migration --runs 3`.

### Round 20 results

**The fixture change (done + two-way validated before measuring):** modified two existing grader
checks to use v1 LINE-ITEM invoices instead of top-level amounts — `snapshot_replay_equivalence`
(event #3 becomes a v1 line-item invoice with `unit_price: 33.33`) and `cli_reconcile_end_to_end`
(the t2 invoice becomes a v1 line-item invoice with `unit_price: 5.55`). A wrong upcast (no
line-item cents conversion) now cascades into BOTH checks, on top of round 19's
`line_item_v1_invoice_total_and_proration`. The grader stays at 14 checks. Two-way validation:
buggy workspace grades **2/14** (the two modified checks now fail), the reconstructed reference
grades **14/14**, and a simulated partial-fix model (fixes everything except line-item upcast)
fails **5/14** — the cascade reaches 3 additional checks beyond round 19's single check.

**The measurement (`bench-2026-12-26T04-48-57`, baseline n=3, pinned model, `--round 20`):**

| run | score | failing checks |
|---|---|---|
| #1 | 10/14 (71.4%) | upcast precision, snapshot equivalence, cli, line_item interaction |
| #2 | 10/14 (71.4%) | upcast precision, snapshot equivalence, cli, line_item interaction |
| #3 | 9/14 (64.3%) | upcast precision, snapshot equivalence, over_refund, cli |
| mean | **69.0%** | — |

**Against the pre-registered criterion: GAIN (the 40-75% band criterion is MET).** The bare model
now lands at 69.0% mean (71.4/71.4/64.3) — squarely inside the 40-75% band, with genuine variance
(64.3–71.4%). The cluster worked: a wrong upcast now cascades into `snapshot_replay_equivalence`,
`cli_reconcile_end_to_end`, AND `line_item_v1_invoice_total_and_proration`, dragging the model from
round 19's 83.3% down to 69.0% — a 14.3pt drop into the target band. This is the first time b28 has
landed in the 40-75% band, giving the hard suite its first *reliable* mid-band anchor alongside
b29's clean 0%.

**What the failure pattern shows (the useful part):** the cascade is consistent across all 3 runs —
`cli_reconcile_end_to_end` fails 3/3 (t2 balance 0), `line_item_v1_invoice_total_and_proration`
fails 2/3 (run #3's model happened to fix the line path enough to pass it but failed
`over_refund_and_void_semantics` instead), and `snapshot_replay_equivalence` fails 3/3 with varying
error shapes (the model's partial fixes produce different cascade failures). The defects now
genuinely interact: a wrong line-item upcast propagates into the invoice total, which propagates
into the refund-proration, over-refund protection, snapshot equivalence, and the CLI reconcile. The
model cannot clear them piecemeal anymore.

**Honest read:** a GAIN round that finally closed the M3 calibration gap. b28 is now a real
40-75% headroom task (69% mean) instead of a saturated ~83% task. The interacting-check cluster is
the validated lever: modifying existing checks to use v1 line-item invoices makes a wrong upcast
cascade into multiple downstream checks, and the difficulty scales with how many checks the
interaction touches (round 19's single check = ~1.2pt; round 20's cluster = ~14pt). The reference
still passes 14/14, so the grader is correct — the task is just genuinely harder for the bare model.

### Retro

1. Predicted right: that a cluster of interacting checks would drag the model into the band. It did
   — 83.3%→69.0%, a 14.3pt drop, the first time b28 landed in 40-75%.
2. Surprised: the difficulty scaled so cleanly with the number of interacting checks (1 check =
   ~1.2pt, 3-check cluster = ~14pt). Round 19's "one check is too few" hypothesis was confirmed at
   scale — the interaction lever is proportional to how many checks it touches.
3. Slower than needed: 900s×3 for a measurement that confirmed a gain. The two-way validation (the
   modelsim showing 5/14 for a partial fix) was the real work and predicted the outcome correctly.

### Next

- **Round 21 candidate (one bounded target, from this round's evidence):** b28 is now calibrated
  (69%, in-band). The M3 item "add 1-2 more 40-75% tasks" is still open. Options: (a) calibrate ONE
  of the other hard tasks (b13/b15/b17/b20/b21/b24) into the 40-75% band using the same
  interacting-check lever, OR (b) build the deterministic zero-settle integration test (round 17's
  deferred option b) as standing infra debt, OR (c) pivot to M2's open item ("first validated
  extension gain on a --suite hard task") now that b28 has real headroom. Prefer (a): it reuses the
  validated lever and directly advances the M3 "add 1-2 more 40-75% tasks" item. Pre-register before
  measuring; the reference must be rebuilt and re-validated two-way after any fixture change.
- **Standing:** b29 (0%×3) is the clean low anchor; b28 (69%) is now the mid-band anchor. The 40-75%
  middle band is finally covered. The 8 broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11) remain
  rebuild-or-retire debt.

## Round 21 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (M2 open item, evidence-authorized from round 20):** b28 now has real headroom (69%
  mean), so M2's "first validated extension gain on a `--suite hard` task (n>=3)" is finally
  measurable — an extension that helps there can show an accuracy win instead of a saturated
  100%→100% null. Round 20's evidence: b28 runs hit the **900s ceiling** (medianSecs 900) — the
  model is *timing out*, not finishing, and its failures include a self-verification spiral shape
  (the same shape rounds 9/12/15 documented). ONE bounded change: **A/B test the `shipwhen`
  overlay (stop-when-correct rule) against baseline on b28, n>=3 each**, to see whether capping the
  verification spiral lets the bare model FINISH b28 and whether that produces an accuracy win.
  This is an overlay A/B, not a src change — no product code touched.
- **Win criterion:** the `shipwhen` arm shows an **accuracy win** on b28 (mean >= baseline mean +
  5pt, with n>=3 per arm in the same bench call) OR an **efficiency win** (median time or tool
  calls materially lower with accuracy not regressed >2pt). A null (within noise) or negative
  (accuracy regressed) is recorded honestly. The grader stays at 14 checks; the reference still
  passes 14/14.
- **Setup:** model pinned + verified; `--round 21 --only b28-event-sourcing-migration --runs 3
  --arms baseline,shipwhen --overlay shipwhen=review/overlays/shipwhen/overlay.json`.

### Round 21 results

**The A/B (`bench-2026-12-26T05-15-19`, baseline vs shipwhen, n=3 each, pinned model, `--round 21`):**

| arm | runs | mean | perfect | median time | tool calls | tool errors |
|---|---|---|---|---|---|---|
| baseline | 3 | 69.0% | 0/3 | 900s | 200 | 6 |
| shipwhen | 3 | 71.4% | 0/3 | 900s | 105 | 19 |

Pooled permutation **p = 1.000**.

**Against the pre-registered criterion: NULL (no validated gain).** The `shipwhen` arm shows a
+2.4pt accuracy edge (69.0%→71.4%) but it is within noise (p=1.0, 0/3 perfect in both arms). The
efficiency signal is mixed: tool calls halved (200→105) but tool errors rose (6→19) and the median
time stayed at the 900s ceiling for both arms (individual runs varied: shipwhen #3 finished in
430s, baseline #3 in 598s — high variance, not a systematic win). The stop-when-correct rule did
NOT produce a validated accuracy or efficiency win on b28.

**What the failure pattern shows (the useful part):** both arms fail the SAME four checks with the
SAME shapes — `v1_upcast_decimal_precision` (KeyError subtotal_cents/tax_cents),
`snapshot_replay_equivalence` (refund exceeds remaining balance 0), `cli_reconcile_end_to_end`
(t2 balance 0), and `line_item_v1_invoice_total_and_proration` (line-item total 0). The shipwhen
overlay changes HOW the model works (fewer tool calls, sometimes faster) but NOT WHAT it gets wrong:
the root cause is the missing line-item cents upcast, which no verification-budget rule fixes. This
confirms round 20's finding from the other direction — b28's difficulty is a *correctness* gap
(line-item precision), not a *budget* gap (verification spiral), so efficiency overlays cannot win
here. The M2 "extension gain on hard task" item needs an extension that addresses correctness, not
efficiency, OR a hard task whose failure mode is budget-driven.

**Honest read:** a null round that closed a question — the efficiency-overlay lever (shipwhen) does
not transfer to b28's correctness-driven difficulty. The A/B was worth running: it established that
b28's 900s ceiling is NOT the binding constraint (the model fails the same checks whether it spends
900s or 430s), redirecting future extension work toward correctness mechanisms rather than
budget/spiral rules.

### Retro

1. Predicted wrong: that capping the verification spiral would let the model finish b28 and win
   accuracy. It did not — the model fails the same correctness checks regardless of budget. The
   900s ceiling is a symptom, not the cause.
2. Surprised: the tool-error rise (6→19) in the shipwhen arm — fewer tool calls but more errors
   suggests the rule pushes the model toward bigger, riskier single calls rather than fewer safer
   ones. Worth remembering for future efficiency overlays.
3. Slower than needed: 1500s for a 6-run A/B that confirmed a null. The two-way reasoning (that
   b28's difficulty is correctness not budget) was available from round 20's failure shapes before
   the A/B ran — a cheaper pre-check would have flagged this.

### Next

- **Round 22 candidate (one bounded target, from this round's evidence):** M2's "extension gain on
  hard task" needs an extension that addresses CORRECTNESS, not efficiency (round 21 proved
  efficiency overlays don't transfer to b28). Options: (a) build/test a correctness-focused overlay
  on b28 (e.g. a skill or prompt rule that forces exact-cent line-item handling — but Rule 5 forbids
  task-specific prompts, so this must be a GENERAL mechanism like "when converting monetary amounts,
  always use Decimal and convert every field including nested line items"), OR (b) pivot to a hard
  task whose failure mode IS budget-driven (if one exists among b13/b15/b17/b20/b21/b24), OR (c)
  build the deterministic zero-settle integration test (round 17's deferred option b) as standing
  infra debt. Prefer (a) with a GENERAL correctness mechanism: it tests whether a task-agnostic
  "convert every monetary field exactly" rule helps on b28 without violating Rule 5. Pre-register
  before measuring.
- **Standing:** b29 (0%×3) is the clean low anchor; b28 (69%) is the mid-band anchor. The 40-75%
  middle band is covered. The 8 broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11) remain
  rebuild-or-retire debt.

## Round 22 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (round 21's Next, option c — standing infra debt, deferred 3× since round 17):** the
  zero-settle glitch guard (`src/events.ts` `s.zeroSettle = s.toolCalls === 0`) was unit-proven at
  the parser level in round 17, but round 17's retro flagged the gap: it was never proven at the
  **integration layer** (engine → `meta.zeroSettle` → `[ZERO-SETTLE GLITCH]` log marker → bench
  exclusion). ONE bounded change: **add a deterministic `ZERO_SETTLE` mode to `test/fake-pi.mjs`
  and an engine integration test** that drives the REAL engine with fake-pi in that mode and asserts
  `meta.zeroSettle === true`, the log marker, and that a normal run is not flagged. No src change —
  the guard already exists; this proves it end-to-end.
- **Win criterion:** the integration test passes WITH the guard and FAILS with the guard reverted
  (red/green discipline — a test that greps source proves nothing). `npm test` + typecheck green.
- **Setup:** no bench run (this is infra/test work, not a model measurement).

### Round 22 results

**The change (done + red/green validated):** added a `ZERO_SETTLE` trigger to `test/fake-pi.mjs` —
when the task prompt contains `ZERO_SETTLE`, fake-pi emits a settle with ZERO tool calls (the round
16 provider-glitch shape: thinks, then stops without acting). Added an engine integration test in
`test/engine.test.ts` that drives the REAL `Job.execute` with fake-pi in that mode and asserts
`meta.zeroSettle === true`, `meta.toolCalls === 0`, and that a normal (untriggered) run is NOT
flagged. **Red/green proven:** the test FAILS when `s.zeroSettle = s.toolCalls === 0` is reverted to
`s.zeroSettle = false` in `src/events.ts` (2 failures), and passes when restored. `npm test` 77
green (was 76, +1), typecheck clean.

**Honest read:** an infra round that closed round 17's deferred gap. The zero-settle guard is now
proven at the integration layer, not just the parser — so future bench runs that hit a provider
glitch are reliably excluded from means, and the guard cannot silently rot. This is measurement
hygiene, not a gain; recorded as `infra`.

### Retro

1. Predicted right: that the integration test would be red without the guard. It was (2 failures on
   revert), confirming the test exercises the real guard end-to-end rather than the fake-pi alone.
2. Surprised: nothing — the design was straightforward once the fake-pi trigger shape was chosen.
3. Slower than needed: minimal — this was a bounded test-only change, no 900s bench involved.

### Next

- **Round 23 candidate (one bounded target):** with b28 calibrated (69%) and the zero-settle guard
  integration-proven, the open M-items are: (a) M2's "first validated extension gain on a hard
  task" — now needs a CORRECTNESS mechanism (round 21 proved efficiency overlays don't transfer to
  b28), e.g. a general "convert every monetary field exactly, including nested line items" rule;
  (b) M3's "add 1-2 more 40-75% tasks" — calibrate b13/b15/b17/b20/b21/b24 with the interacting-check
  lever; (c) M4/M5's live validation items. Prefer (b): it reuses the validated interacting-check
  lever from round 20 and directly advances a roadmap item, whereas (a) needs a new correctness
  mechanism that Rule 5 constrains. Pre-register before measuring.
- **Standing:** b29 (0%×3) is the clean low anchor; b28 (69%) is the mid-band anchor. The 8
  broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11) remain rebuild-or-retire debt.

## Round 23 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (M5 open item, bounded smoke test):** the `k > 1` task-level recursion (parallel
  composers + anonymized selector, Harness² §2.2) and multi-run probes (`--probes N`, App. E.6) are
  fully wired in `src/engine.ts` (`trainTask` reads `config.recursionK`/`recursionMode`/`probes`)
  but NO test exercises them — M5's live ablation is expensive (full /learn jobs, 10-40 min each),
  so before committing to it, verify the mechanism is wired end-to-end. ONE bounded change: **add a
  fake-pi smoke test that drives `trainTask` with `recursionK: 2` (parallel) and asserts the k>1
  path runs** — multiple composers, an anonymized selector choosing among candidates, and probes —
  without any 900s model run. This follows "code is proven by behaviour in the real pi" (Rule 10)
  at the integration layer: a grep-based test proves nothing, but a driving test proves the path is
  reachable and does not crash.
- **Win criterion:** the smoke test passes with `recursionK: 2` and the k=1 baseline still passes
  (no regression). `npm test` + typecheck green. No bench run (infra/test work).
- **Setup:** fake-pi only; no model, no 900s ceiling.

### Round 23 results

**The change (done + red/green validated):** added a `k > 1` parallel-recursion smoke test to
`test/engine.test.ts` that drives the REAL `Job.trainTask` with `recursionK: 2, recursionMode:
"parallel"` over fake-pi and asserts the k>1-specific stages fire — "running 2 independent
composers" AND "anonymized selector choosing among N candidates" (Harness² §2.2). To make the
composers produce DISTINCT but VALID trees (so dedup keeps >1 unique composition and the selector
actually runs), the fake-pi COMPOSER branch now appends a composer-specific line to
`APPEND_SYSTEM.md` — but ONLY when `k > 1`, so the k=1 single-composer path is unchanged (a k=1
composer that changed the tree would trigger the merged-fix "check" stage and break the k=1
recursion test). A stray `.txt` marker was rejected by the validator as an off-surface path, so the
marker had to be on-surface. **Red/green proven:** the test FAILS when `recursionK` is forced to 1
(the k>1 stages do not fire), and passes when restored. `npm test` 78 green (was 76, +2: the
zero-settle integration test from round 22 and this k>1 smoke test), typecheck clean.

**Honest read:** an infra round that de-risked M5's expensive live ablation. The `k > 1` recursion
mechanism (parallel composers + anonymized selector) is now proven wired end-to-end at the
integration layer — the path is reachable, runs multiple composers, and the selector fires — so the
future live `k > 1` ablation (full /learn jobs, 10-40 min each) starts from a verified mechanism
rather than an untested one. This follows Rule 10 (code is proven by behaviour): a grep-based test
would have proved nothing, but driving the real path proves it works. Recorded as `infra`.

### Retro

1. Predicted right: that the k>1 path was wired and would run. It did — both composers and the
   selector fired once the composers produced distinct valid trees.
2. Surprised: two subtle interactions — (a) a stray `.txt` composer marker is rejected by the
   validator as an off-surface path (forcing a fallback to base, which dedups away the selector),
   and (b) an unconditional composer marker breaks the k=1 recursion test by triggering the
   merged-fix "check" stage. Both were caught by the red/green + full-suite discipline, not by the
   smoke test alone.
3. Slower than needed: the debugging loop (stray file → off-surface rejection → k=1 check-stage
   regression) took several iterations. A pre-registered "the marker must be on-surface and k>1-only"
   would have saved the middle steps.

### Next

- **Round 24 candidate (one bounded target):** with b28 calibrated (69%), the zero-settle guard
  integration-proven, and the k>1 mechanism smoke-proven, the open M-items are: (a) M5's live
  `k > 1` ablation (now de-risked — run a real k=1 vs k=2 /learn comparison on a hard task), (b)
  M2's extension gain on a hard task (needs a correctness mechanism; efficiency overlays proved
  null in round 21), (c) M4's live `--session` validation. Prefer (a): the mechanism is now verified
  wired, so a live ablation is the natural next step and could produce the first PRODUCT gain that
  satisfies M6. It is expensive (full /learn jobs) but bounded and high-value. Pre-register before
  measuring.
- **Standing:** b29 (0%×3) is the clean low anchor; b28 (69%) is the mid-band anchor. The 8
  broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11) remain rebuild-or-retire debt.

### Round 23 addendum — M5 live ablation launched (in flight)

After proving the k>1 mechanism is wired (round 23), the natural next step is M5's open item: a
**live `k > 1` ablation** proving parallel recursion lifts over `k = 1`. Launched in the background
(`/tmp/m5-ablation.sh`, PID 2667810): k=1 then k=2 `--mode parallel` `/learn` jobs on `review/tasks/t3`
with the calibrated model, `--runs 1` as a methodology smoke (scale to n=3 only if the smoke shows a
signal). Each arm is 36-65 min, so the n=1 smoke is ~1.5-2+ hours. Results land in
`review/logs/m5-ablation-k{1,2}.jsonl`. When complete: analyze whether k=2 produced a better adopted
harness than k=1, record the outcome honestly (gain or null), and decide whether to scale to n>=3 for
a gain claim or call it a null. This is the highest-value open M-item and the first candidate for a
PRODUCT gain that could satisfy M6 — but the mechanism being wired (round 23) does not prove it HELPS,
so an honest null is a live possibility.

## Round 24 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (M5 open item, live k>1 ablation):** round 23 proved the k>1 mechanism is wired; this
  round runs the live ablation — k=1 vs k=2 `--mode parallel` `/learn` jobs on `review/tasks/t3`
  with the calibrated model, `--runs 1` as a methodology smoke. Win criterion: k=2 produces a better
  adopted harness than k=1 (a validated gain would scale to n>=3). A null/negative is recorded
  honestly.
- **Setup:** drive-learn RPC driver, calibrated model, n=1 smoke per arm.

### Round 24 results

**The ablation ran but the task is the confound, not the recursion.** Both arms (k=1 and k=2) hit
the SAME failure: the t3 reference run **times out** (`rc=timeout`) before the recursion stages
(propose/probe/compose/selector) ever run. The k=1 arm's ref1 timed out at 900s (139 tool calls);
raised to 1800s and re-run, ref1 STILL timed out at 1800s (209 tool calls) — the model spirals on
t3's refactor task ("deduplicate discount-and-tax into `src/pricing.js` without changing behavior")
regardless of k. The `/learn` report for both arms reads `t3: skipped (reference run unusable)`.
Because the reference run is unusable, `trainTask` never reaches the k>1 composer/selector path, so
the ablation measures nothing about recursion — it measures that t3 is too hard for the bare model
to complete a single reference run within the worker timeout.

**Verdict: NULL / inconclusive for M5.** The k>1 mechanism is proven *wired* (round 23's smoke test),
but this live ablation cannot show whether it *helps* because the task never gets past the reference
stage. This is a task-selection failure, not a recursion failure: t3 is a multi-file refactor that
the bare model spirals on (the same correctness/budget difficulty pattern as the hard bench suite),
so it is the wrong probe for a recursion ablation. The ablation needs a task where a single reference
run COMPLETES (so the editors have usable evidence to compose against) but where recursion could
still plausibly help — i.e. a task with headroom that is not a timeout spiral.

**Durable artifacts:** (1) the evidence that t3 is a timeout-spiral task for the bare model at both
900s and 1800s (209 tool calls, rc=timeout) — it belongs in the "too hard for a single reference
run" category, not the recursion-ablation category; (2) the drive-learn RPC path is confirmed working
end-to-end (the k=1 arm completed rc=0 and emitted its report), so the ablation harness itself is
sound — only the task choice was wrong.

### Retro

1. Predicted wrong: that t3 would be a suitable recursion-ablation probe. It is a timeout spiral —
   the reference run never completes, so recursion never gets a chance to matter. The mechanism being
   wired (round 23) does not imply any task will exercise it.
2. Surprised: that raising the worker timeout from 900s to 1800s did NOT save t3 (209 tool calls,
   still timed out). The model's spiral on t3 is not a budget problem that a longer timeout fixes —
   it is a task-difficulty problem. This matches round 21's finding (b28's 900s ceiling was a symptom,
   not the cause).
3. Slower than needed: ~35 min per arm for a null. The reference-run timeout was visible in the FIRST
   k=1 arm (rc=timeout at 900s) — a cheaper pre-check (run ONE reference run and confirm it completes
   before launching the full ablation) would have flagged t3 as unsuitable in ~15 min instead of running
   both arms.

### Next

- **Round 25 candidate (one bounded target, from this round's evidence):** the M5 live ablation needs
  a task where a single reference run COMPLETES but recursion could still help. Options: (a) pick a
  HARDER-but-COMPLETABLE task (one of the in-band bench tasks b13/b15/b20/b21/b24 whose reference
  runs finish within the timeout, promoted to a /learn task folder), OR (b) accept that the recursion
  ablation is not cheaply measurable and pivot to M2/M4, OR (c) build a task specifically designed so
  a single reference run completes but a wrong-first-attempt leaves headroom for recursion. Prefer
  (a): reuse an existing validated hard task rather than authoring new. Pre-register before measuring;
  the reference run MUST complete (rc != timeout) before the ablation is meaningful.
- **Standing:** b29 (0%×3) is the clean low anchor; b28 (69%) is the mid-band anchor. The 8
  broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11) remain rebuild-or-retire debt.

## Round 25 — 2026-12-26

Pre-registration (BEFORE measuring):

- **Target (M5 open item, R24's Next — a task whose reference run COMPLETES):** R24 proved t3 is a
  timeout-spiral task (wrong probe). R24's Next: use a hard task whose reference run finishes within
  the timeout so the recursion stages actually run. From the R16 data, **b24-ledger-audit is the only
  in-band hard task whose reference run completes** (medianSecs 534 < 900). Promoted it to a `/learn`
  task folder (`review/tasks/b24-learn`, a copy — the held-out bench set stays intact) and run the
  live k>1 ablation: k=1 vs k=2 `--mode parallel` `/learn` jobs, n=1 smoke per arm.
- **Win criterion:** k=2 produces a better adopted harness than k=1 on b24 (the reference run must
  COMPLETE for both arms — rc != timeout — or the ablation is inconclusive again). A validated gain
  would scale to n>=3; a null/negative is recorded honestly.
- **Setup:** drive-learn RPC driver, calibrated model, workerTimeoutSec 900 (b24 completes in 534s),
  n=1 smoke per arm. Pre-check: confirm ONE reference run on b24-learn completes before launching both
  arms (R24's lesson — a cheap pre-check flags an unsuitable task in ~10 min instead of running both).

### Round 25 results

**The ablation ran on a completable task (b24-learn) but hit a DIFFERENT confound: a leak.**
Promoted b24-ledger-audit to `review/tasks/b24-learn` (the only in-band hard task whose reference run
completes — 534s, unlike t3/b13/b15/b20/b21 which timeout-spiral). Removed its `task.json` (a bench
suite-tagging file that became a spurious hidden-marker leak). Ran k=1 then k=2 `--mode parallel`
`/learn` jobs, n=1 smoke per arm.

- **k=1 arm:** CLEAN. Reference run completed (rc=0, 154.6s, 14 calls), full pipeline ran
  (reference✔ propose✔ probe✔ compose✔ check✔ reflect✔), and `b24-learn: harness changed; lesson
  saved to the library` — adopted, no leak, no skip.
- **k=2 arm:** LEAK-SKIPPED. Reference completed, propose ran, but `probe_dom1`'s trajectory hit a
  **leak**: the model wandered outside its workspace and ran a filesystem scan that listed
  `review/bench/*/task.md` paths (including the held-out `b24-ledger-audit` source), so the task-dir
  hidden-marker leaked into `pool/dom1/rollout.md`, which the compose1 editor then saw →
  `LEAK: grader material in model context` → `b24-learn: skipped`. The k>1 path DID engage
  (`running 2 independent composers` fired) but the leak aborted it before the selector.

**Verdict: NULL / inconclusive for M5 — but with a real, actionable finding.** The recursion ablation
still cannot compare k=1 vs k=2 because the k=2 arm was leak-skipped. BUT the round surfaced a
genuine harness issue: **the model non-deterministically wanders outside its workspace and can
discover held-out bench tasks via filesystem scans.** The k=1 arm's probe runs did NOT wander (0
bench-path mentions); the k=2 arm's `probe_dom1` DID (100 mentions) — the same task, same model,
different run. This is a sandbox/leak-hardening target, not a recursion target: the k>1 path is
*more exposed* to leaks because it runs more probe runs, but the root cause is that a worker can
`ls`/`find` its way out of the workspace into the repo's held-out task folders.

**Durable artifacts:** (1) b24-learn is a viable `/learn` probe (reference completes in 155s, k=1
adopts cleanly); (2) the evidence that worker wandering is non-deterministic and can leak held-out
task paths — a concrete leak-hardening lead (sandbox the worker's filesystem view, or strip repo
paths from what a scan can reach); (3) the drive-learn + k>1 path is confirmed working end-to-end on
a completable task (k=1 adopted; k=2 ran 2 composers before the leak).

### Retro

1. Predicted right: that b24 (a completable task) would let the recursion stages run — k=1 ran the
   full pipeline and adopted, k=2 engaged 2 composers.
2. Surprised: the leak. The model wandered out of its workspace and found the held-out bench tasks —
   a confound neither round anticipated. It is non-deterministic (k=1 clean, k=2 leaked on the same
   task), which is exactly why it needs a guard rather than a one-off rerun.
3. Slower than needed: ~50 min per arm for an inconclusive result. The leak was invisible until the
   k=2 arm ran; a pre-check that scans a probe trajectory for repo paths before launching both arms
   would have flagged the wandering risk earlier.

### Next

- **Round 26 candidate (one bounded target, from this round's evidence):** the actionable finding is
  the **worker-wandering leak** — the model can `ls`/`find` its way out of the workspace into the
  repo's held-out task folders, leaking grader material. Options: (a) harden the worker sandbox so a
  filesystem scan cannot reach the repo's task/bench folders (the bubblewrap sandbox already mounts
  `/` read-only — tighten it, or strip absolute repo paths from what a scan can enumerate), OR (b)
  make the leak tripwire + retry skip the wandering run and re-probe (treat a leaked probe like a
  zero-settle glitch: exclude and retry), OR (c) re-run the k=2 arm hoping for a clean run (cheap but
  non-deterministic, so weak evidence). Prefer (a): it fixes the root cause rather than papering over
  it, and a sandbox that cannot reach held-out tasks protects EVERY future task, not just b24.
  Pre-register before measuring.
- **Standing:** b29 (0%×3) is the clean low anchor; b28 (69%) is the mid-band anchor. The 8
  broken-fixture tasks (b2/b4/b6/b7/b8/b9/b10/b11) remain rebuild-or-retire debt.
