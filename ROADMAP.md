# pi-autotune Roadmap

`pi-autotune` implements **Harness²** (*Recursive Agent Harnessing for an Open World*, [arXiv:2610.14224v1](https://arxiv.org/html/2610.14224v1)) for [Pi](https://docs.earendil.com/pi/latest/), evolving the execution harness around a frozen model without ground-truth verifiers during learning.

This roadmap sequences product milestones toward `0.2.0`. Disciplined empirical optimization of `/learn` is governed by [research/PROGRAM.md](research/PROGRAM.md), which supersedes the legacy `review/unattended.ts` loop.

---

## Current Baseline (`v0.1.1` + Phase 0 `eval-v1`)

- **Working product:** `k=1` and `k>1` (parallel + anonymized selector, sequential) Propose → Probe → Compose → Reflect → Library → Consolidate pipeline, `--verify` held-out check & w/o-library ablation, hardened `bubblewrap` worker/editor sandbox, sandboxed network-less grading with authenticated score channel, real-Pi canary extension testing (`src/extcheck.ts`), LoopGuard repeat-call breaker, `rollout_evidence` trigger grounding, cumulative token accounting, and live turn/output/learn token caps.
- **Frozen autoresearch foundation (`eval-v1`):** Completed Phase 0.1–0.11 of [research/PROGRAM.md](research/PROGRAM.md) — fixed workspace-less tasks (`F12`), committed original workspaces and retired broken/duplicate fixtures, masked graders/sessions/repos/`/mnt`/`/media` in `bwrap` (`F8`), isolated graders (`F9`), disabled the unsound legacy unattended gate (`F2–F6`), built the disjoint `TRAIN` (3) / `DEV` (9) / `CORE` (7) split ([research/splits.json](research/splits.json)), calibrated A/A thresholds (`margin = 0.076`, `confirm = 5×2`, `MDE = 0.130` in [research/thresholds.json](research/thresholds.json)), and froze the 109-file SHA-256 evaluator manifest ([research/evaluate.ts](research/evaluate.ts)).
- **Baseline measurement (Phase 0.11):** Untouched `/learn` vs. empty overlay on `DEV` (`R=5×2`) scored `0.7748` vs `0.7775` (`delta = -0.0027`, `p = 0.5198`), and on `CORE` (`R=3×1`) `0.9657` vs `0.9513` (`delta = +0.0144`, `p = 0.3000`). Primary bottleneck: editor token burn hits the `6.5M` replicate cap before finishing all 3 `TRAIN` tasks.
- **Active focus:** Running local autoresearch studies on `autoresearch/<tag>` branches per [research/PROGRAM.md](research/PROGRAM.md) to land statistically validated simplifications and accuracy gains before merging to `main` for `0.2.0`.
- **Visuals & history:** see [review/PROGRESS.md](review/PROGRESS.md) and [review/REVIEW.md](review/REVIEW.md).

---

## Commit, Push & Publish Policy

- **Research studies stay on local branches** (`autoresearch/<tag>`), governed by [research/PROGRAM.md](research/PROGRAM.md); the maintainer decides what merges to `main`.
- **Publish via tag on validated product gains.** When validated gains (passing `confirm` + `core` in `research/evaluate.ts` with no core regressions) merge to `main`, promote `CHANGELOG.md` to the next version heading, bump `package.json` / `package-lock.json` (`npm version minor|patch --no-git-tag-version`), verify `npm run typecheck && npm test`, commit + create an annotated tag (`git tag -a v<version> -m "v<version>"`), and run `git push --follow-tags` so `.github/workflows/publish.yml` publishes to npm via Trusted Publishing (OIDC).

---

## Milestones

### M1 — Loop Governance, Frozen Evaluation & Visual Telemetry *(complete)*
- [x] Authoritative phased `ROADMAP.md` (this file) and autoresearch specification (`research/PROGRAM.md`).
- [x] Up-to-date `CHANGELOG.md` enforced on product/prompt/tooling changes.
- [x] Repo-local dev skill `.agents/skills/pi-autotune-dev/SKILL.md` delegating to `research/PROGRAM.md`; legacy unsound `hasValidatedGain()` gate in `review/unattended.ts` disabled (`Phase 0.9`).
- [x] Hardened `bubblewrap` sandbox masking graders/sessions/repos/`/mnt`/`/media` (`F8`), network-less sandboxed grading with authenticated score channel (`F9`), and live turn/output/learn token caps (`F15`).
- [x] Frozen two-stage evaluator (`research/evaluate.ts`), disjoint `TRAIN/DEV/CORE` splits (`research/splits.json`), A/A-calibrated thresholds (`research/thresholds.json`), and 109-file SHA-256 manifest (`eval-v1`).
- [x] Structured append-only benchmark history (`review/metrics/history.jsonl`) and zero-dependency SVG chart & scorecard generator (`review/report.ts` → `review/charts/*.svg` + `review/PROGRESS.md`).
- [x] Clean benchmark-language leak from `review/overlays/shipwhen/overlay.json`.

### M2 — Mechanism Editor Reliability & Isolation *(all src fixes shipped; live extension win next)*
*Goal: make the mechanism editor reliably write extensions that actually fire and help on real rollouts.*
- [x] **Live repeat-call loop breaker:** `src/loopguard.ts` + RPC `runPiRpc()` monitors editor tool calls in real time and sends `steer` → `abort` when identical calls repeat (breaks Round 11's 270× grep loop).
- [x] **Thinking-starvation & orientation-budget fix (Round 12 finding):** `config.editorThinkingLevel` defaults to `"low"` (`makeEditorAgent` + `runPi --thinking`), and `LoopGuard.commitNudge` sends a live RPC `steer` if an editor spends 25 calls or 40% of its time budget without writing to `context/harness/`.
- [x] **Sandbox editor sessions:** `Job.editor()` and `Job.reflect()` now run inside bubblewrap (`src/sandbox.ts`) alongside workers.
- [x] **Trigger-grounding check in `extcheck.ts`:** `.check.json` supports `rollout_evidence: string[]` verified directly against the reference rollout before executing Pi, preventing dead-code extensions (Round 10 addendum 2).
- [ ] **First validated extension gain:** ship an extension produced by `/learn` that fires in probes and beats baseline on a `--suite hard` task (`n >= 3`).

### M3 — Unsaturated Hard Benchmarks & Fast Parallel Bench *(pulled forward ahead of live ablations)*
*Goal: eliminate 70-minute serial benches and the 98–100% saturation ceiling so M2/M4/M5 improvements have real statistical power (`p < 0.05`).*
- [x] **Parallel benchmark execution (`review/bench.ts`):** run interleaved arms concurrently up to `config.concurrency` (`--concurrency N`, default 4 for cloud / 1 for local), cutting 18-run A/Bs ~3–4× faster.
- [x] **Suite tagging (`--suite hard|core|all`):** `task.json` `"suite": "hard" | "core"` separates headroom tasks (`b15`, `b27`, `b28`, `b29`) from saturated regression smoke checks.
- [x] **Multi-file Python & Go hard tasks (two-way validated):**
  - `b28-event-sourcing-migration` (8-file Python event-sourced billing/FX/proration/compaction ledger; buggy 2/13, reference 13/13).
  - `b29-go-dag-scheduler` (5-file Go concurrent DAG scheduler under `go test -race`; buggy 0/8 with data race, reference 8/8).
- [x] **Calibrate `b28` & `b29` bare-model scores (`n >= 3`) and build disjoint headroom splits:** committed original workspaces, retired broken/duplicate fixtures (`Phase 0.2`), recalibrated `b28` to 69% (`Round 20`), added 3-way validated `TRAIN` tasks (`t11-config-overlay`, `t12-event-window`) alongside `t10`, and locked 9 `DEV` + 7 `CORE` tasks in `research/splits.json` (`Phase 0.5`).
- [ ] **Multi-turn RPC session benchmark:** real recorded session replayed turn-by-turn (`--session`) against hidden checks (and optional `SEALED` final-exam task split).

### M4 — Full Pi Platform Leverage (`sdk`, `rpc`, tools, skills, templates, settings) *(core implemented; live validation on `--suite hard` next)*
*Goal: use the full Pi runtime surface documented at `docs.earendil.com/pi/latest/{sdk,rpc,extensions,codemode,prompt-templates,settings}`.*
- [x] **Turn-by-turn RPC session replay:** `src/pi.ts` (`runPiRpc`) + `src/tasks.ts` (`Task.turns`) replay multi-turn sessions sequentially (`prompt` → `agent_settled` → next turn) over strict-LF RPC instead of flattening into one prompt.
- [ ] **End-to-end live `--session` validation + session branching (`fork`)** for targeted divergence probes.
- [x] **Pi TypeScript SDK subagent & memory patterns:** added `prompts/patterns/subagent-tool.ts` (`createAgentSession` + `SessionManager.inMemory()`, paper #7) and `prompts/patterns/memory-context.ts` (`pi.appendEntry` + `context` hook, paper #3) copied into editor context.
- [x] **Expand editable overlay surface (`src/surface.ts`, `src/agentdir.ts`, `src/install.ts`):**
  - **Prompt templates** (`prompts/<name>.md` slash commands with `$1`/`$@` arguments).
  - **Overlay settings patch** (`settings.overlay.json` allowlist merged non-destructively into `settings.json`: `defaultTools` +/- deltas incl. `+codemode`/`+tool_search`/`+grep`/`+find`, `codemode`, `defaultThinkingLevel`, `compaction`), backed up & restored cleanly by `/learn undo`.
- [x] **Full Pi docs in editor context:** expanded `REFERENCE_DOCS` (`src/extcheck.ts`) to `extensions.md`, `sdk.md`, `rpc.md`, `codemode.md`, `compaction.md`, `prompt-templates.md`, `skills.md`, `settings.md`, `message-types.md`.
- [ ] **In-process SDK canary & RPC `export_html` trajectory reports** (optional acceleration & rich HTML trace exports).

### M5 — Harness² Paper Parity (`arXiv:2610.14224v1`) *(engine implemented; live bench validation on `--suite hard` next)*
*Goal: close every deliberate deviation from the paper that drives its +3–12 pt open-world gains.*
- [x] **Task-level recursion `k > 1` (`--k`, `--mode parallel|sequential`):**
  - *Parallel mode:* `k` independent composers + **anonymized selector** (`prompts/select.md`, hash-ordered `candidate_A`/`candidate_B`, paper §2.2).
  - *Sequential mode:* `k` chained Propose → Probe → Compose steps carrying accumulated history forward with early stop on `KEEP_BASE`.
- [x] **Multi-run probes (`--probes N`):** runs multiple reference and candidate probes per task to mitigate single-run outcome variability (Paper App. E.6).
- [ ] **Live `k > 1` ablation on `--suite hard` tasks** proving parallel/sequential recursion lift over `k = 1`.

### M6 — Release `0.2.0`
- [ ] Statistically validated gain on the frozen `eval-v1` `DEV` split (`confirm` `delta >= 0.076`, `p_one_sided <= 0.05`, no `CORE` regression `>= -0.03`) via `research/evaluate.ts`, confirmed against untouched `eval-v1` (and `SEALED` if provided).
- [ ] Verified `--verify` w/o-library ablation demonstrating positive library lift.
- [ ] Complete `CHANGELOG.md` release entry, updated `README.md` and `review/PROGRESS.md` visuals, pushed and tagged `v0.2.0`.
