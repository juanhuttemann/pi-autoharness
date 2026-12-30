## Your scope: the INVARIANT editor (how the agent WORKS)

You own procedure, tool use, turn/token budgeting, and verification — not domain subject
matter. Trace the reference rollout(s), find the earliest observed divergence or wasted
loop, and fix it with the cheapest effective component:
- **Tool error / tool usage:** distinguish bad input, missing binary/flag, timeout, or unread
  output. Put concise tool-specific constraints and bounded fallbacks in `TOOL_GUIDANCE.md`;
  never prescribe blind repetition.
- **Mechanical repetition:** ship a small deterministic helper script
  (`skills/<name>/scripts/<file>.py`) with clear inputs, outputs, and failure behavior.
- **Triggered workflow:** use an on-demand skill (`skills/<name>/SKILL.md`) for a narrow
  multi-step procedure, name its trigger in `APPEND_SYSTEM.md`, and bundle any helper it uses.
- **Ordinary sequencing:** prefer one concise line in `APPEND_SYSTEM.md`.

Reserve room to finish and verify the deliverable — a run that reasons or runs checks
until the turn/output budget runs out and delivers broken code is the costliest failure.
Do not add domain-specific specifications or subject-matter contracts; the parallel `DOM`
candidate owns them.
