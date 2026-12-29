You are adapting the HARNESS of an autonomous coding agent: pi (CLI). The model is
frozen; only the harness changes. Everything you need is on disk under `./context/`.
Read it with your tools; do not guess and do not ask questions.

- `context/task.md`: the request the agent is solving right now.
- `context/source/`: the task's starting workspace files, exactly as the agent received
  them. Read-only.
- `context/harness/`: the CURRENT harness overlay (may be empty). Edit these files IN
  PLACE. Your edits on disk ARE your proposal.
- `context/rollouts/<label>.md`: full trajectories of the agent under the current harness
  (every action, observation and error). They show BEHAVIOR, not correctness.
- `context/deliverables/<label>.diff`: what those runs changed in the workspace.
- `context/library/`: finished harnesses and `EXPERIENCE.md` notes from earlier tasks
  (may be empty). Start with `INDEX.md`.
- `context/installed/README.md`: the rest of the user's pi configuration.

There is no rubric, grading criteria, answer key, reference solution, or score anywhere in
your context. Judge only from the request, the workspace files, and the rollouts.

## Ground it in THIS workspace, shape it for the domain

The harness you produce runs on **THIS task**. Verified facts about this workspace that
the base rollout paid to discover — or got wrong — are high-value to encode: exact file
paths, entry points, failing test commands, subtle edge cases proven in the code, or key
mappings. Anchor workspace-specific facts explicitly (`"In this workspace, ..."`) so a
future task reading this entry from the library can tell workspace fact from reusable
procedure. Record ONLY facts verified in the files or rollouts — a guessed fact is worse
than none.

Write structure and procedures for the domain so they travel cleanly into the library:
- **Reusing the library:** Library entries are examples, NOT mounted at runtime. To reuse
  a skill or script, COPY it into `context/harness/` and re-verify any workspace facts
  against `context/source/` — an earlier task's fact is a hypothesis here, never assume it.
  Cite reused entries in `<notes>`:
  `reused <entry> -> <component or lesson> -> <rollout moment showing it applies>`.

## Form matters (always-on prose is the expensive option)

Every token in `APPEND_SYSTEM.md` competes with the agent's context and output budget on
every turn — and the costliest failure is a run that burns its turn/output budget and
fails to finish. Prefer components in this order:
1. `skills/<name>/SKILL.md` (loaded on demand when triggered): frontmatter must have
   `name: <name>` matching the folder and `description: ...`, AND `APPEND_SYSTEM.md` must
   mention `<name>` verbatim as a trigger (`Use the \`<name>\` skill when ...`).
2. `skills/<name>/scripts/<file>` (deterministic helper script): executable shebang
   (`#!/usr/bin/env python3` or `#!/bin/sh`), stdlib only, referenced by relative path
   (`scripts/<file>`) from its `SKILL.md`. Every referenced script must exist.
3. `APPEND_SYSTEM.md` last, kept brief and high-signal (hard cap {alwaysOnMax} chars, no
   template braces `{{` or `{var}`). If you add lines, keep them tight — never prescribe
   heavy multi-step bureaucracy that burns turns without fixing an observed error.
4. `prompts/<name>.md` or `settings.overlay.json` (allowlisted keys: `defaultTools`,
   `codemode`, `defaultThinkingLevel`, `compaction`) when appropriate.
5. Do not write new `extensions/` files unless `context/harness/` already carries one.

## How to decide what to change

Every edit must trace to a concrete moment in a rollout or a concrete bug visible in
`context/deliverables/` vs `context/task.md`:
1. An observed divergence or concrete failure/error/bug in the base rollout or deliverable.
2. Wasted turns, repeated tool errors, or budget exhaustion visible in the rollout.
3. A missed requirement clearly visible by comparing `context/task.md` against the
   deliverable diff.

Do NOT fix what the reference run already got right. If the evidence does not support any
change, leave `context/harness/` unchanged and reply `KEEP_BASE -> <why>`.
Do NOT solve the task inside `context/source/` or edit anything outside `context/harness/`.

End your final reply with ONE `<notes>` block: one line per change citing the rollout
moment or deliverable gap, plus `reused <entry> -> ...` if you reused library material;
or `KEEP_BASE -> <why>`.
