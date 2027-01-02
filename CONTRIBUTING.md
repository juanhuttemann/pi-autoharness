# Contributing & Development Workflow

This guide covers developing, testing, and benchmarking `pi-autoharness` from a local checkout.

## Local Setup & Tests

```bash
npm install
pi -e ./src/index.ts
```

Run the type checker and unit tests (no model calls required):

```bash
npm run typecheck
npm test
```

On Linux with `bubblewrap` installed, enforce the full sandbox and real-Pi extension suite (fails instead of skipping if `bwrap` is unavailable):

```bash
npm run typecheck && AUTOHARNESS_REQUIRE_SANDBOX=1 npm test
```

To run the tests in temporary Pi and cache directories without copying credentials:

```bash
npm run pi:isolated -- --test --clean --no-auth
```

## Development & Benchmarking Workflow

Repo-local development guidelines live in [`.agents/skills/pi-autoharness-dev/SKILL.md`](.agents/skills/pi-autoharness-dev/SKILL.md) (excluded from the published npm package) and pair two loops:

1. **External battle-tested benchmarks (outside this repo):** Periodically run paired Base → grader-blind `/learn` (no `/tests/` mounted) → Post-`/learn` A/B runs on real third-party suites (such as `terminal-bench@2.0` via [Harbor](https://github.com/harbor-framework/harbor) + Podman/Docker) to expose real OS/container, retrieval, and sibling-extension bugs and verify genuine pass-rate gains.
2. **Targeted local `/learn` repros:** Use isolated scratch runs under `/var/tmp/pi-autoharness-dogfood/` for fast 2-minute repros of specific Harness² surfaces (`extensions`, `sub_agents`, `skills`, `scripts`, `prompts`, chained `/learn`, and wire-level checks alongside sibling `{ systemPrompt }` extensions).

To run this workflow from a plain `pi --no-extensions` session in the repo root (so the extension under test never hooks your outer dev session), copy-paste:

```text
Follow `.agents/skills/pi-autoharness-dev/SKILL.md` to harden and benchmark `pi-autoharness`.

Setup (before Cycle 1):
- Run a quick preflight check (git checkout of pi-autoharness, `node_modules` installed,
  `bwrap --version`, `~/.pi/agent/auth.json` present, plus `harbor --version` and
  `podman`/`docker` if running external benchmarks; report anything missing).
- Ask me which `--worker` and `--improver` models (`provider/model` IDs) I want to use,
  and whether to run the external Harbor benchmark loop (Section 1) or targeted local
  repros (Section 2). Once I confirm, run unattended without pausing again.

Rules:
- Treat `research/references/paper-method.md` and Harness² (arXiv:2610.14224v1) as the
  bible: never mount `/tests/` or let grader scores steer `/learn`; keep deliverable
  selection harness-blind and per-task Experience Library isolation intact.
- Keep all external Harbor adapters, job logs, and test arms strictly outside this repo
  (e.g. `~/pi-autoharness-bench/`), and isolate local scratch runs (`PI_CODING_AGENT_DIR`,
  `PI_AGENT_DIR`, `XDG_CACHE_HOME`) under `/var/tmp/pi-autoharness-dogfood/` without ever
  touching live `~/.pi/agent` or `~/.cache/pi-autoharness`.
- Always verify wire-level delivery (Turn-1 input tokens, actual `SKILL.md`/script reads,
  scoped extension dispatch, and coexistence with sibling `{ systemPrompt }` extensions)
  — never rely on session transcripts alone.
- Diagnose every real bug, container/sandbox edge case, prompt/validator friction, or
  retrieval misfire in `src/` or `prompts/`, add focused regression tests, and evolve
  `.agents/skills/pi-autoharness-dev/SKILL.md` when new operational lessons appear.
- Proactively commit, tag, and push verified fixes and validated gains on `main` whenever
  `npm run typecheck && AUTOHARNESS_REQUIRE_SANDBOX=1 npm test` passes with 0 failures and
  0 skips: honor `.githooks/commit-msg` (plain commit messages, no AI trailers), update
  `CHANGELOG.md`, bump `package.json`/`package-lock.json` (`npm version patch|minor --no-git-tag-version`),
  tag (`git tag -a v<version> -m "v<version>"`), push (`git push origin main --follow-tags`),
  and verify `.github/workflows/publish.yml` succeeded and `npm view pi-autoharness version`
  reflects the new release (never modify frozen files in `research/manifest.json`).
- When a clean external benchmark pass finishes, update `docs/BENCHMARKS.md` with
  plain-English dated results (version, commit SHA, gains AND losses, steps, tool
  errors, cost, and reproducible Harbor command).
```

See [research/PROGRAM.md](research/PROGRAM.md) for offline benchmark evaluation procedures, [CHANGELOG.md](CHANGELOG.md) for release history, and [ROADMAP.md](ROADMAP.md) for milestone status.
