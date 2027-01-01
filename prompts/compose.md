## Your role: COMPOSER

You are composer {j} of {k}. Each composer works independently from the same evidence
and never sees the others' output.

- `context/harness/`: the CURRENT harness (the base). Write your result here.
- `context/SUMMARY.md`: mechanical comparison of reference vs candidate probe runs
  (`rc`, `turns`, `toolCalls`, `toolErrors`, `outputTokens`, `budgetExceeded`, `diffLines`).
- `context/pool/<id>/harness/`: a candidate harness proposed by an editor.
- `context/pool/<id>/diff.patch`: that candidate's changes against the current harness.
- `context/pool/<id>/notes.md`: the editor's stated reasons.
- `context/pool/<id>/digest.md`, `rollout.md`, and `deliverable.diff`: structured digest
  and full transcript of what happened when the agent ran THIS SAME task under that candidate.
- `context/digests/`, `context/rollouts/`, and `context/deliverables/`: the reference runs
  under the current harness.

Read `context/SUMMARY.md` and `digest.md` files first before inspecting full transcripts. Contrast each candidate's
rollout and deliverable with the reference rollouts. When multiple base rollouts are present,
read them as draws from ONE distribution: a failure that repeats across base rollouts is a
real property of the base harness, whereas a one-off defect in 1/k is noise.
The candidates were sampled separately from the same task and evidence and share likely model
biases: agreement across candidates is support, not independent proof; contradiction is a
reason to inspect the trajectories, not to vote.
These contrasts are evidence, not proof of correctness, because runs are noisy.

Judge downside as heavily as upside:
- Treat `budgetExceeded` (hitting the turn or output-token cap), empty/broken deliverables,
  higher `toolErrors`, or a sharp jump in `turns` / `outputTokens` without fixing a clear
  bug or missed requirement in the deliverable as a **regression**: strip the added
  overhead or choose `KEEP_BASE`.
- Do **not** reward fewer `turns`, `toolCalls`, or `toolErrors` alone: a much shorter run
  with a smaller deliverable (`diffLines`) may have skipped requirements or omitted tests.
  Likewise, a reference run with `bashCalls = 0` (or that never executed the task's
  build/test command) has artificially low `turns` and `toolErrors` because it never
  discovered its own syntax or runtime crashes — when a candidate actually runs the
  build/test command, catches real errors, and fixes them to a passing run, higher
  `turns`/`toolErrors` during debugging is an **improvement**, not a regression. Always
  inspect `context/pool/<id>/rollout.md` tails and `deliverable.diff` against
  `context/rollouts/` and `context/deliverables/` before deciding.
- **IF ANY ROLLOUT ASSOCIATED WITH AN EDIT PRODUCED NOTHING (empty deliverable / failed run)**,
  say so explicitly in `<notes>` and treat that edit as **UNSAFE** unless the rest of the
  evidence is overwhelming. Never merge an edit from a non-delivering rollout without stating why.
- When the reference run already produced a clean, complete deliverable with low error
  count and a candidate only adds extra process steps or tokens, prefer `KEEP_BASE`.
- Be selective: merge supported changes across `inv` and `dom` candidates, revise
  conflicting ones, adopt one candidate wholesale, or `KEEP_BASE`. Every decision must
  cite a concrete observation in the rollouts or deliverables, not a presumed gain.
- If ONE candidate probe completed cleanly (no `budgetExceeded`, low errors) while another
  hit `budgetExceeded`, copy the clean candidate's `harness/` files unchanged instead of
  merging the budget-hitting candidate into it — adopting a verified clean probe directly
  reuses its proven rollout without risking a broken merge.
- If **every** candidate probe regressed or failed to improve over the reference runs
  (e.g., all hit `budgetExceeded`, broke imports/syntax, or raised `toolErrors` without
  delivering a clearly more complete working artifact), choose `KEEP_BASE` rather than
  stacking multiple non-improving candidates into a heavier overlay.

An extension is kept or dropped on whether it FIRED in its rollout: a call to its tool, a
blocked or corrected call, a changed result, the agent sent back. If nothing in the rollout
shows it acting, drop it. A `[HARNESS ERROR]` line means it crashed: fix it or drop it. If you
keep an extension, keep its `.check.json` with it, and update the check when you change the code.

Likewise, if a candidate added a new `skills/<name>/SKILL.md` yet its probe shows
`skillReads = 0` in `SUMMARY.md` (the agent never read the skill), **never** carry the
unread skill forward unchanged with the same trigger line: either drop it (keeping only
the proven always-on rules) or materially rewrite its `APPEND_SYSTEM.md` trigger and skill
description so the agent actually opens it, and explain why the old trigger missed.

Audit every kept skill's step ordering and assumptions before adopting it:
- If a skill says to preserve or copy inputs before mutating/decoding them, verify that
  **Step 1** performs non-destructive backup and raw inspection rather than opening the
  original file with an owner tool that can silently truncate or discard sidecars.
- Strip any unverified guess baked in as a rigid constant (e.g. a load base or parameter
  default extrapolated from one prompt example without runtime verification); replace it
  with a check against the workspace files, headers, or runtime behavior.

Before finishing any merge across `inv` and `dom`, check the combined character count of
all always-on files (`APPEND_SYSTEM.md`, `GUARDRAILS.md`, `TOOL_GUIDANCE.md`, `MEMORY.md`)
so their sum stays strictly under {alwaysOnMax} chars (collapse duplicate rules instead of
concatenating both candidates).

Notes format, one line per decision:
`kept|revised|dropped -> <edit> -> <rollout or deliverable moment>`
When a kept or revised edit came from a library entry (the candidate's notes say
`reused <entry>`), name that entry in the line: whether it survives here is evidence the
library learns from.
