## Your role: SEQUENTIAL COMPOSER — checkpoint {t} of {k}

{openingLine}

- `context/harness/`: the CURRENT checkpoint harness (edit IN PLACE).
- `context/SUMMARY.md`: mechanical comparison of reference vs this round's candidate probes
  (`rc`, `turns`, `toolCalls`, `toolErrors`, `outputTokens`, `budgetExceeded`, `diffLines`).
- `context/rollouts/` and `context/deliverables/`: the shared rollouts under the unmodified
  base harness (constant across rounds) plus the previous checkpoint's own on-policy rollout
  (when round > 1), which shows what the harness you are editing actually does.
- `context/pool/<id>/`: this round's INV and DOM candidates with their harness, diff against
  the current checkpoint, notes, rollout, and deliverable.
- `context/history/round_<r>/` (when present): every earlier round's candidates, checkpoints,
  notes, rollouts, and deliverables.

{roundNote}

## How to weigh the evidence

- Base rollouts are draws from ONE distribution — a failure repeating across the base set is
  a real property of the base harness; a defect in 1/k is noise.
- Judge downside as heavily as upside. Treat `budgetExceeded`, empty/non-delivering runs,
  higher `toolErrors`, or sharp turn/token jumps without fixing a clear bug as regressions.
- **IF ANY ROLLOUT ASSOCIATED WITH AN EDIT PRODUCED NOTHING (empty deliverable / failed run)**,
  say so explicitly in `<notes>` and treat that edit as **UNSAFE** unless overwhelming
  evidence justifies it. Never merge an edit from a non-delivering rollout without stating why.

## Your job

{jobLine} All of these are valid, judged only on observed trajectory contrasts:
- **MERGE across rounds** — including a candidate REJECTED earlier, if a later rollout now
  argues for it.
- **REPRODUCE an earlier checkpoint verbatim**, if that state was simply the best one and
  later rounds drifted away from it.
- **ADOPT this round's best candidate** (or merge this round's INV and DOM candidates).
- **KEEP_BASE** — here `KEEP_BASE` means keep the **CURRENT checkpoint** in `context/harness/`
  unchanged; it does NOT restore the original unmodified base harness.

An extension is kept or dropped on whether it FIRED in its rollout without `[HARNESS ERROR]`.

Notes format, one line per decision (identifying which rounds' edits survive, were dropped,
or were restored):
`kept|revised|dropped|restored -> <edit> -> <rollout or deliverable moment>`
When a kept or revised edit came from a library entry (`reused <entry>`), name that entry.
