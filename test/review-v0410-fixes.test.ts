import assert from "node:assert/strict";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "../src/args.ts";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { formatPoolSummary, Job, SandboxRequiredError } from "../src/engine.ts";
import { formatRolloutForEditor } from "../src/events.ts";
import { LoopGuard } from "../src/loopguard.ts";
import extension, { estimateLearnWork, fenceFor, summarizeLiveMessages } from "../src/index.ts";
import { commitLibrary } from "../src/install.ts";
import { Library, parseReflectEdits } from "../src/library.ts";
import { runPi } from "../src/pi.ts";
import { Limiter } from "../src/proxy.ts";
import { retrieveForPrompt } from "../src/retrieve.ts";
import { validate } from "../src/surface.ts";
import { sandboxName, sandboxProblem } from "../src/sandbox.ts";
import { captureStart } from "../src/snapshot.ts";
import { learnTask, readSession } from "../src/tasks.ts";
import { rmrf, runProc } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-autoharness-v0410-"));

test("Review #1: Job refuses unsandboxed execution unless explicitly opted in, and --allow-unsandboxed parses", async () => {
	assert.equal(parseArgs("--allow-unsandboxed --yes").allowUnsandboxed, true);
	const prob = await sandboxProblem();
	if (!prob) return; // On hosts with working bwrap, Job runs sandboxed by default.

	const prevEnv = process.env.AUTOHARNESS_ALLOW_UNSANDBOXED;
	const prevLegacyEnv = process.env.AUTOTUNE_ALLOW_UNSANDBOXED;
	delete process.env.AUTOHARNESS_ALLOW_UNSANDBOXED;
	delete process.env.AUTOTUNE_ALLOW_UNSANDBOXED;
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), "{}\n");
	const limiter = new Limiter(() => 1);
	await limiter.start();
	try {
		const jobRefused = new Job("sbx-refuse", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await assert.rejects(() => jobRefused.init(), SandboxRequiredError);

		const jobOptIn = new Job("sbx-optin", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, allowUnsandboxed: true },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await jobOptIn.init();
		assert.equal(jobOptIn.sandboxed, false);
		assert.match(jobOptIn.sandboxStatus, /unsandboxed/);
	} finally {
		if (prevEnv !== undefined) process.env.AUTOHARNESS_ALLOW_UNSANDBOXED = prevEnv;
		if (prevLegacyEnv !== undefined) process.env.AUTOTUNE_ALLOW_UNSANDBOXED = prevLegacyEnv;
		await limiter.stop();
		rmrf(root);
	}
});

test("Review #2: runPiRpc handles early child exit with 512 KB prompt without uncaught EPIPE", async () => {
	const root = tmp();
	const dyingPi = join(root, "die-immediately.mjs");
	try {
		// Exits immediately without reading stdin, triggering EPIPE on a large write.
		writeFileSync(dyingPi, "process.exit(1);\n");
		const bigPrompt = "x".repeat(512 * 1024);
		const res = await runPi({
			agentDir: root,
			cwd: root,
			prompt: bigPrompt,
			turns: [bigPrompt, "second turn"],
			model: "fake/m",
			eventsPath: join(root, "events.jsonl"),
			timeoutSec: 15,
			command: [process.execPath, dyingPi],
		});
		assert.equal(res.rc, 1);
	} finally {
		rmrf(root);
	}
});

test("Review #3: commitLibrary with baseDir merges only changed entries and preserves mid-job retirements & concurrent additions", () => {
	const root = tmp();
	try {
		const p: Paths = { agentDir: join(root, "agent"), state: join(root, "agent", "pi-autoharness"), work: join(root, "work") };
		const liveDir = join(p.state, "library");
		const baseDir = join(root, "base");
		const stagingDir = join(root, "staging");
		mkdirSync(liveDir, { recursive: true });

		// Seed live library before job starts.
		const live = new Library(liveDir);
		live.add("keep-me", { "APPEND_SYSTEM.md": "Rule A\n" }, "## Domain\nd1\n## Situation\ns1\n## Lessons\n- A\n", [], "j0", "keep-me");
		live.add("retire-mid-job", { "APPEND_SYSTEM.md": "Rule B\n" }, "## Domain\nd2\n## Situation\ns2\n## Lessons\n- B\n", [], "j0", "retire-mid-job");
		live.add("revise-me", { "APPEND_SYSTEM.md": "Rule C\n" }, "## Domain\nd3\n## Situation\ns3\n## Lessons\n- C\n", [], "j0", "revise-me");

		// Snapshot base and staging at job start.
		cpSync(liveDir, baseDir, { recursive: true });
		cpSync(liveDir, stagingDir, { recursive: true });

		// Concurrent activity in live library while job runs:
		// 1. User retires "retire-mid-job".
		live.retire("retire-mid-job", "retired by user mid-job");
		// 2. Another session adds "added-concurrently".
		live.add("added-concurrently", { "APPEND_SYSTEM.md": "Concurrent\n" }, "## Domain\nd4\n## Situation\ns4\n## Lessons\n- D\n", [], "other-job", "added-concurrently");
		// 3. Everyday live turn records a liveUse on "revise-me".
		live.recordLiveUse("revise-me", { at: "2026-12-31T01:00:00Z", sessionId: "s1", toolCalls: 3, toolErrors: 0, aborted: false, skillRead: false });
		live.writeIndex();

		// Meanwhile, the /learn job adds "from-this-job", revises "revise-me", and records an edit.
		const staged = new Library(stagingDir);
		staged.add("from-this-job", { "APPEND_SYSTEM.md": "Learned\n" }, "## Domain\nd5\n## Situation\ns5\n## Lessons\n- E\n", [], "this-job", "from-this-job");
		staged.revise("revise-me", "## Domain\nd3\n## Situation\ns3\n## Lessons\n- C updated\n", "this-job", "from-this-job", "updated");
		staged.recordEdits("from-this-job", "this-job", [
			{ component: "APPEND_SYSTEM.md", candidates: "inv1", change: "added", observed: "helped", verdict: "helped" },
		]);

		commitLibrary(p, stagingDir, "this-job", { baseDir });

		const after = new Library(liveDir);
		const active = after.entries().sort();
		assert.deepEqual(active, ["added-concurrently", "from-this-job", "keep-me", "revise-me"]);
		assert.ok(!active.includes("retire-mid-job"), "mid-job retired entry must NOT be resurrected");
		assert.ok(after.archived().includes("retire-mid-job"), "mid-job retired entry stays in _archive/");
		assert.match(after.experience("revise-me"), /C updated/);
		assert.equal(after.stats("revise-me").liveUses?.length, 1, "liveUse recorded mid-job must survive revision merge");
		assert.equal(after.editsFor("from-this-job").length, 1);
	} finally {
		rmrf(root);
	}
});

test("Review #1 & #11 UI: /learn refuses unsandboxed without opt-in and confirms worker+improver cost on plain /learn", async () => {
	const root = tmp();
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		const agentDir = join(root, "agent");
		const stateDir = join(agentDir, "pi-autoharness");
		const taskDir = join(root, "t1");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(join(taskDir, "workspace"), { recursive: true });
		writeFileSync(join(taskDir, "task.md"), "Do work\n");
		writeFileSync(
			join(stateDir, "config.json"),
			JSON.stringify({ worker: "fake/m", improver: "fake/m", concurrency: { fake: 1 } }),
		);
		process.env.PI_CODING_AGENT_DIR = agentDir;

		let learnHandler!: (raw: string, ctx: unknown) => Promise<void>;
		extension({
			on() {},
			registerCommand(name: string, def: { handler: (raw: string, ctx: unknown) => Promise<void> }) {
				if (name === "learn") learnHandler = def.handler;
			},
		} as never);

		const notifications: Array<{ msg: string; level?: string }> = [];
		const confirms: Array<{ title: string; body: string }> = [];
		const fakeModel = { provider: "fake", id: "m", baseUrl: "http://127.0.0.1:9" };
		const fakeCtx = {
			cwd: taskDir,
			hasUI: true,
			model: fakeModel,
			scopedModels: [],
			modelRegistry: {
				getAvailable: () => [fakeModel],
				getAll: () => [fakeModel],
				find: (prov: string, id: string) => (prov === "fake" && id === "m" ? fakeModel : undefined),
			},
			ui: {
				notify(msg: string, level?: string) {
					notifications.push({ msg, level });
				},
				async confirm(title: string, body: string) {
					confirms.push({ title, body });
					return false; // cancel before launching background job
				},
				setStatus() {},
				setWidget() {},
			},
			sessionManager: { getEntries: () => [], getSessionId: () => "s", getSessionFile: () => undefined },
		};

		const prob = await sandboxProblem();
		if (prob) {
			// Without --allow-unsandboxed, /learn must refuse immediately with a warning.
			await learnHandler(taskDir, fakeCtx);
			assert.equal(confirms.length, 0, "must refuse before confirmation when unsandboxed");
			assert.ok(notifications.some((n) => n.level === "warning" && /Refusing to run \/learn without a sandbox/.test(n.msg)));

			// With --allow-unsandboxed, plain /learn must ask confirmation including improver sessions + unsandboxed warning.
			await learnHandler(`${taskDir} --allow-unsandboxed`, fakeCtx);
			assert.equal(confirms.length, 1);
			assert.match(confirms[0].body, /Improver \(fake\/m\): up to \d+ sessions/);
			assert.match(confirms[0].body, /UNSANDBOXED/);
		} else {
			// On hosts with a working sandbox, plain /learn still asks confirmation with improver sessions + sandbox name.
			await learnHandler(taskDir, fakeCtx);
			assert.equal(confirms.length, 1);
			assert.match(confirms[0].body, /Improver \(fake\/m\): up to \d+ sessions/);
			assert.ok(confirms[0].body.includes(sandboxName()), `expected sandbox name "${sandboxName()}" in: ${confirms[0].body}`);
		}
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmrf(root);
	}
});

test("Review #4: fenceFor handles embedded triple backticks safely", () => {
	assert.equal(fenceFor("plain text"), "```");
	assert.equal(fenceFor("```ts\nconst x = 1;\n```"), "````");
	assert.equal(fenceFor("````md\nhello\n````"), "`````");
});

test("Review #5: captureStart (git) survives diff.external, color.ui=always, Latin-1 bytes, and >8MB uncommitted diff", async () => {
	const root = tmp();
	const repo = join(root, "repo");
	const work = join(root, "work");
	const ws = join(root, "replay");
	mkdirSync(repo, { recursive: true });
	const git = async (args: string[]) => {
		const r = await runProc("git", ["-C", repo, ...args], { timeoutMs: 30_000 });
		assert.equal(r.code, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
	};
	try {
		await git(["init", "-q"]);
		await git(["config", "user.email", "t@example.com"]);
		await git(["config", "user.name", "Test"]);
		// Configure hostile git settings that break plain `git diff`.
		await git(["config", "diff.external", "false"]);
		await git(["config", "color.ui", "always"]);

		const latinPath = join(repo, "latin1.txt");
		const bigPath = join(repo, "big.txt");
		writeFileSync(latinPath, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // "café\n" in Latin-1
		writeFileSync(bigPath, "header\n");
		await git(["add", "."]);
		await git(["commit", "-q", "-m", "init"]);

		// Modify Latin-1 file with more Latin-1 bytes AND grow big.txt past 9 MB (> 8 MB old cap).
		const expectedLatin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x72, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x0a]);
		writeFileSync(latinPath, expectedLatin);
		const bigLine = `${"0123456789abcdef".repeat(64)}\n`; // 1025 bytes
		const expectedBig = bigLine.repeat(9000); // ~9.2 MB
		writeFileSync(bigPath, expectedBig);

		const snap = await captureStart(work, "git-hard-diff", repo, { timeoutMs: 30_000 });
		assert.ok(snap && snap.kind === "git", "captureStart should capture git repo despite diff.external/color.ui/Latin-1/>8MB");

		const t = learnTask(
			{ id: "git-hard-diff", file: "", cwd: repo, started: snap!.started, prompts: ["test"], model: null, edits: [], writes: [], trajectory: "" },
			snap!,
			work,
		);
		const replayDir = await t.prepareWorkspace(ws);
		assert.deepEqual(readFileSync(join(replayDir, "latin1.txt")), expectedLatin, "Latin-1 bytes must round-trip losslessly");
		assert.equal(readFileSync(join(replayDir, "big.txt"), "utf8").length, expectedBig.length, ">8MB diff must not be truncated");
	} finally {
		rmrf(root);
	}
});

test("Review #6: readSession follows active parentId branch (ignoring abandoned branches) and keeps path prompts like /srv/app/main.py", () => {
	const root = tmp();
	try {
		const f = join(root, "branched.jsonl");
		const lines = [
			JSON.stringify({ type: "session", version: 3, id: "sess-branch", timestamp: "2026-12-31T00:00:00Z", cwd: "/srv/app" }),
			JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-31T00:00:01Z", message: { role: "user", content: [{ type: "text", text: "/srv/app/main.py crashes on startup" }] } }),
			JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-31T00:00:02Z", message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "checking" }] } }),
			// Abandoned branch from e2:
			JSON.stringify({ type: "message", id: "e3_dead", parentId: "e2", timestamp: "2026-12-31T00:00:03Z", message: { role: "user", content: [{ type: "text", text: "ABANDONED prompt rewrite everything in Rust" }] } }),
			JSON.stringify({ type: "message", id: "e4_dead", parentId: "e3_dead", timestamp: "2026-12-31T00:00:04Z", message: { role: "assistant", provider: "p", model: "m", content: [{ type: "toolCall", name: "write", arguments: { path: "abandoned.rs", content: "" } }] } }),
			// Active branch rewound to e2:
			JSON.stringify({ type: "message", id: "e5", parentId: "e2", timestamp: "2026-12-31T00:00:05Z", message: { role: "user", content: [{ type: "text", text: "/model" }] } }),
			JSON.stringify({ type: "message", id: "e6", parentId: "e5", timestamp: "2026-12-31T00:00:06Z", message: { role: "user", content: [{ type: "text", text: "/etc/hosts has a duplicate entry too" }] } }),
			JSON.stringify({ type: "message", id: "e7", parentId: "e6", timestamp: "2026-12-31T00:00:07Z", message: { role: "user", content: [{ type: "text", text: "/learn --yes" }] } }),
		];
		writeFileSync(f, `${lines.join("\n")}\n`);

		const rec = readSession(f);
		assert.deepEqual(rec.prompts, ["/srv/app/main.py crashes on startup", "/etc/hosts has a duplicate entry too"]);
		assert.deepEqual(rec.writes, [], "abandoned branch writes must not be included");
		assert.ok(!rec.trajectory.includes("abandoned.rs"), "abandoned branch must not appear in trajectory");

		// Explicit leafId selects a specific branch when passed.
		const onDead = readSession(f, { leafId: "e4_dead" });
		assert.deepEqual(onDead.prompts, ["/srv/app/main.py crashes on startup", "ABANDONED prompt rewrite everything in Rust"]);
		assert.deepEqual(onDead.writes, ["abandoned.rs"]);
	} finally {
		rmrf(root);
	}
});

test("Review #7: Library.findOverlaps does NOT merge 0%-overlap entries that share a script path, and consolidation preserves APPEND_SYSTEM.md", () => {
	const dir = tmp();
	try {
		const lib = new Library(dir);
		// Two unrelated entries in the same domain that both happen to name scripts/verify.py with 0% overlap.
		lib.add(
			"py-alpha",
			{
				"APPEND_SYSTEM.md": "Always validate UTF-8 BOM headers before parsing CSV invoices.\n",
				"scripts/verify.py": "#!/usr/bin/env python3\nimport csv\nprint('csv-ok')\n",
			},
			"## Domain\npython-cli\n## Situation\nCSV invoice parser.\n## Lessons\n- Strip BOM.\n",
			[],
			"j1",
			"py-alpha",
		);
		lib.add(
			"py-beta",
			{
				"APPEND_SYSTEM.md": "Enforce monotonic sequence numbers during WAL compaction replays.\n",
				"scripts/verify.py": "#!/usr/bin/env python3\nimport sqlite3\nprint('wal-ok')\n",
			},
			"## Domain\npython-cli\n## Situation\nSQLite WAL recovery tool.\n## Lessons\n- Check LSNs.\n",
			[],
			"j2",
			"py-beta",
		);
		assert.deepEqual(lib.findOverlaps(), [], "0% content overlap must not merge just because both have scripts/verify.py");

		// Genuine high-overlap pair SHOULD merge AND preserve unique APPEND_SYSTEM.md guidance.
		const sharedSkill = "---\nname: wal-check\ndescription: Check WAL invariants\n---\nVerify checksums on every frame.\nVerify monotonic LSN ordering across checkpoints.\n";
		lib.add(
			"wal-v1",
			{
				"APPEND_SYSTEM.md": "Always verify fsync durability after WAL checkpoint rotation.\n",
				"skills/wal-check/SKILL.md": sharedSkill,
			},
			"## Domain\nstorage\n## Situation\nWAL recovery.\n## Lessons\n- Check LSN.\n",
			[],
			"j3",
			"wal-v1",
		);
		lib.add(
			"wal-v2",
			{
				"APPEND_SYSTEM.md": "Use the `wal-check` skill before concluding WAL fixes.\n",
				"skills/wal-check/SKILL.md": `${sharedSkill}Verify torn-write truncation at tail.\n`,
			},
			"## Domain\nstorage\n## Situation\nWAL recovery with torn writes.\n## Lessons\n- Check LSN and torn writes.\n",
			[],
			"j4",
			"wal-v2",
		);
		const pairs = lib.consolidateOverlaps();
		assert.equal(pairs.length, 1);
		const keptH = lib.harness(pairs[0].kept);
		assert.match(keptH["APPEND_SYSTEM.md"], /fsync durability/, "retired entry's unique APPEND_SYSTEM.md guidance must be preserved");
		assert.match(keptH["APPEND_SYSTEM.md"], /wal-check/, "survivor's APPEND_SYSTEM.md guidance must be preserved");
	} finally {
		rmrf(dir);
	}
});

test("Review #8: proxy Limiter closes client connection promptly when upstream drops mid-stream", async () => {
	const srv = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream", "transfer-encoding": "chunked" });
		res.write("data: partial-chunk\n\n");
		// Drop the TCP socket abruptly mid-stream without ending the HTTP response.
		setTimeout(() => res.socket?.destroy(), 25);
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const port = (srv.address() as { port: number }).port;
	const limiter = new Limiter(() => 2);
	await limiter.start();
	try {
		const baseUrl = limiter.baseUrlFor("drop-test", "p1", `http://127.0.0.1:${port}`);
		const outcome = await new Promise<string>((resolve) => {
			const timer = setTimeout(() => resolve("HUNG"), 3000);
			const req = http.request(`${baseUrl}/v1/stream`, { method: "POST" }, (res) => {
				res.on("data", () => {});
				res.on("error", () => {
					clearTimeout(timer);
					resolve("res-error");
				});
				res.on("aborted", () => {
					clearTimeout(timer);
					resolve("res-aborted");
				});
				res.on("close", () => {
					clearTimeout(timer);
					resolve(res.complete ? "complete" : "res-closed-incomplete");
				});
			});
			req.on("error", () => {
				clearTimeout(timer);
				resolve("req-error");
			});
			req.end("hello");
		});
		assert.notEqual(outcome, "HUNG", "client must not hang when upstream drops mid-stream");
		assert.notEqual(outcome, "complete", "client must not see a truncated drop as a clean complete response");
	} finally {
		await limiter.stop();
		await new Promise<void>((r) => srv.close(() => r()));
	}
});

test("Review #9: runProc retains stderr emitted after stdout even when maxCapture is 1", async () => {
	const r = await runProc(
		process.execPath,
		["-e", 'process.stdout.write("stdout-first\\n"); process.stderr.write("Extension error (x.ts): boom\\n");'],
		{ maxCapture: 1, stdoutFile: () => {} },
	);
	assert.equal(r.code, 0);
	assert.match(r.stderr, /Extension error \(x\.ts\): boom/);
});

test("Review #10: retrieval is prompt-length normalized (long unrelated websocket prompt does NOT match single ledger entry)", () => {
	const root = tmp();
	try {
		const lib = new Library(join(root, "library"));
		lib.add(
			"ledger-audit",
			{
				"APPEND_SYSTEM.md": "Check currency rounding and duplicate invoice reconciliation before writing the audit summary.\n",
				"skills/ledger-reconcile/SKILL.md": "---\nname: ledger-reconcile\ndescription: Audit multi-currency financial ledgers\n---\nVerify FX rates, credit notes, and accrual totals.\n",
			},
			[
				"## Domain",
				"financial-ledger",
				"",
				"## Situation",
				"Multi-currency financial ledger reconciliation with FX conversion, duplicate invoice detection, rounding edge cases, and missing rate handling.",
				"",
				"## Lessons",
				"- Always verify input data state before writing output files.",
				"- Handle missing values and check edge cases when errors occur in tests.",
				"- Return exact totals and avoid duplicate entries in the final report.",
			].join("\n"),
			["transactions.csv"],
			"j1",
			"ledger-audit",
		);

		const wsRepo = join(root, "ws-repo");
		mkdirSync(wsRepo, { recursive: true });
		writeFileSync(join(wsRepo, "server.ts"), "export const ws = true;\n");

		// Long unrelated websocket bug prompt with plenty of generic engineering vocabulary.
		const longUnrelatedPrompt = [
			"Our production WebSocket gateway has a bug where browser clients get stuck after a transient disconnect.",
			"When the server sends a ping frame and the client fails to return a pong before the timeout, the connection",
			"state is supposed to transition to closed, remove all event listeners, flush pending outbound messages, and",
			"schedule an exponential backoff reconnect. Instead, missing heartbeat values cause duplicate socket instances",
			"to be opened, tests fail intermittently with unhandled errors, and memory grows because old handlers still",
			"receive data frames. Please inspect server.ts, check the edge cases, handle the error state cleanly, write",
			"reproduction tests, and ensure the output logs show clean reconnect behavior without leaking sockets.",
		].join(" ");

		const unrelated = retrieveForPrompt(lib, longUnrelatedPrompt, wsRepo);
		assert.deepEqual(unrelated.entries, [], `unrelated long websocket prompt must not match ledger-audit (scores=${JSON.stringify(unrelated.scores)})`);

		// Meanwhile, a long GENUINE ledger prompt must still match!
		const longMatchingPrompt = [
			"We need to audit our quarterly multi-currency financial ledger export in transactions.csv.",
			"Several invoices appear with duplicate ids, credit notes need to be netted against accruals,",
			"and FX conversion rounding differs from the bank reconciliation report. Please inspect the",
			"ledger reconciliation logic, check missing FX rates, verify rounding rules, and produce the",
			"corrected audit summary with unit tests.",
		].join(" ");

		const matched = retrieveForPrompt(lib, longMatchingPrompt, wsRepo);
		assert.deepEqual(matched.entries, ["ledger-audit"], "long matching ledger prompt must still retrieve ledger-audit");

		// Realistic 4KB EXPERIENCE.md with ## Unsupported + workspace filenames must NOT dilute a real match.
		const richLib = new Library(join(root, "rich-library"));
		richLib.add(
			"spec-rfc-entry",
			{ "APPEND_SYSTEM.md": "Verify numeric time fixtures before running unittest.\n" },
			[
				"## Domain",
				"spec-implementation (python module + unittest suite from a numbered written contract)",
				"",
				"## Situation",
				"A request supplies a detailed RFC/spec-style contract and asks for a Python module plus unittest suite with epoch time and HTTP-date fixtures.",
				"",
				"## Lessons",
				"1. Triage first-run failures in epoch time and HTTP-date fixtures before editing implementation.",
				...Array.from({ length: 18 }, (_, i) => `- Detailed rollout observation ${i + 1}: verified epoch ordering and signature parity across probes.`),
				"",
				"## Unsupported",
				"- WebSocket reconnection heartbeat backoff ping pong listener cleanup was never exercised.",
			].join("\n"),
			[],
			"j2",
			"spec-rfc-entry",
		);
		const pyRepo = join(root, "py-repo");
		mkdirSync(pyRepo, { recursive: true });
		for (const f of ["alpha.py", "beta.py", "gamma.py", "delta.py", "epsilon.py"]) writeFileSync(join(pyRepo, f), "x = 1\n");

		const rfcMatch = retrieveForPrompt(
			richLib,
			"Implement RFC 8288 HTTP Link header and Cache-Control parser in Python with unittest suite and epoch time fixtures",
			pyRepo,
		);
		assert.deepEqual(rfcMatch.entries, ["spec-rfc-entry"], "workspace files and detailed EXPERIENCE.md must not dilute real matches");

		// Tokens that appear ONLY under ## Unsupported must never trigger retrieval.
		const unsupportedOnly = retrieveForPrompt(richLib, "WebSocket reconnection heartbeat backoff ping pong listener cleanup", pyRepo);
		assert.deepEqual(unsupportedOnly.entries, [], "## Unsupported section must not be indexed for retrieval");

		// Cycle 3 regression: an experience-only entry (empty harness={}) must NOT steal an autoRetrieve slot or return empty injection.
		const emptyHarnessLib = new Library(join(root, "empty-harness-lib"));
		emptyHarnessLib.add(
			"prose-only-seglog",
			{},
			"## Domain\nstorage\n## Situation\nSegmented binary append-only log with CRC32 checksums and crash recovery.\n## Lessons\n- Store offset base in header.\n",
			[],
			"j3",
			"prose-only-seglog",
		);
		emptyHarnessLib.add(
			"real-seglog-skill",
			{ "APPEND_SYSTEM.md": "Verify CRC32 framing and torn-tail truncation.\n" },
			"## Domain\nstorage\n## Situation\nBinary append-only log with CRC32 checksums and recovery.\n## Lessons\n- Check framing.\n",
			[],
			"j4",
			"real-seglog-skill",
		);
		const segHit = retrieveForPrompt(emptyHarnessLib, "Implement segmented binary append-only log with CRC32 checksums and crash recovery", pyRepo, {
			maxEntries: 1,
		});
		assert.deepEqual(segHit.entries, ["real-seglog-skill"], "empty-harness entry must not steal autoRetrieveMax slot from real entry");
		assert.ok(segHit.sectionText.includes("CRC32 framing"));
	} finally {
		rmrf(root);
	}
});

test("Review #11 & #12: estimateLearnWork counts improver sessions & token caps, and live agent_end/agent_settled records & flags troubled entries", async () => {
	const est = estimateLearnWork(1, { ...DEFAULTS, recursionK: 1, probes: 1 }, 0, 5, 0);
	assert.equal(est.workerRuns, 4); // ref + 2 probes + final check
	assert.equal(est.improverSessions, 5); // 2 propose + 1 compose + 1 select_k1 + 1 reflect
	assert.equal(est.improverTokenCap, 6_000_000); // 4 * 1M + 2M

	const liveStats = summarizeLiveMessages([
		{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "/tmp/SKILL.md" } }, { type: "toolCall", name: "bash", arguments: { command: "false" } }] },
		{ role: "toolResult", isError: false },
		{ role: "toolResult", isError: true },
	]);
	assert.equal(liveStats.toolCalls, 2);
	assert.equal(liveStats.toolErrors, 1);
	assert.deepEqual(liveStats.readPaths, ["/tmp/SKILL.md"]);

	// End-to-end extension hook: before_agent_start -> agent_end -> agent_settled records liveUses and flags troubled entries.
	const root = tmp();
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		const agentDir = join(root, "agent");
		const stateDir = join(agentDir, "pi-autoharness");
		const goRepo = join(root, "go-repo");
		mkdirSync(goRepo, { recursive: true });
		writeFileSync(join(goRepo, "go.mod"), "module example.com/sched\n");
		const lib = new Library(join(stateDir, "library"));
		lib.add(
			"go-sched",
			{ "TOOL_GUIDANCE.md": "Run go test -race ./...\n" },
			"## Domain\ngolang-concurrency\n## Situation\nGo DAG scheduler goroutine deadlock worker pool.\n## Lessons\n- Run race detector.\n",
			[],
			"j1",
			"go-sched",
		);
		process.env.PI_CODING_AGENT_DIR = agentDir;

		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		extension({
			on(ev: string, fn: (...args: unknown[]) => unknown) {
				handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
			},
			registerCommand() {},
		} as never);

		const fakeCtx = {
			cwd: goRepo,
			hasUI: true,
			ui: { setStatus() {} },
			sessionManager: { getEntries: () => [], getSessionId: () => "live-s1", getSessionFile: () => undefined },
		};
		const emit = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, fakeCtx);
		};
		const mkOpts = (): NormalizedBuildSystemPromptOptions => ({
			cwd: goRepo,
			selectedTools: ["read", "bash"],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			promptGuidelines: [],
			appendSystemPrompt: "",
			sections: {},
			contextFiles: [],
			skills: [],
		});

		await emit("session_start", { type: "session_start" });
		for (let i = 0; i < 3; i++) {
			await emit("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "Fix the goroutine deadlock in the DAG scheduler worker pool",
				systemPrompt: "",
				systemPromptOptions: mkOpts(),
			});
			await emit("agent_end", {
				type: "agent_end",
				messages: [
					{ role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "go test" } }] },
					{ role: "toolResult", isError: true },
					{ role: "toolResult", isError: true },
				],
			});
			await emit("agent_settled", { type: "agent_settled", aborted: i < 2 });
		}

		const freshLib = new Library(join(stateDir, "library"));
		assert.equal(freshLib.stats("go-sched").liveUses?.length, 3);
		const flags = freshLib.flaggedLiveEntries();
		assert.equal(flags.length, 1);
		assert.equal(flags[0].entry, "go-sched");
		assert.match(flags[0].reason, /aborted in 2\/3 live runs/);
		assert.match(freshLib.indexText(), /live 3×.*flagged:/);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmrf(root);
	}
});

test("Review #14: Job.bestOfN runs N plain base retries and selects the winning deliverable with the blind selector", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-bon.mjs");
	const countFile = join(root, "bon-count.txt");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), "{}\n");
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');
	writeFileSync(
		fakePi,
		`import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const countFile = ${JSON.stringify(countFile)};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage: { input: 30, output: 15, totalTokens: 45, cost: { total: 0 } } } });
};
function handle(prompt) {
  if (prompt.includes("context/candidates/")) {
    const dir = join(cwd, "context/candidates");
    let winner = "candidate_A";
    for (const f of readdirSync(dir).sort()) {
      if (readFileSync(join(dir, f), "utf8").includes("GOOD_SOLUTION")) winner = f.replace(/\\.md$/, "");
    }
    msgEnd("\`\`\`choice\\n" + winner + "\\n\`\`\`\\n", [{ name: "read", args: { path: "context/candidates/" + winner + ".md" } }]);
  } else {
    const n = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0;
    writeFileSync(countFile, String(n + 1));
    writeFileSync(join(cwd, "answer.txt"), n === 1 ? "GOOD_SOLUTION\\n" : "BAD_ATTEMPT\\n");
    msgEnd("done", [{ name: "write", args: { path: "answer.txt" } }]);
  }
}
if (!isRpc) handle(process.argv[process.argv.length - 1] ?? "");
else {
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const l = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!l) continue;
      const cmd = JSON.parse(l);
      if (cmd.type === "prompt") {
        out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        handle(String(cmd.message ?? ""));
        out({ type: "agent_settled" });
      }
    }
  });
}
`,
	);
	const limiter = new Limiter(() => 2);
	await limiter.start();
	try {
		const job = new Job("bon-test", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", sandbox: false, piCommand: [process.execPath, fakePi] },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await job.init();
		const res = await job.bestOfN(
			{
				id: "t-bon",
				kind: "folder",
				fingerprint: () => "t-bon",
				title: "bon task",
				prompt: "Write GOOD_SOLUTION to answer.txt",
				hiddenMarkers: [],
				hiddenPaths: [],
				prepareWorkspace: async (ws) => {
					mkdirSync(ws, { recursive: true });
					return ws;
				},
				sourceForEditors: async (dst) => {
					mkdirSync(dst, { recursive: true });
				},
				deliverable: async (ws) => (existsSync(join(ws, "answer.txt")) ? readFileSync(join(ws, "answer.txt"), "utf8") : ""),
				names: async () => [],
			},
			3,
		);
		assert.equal(readFileSync(join(res.finalWorkspaceDir, "answer.txt"), "utf8"), "GOOD_SOLUTION\n");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("Cycle 2 regression: F10 fallback with multiple clean probes uses blind selector and drops discarded compose1 citations", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-c2-f10.mjs");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), "{}\n");
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');

	const lib = new Library(join(stateDir, "library"));
	lib.add("prior-entry", { "APPEND_SYSTEM.md": "Prior unrelated rule.\n" }, "## Domain\nd\n## Situation\ns\n## Lessons\n- L\n", [], "j0", "prior-entry");

	writeFileSync(
		fakePi,
		`import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const agent = process.env.PI_CODING_AGENT_DIR ?? "";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = [], usage = { input: 30, output: 15, totalTokens: 45, cost: { total: 0 } }) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage } });
};
const toolErr = (name) => out({ type: "message_end", message: { role: "toolResult", toolName: name, isError: true, content: [{ type: "text", text: "err" }] } });

function handle(prompt) {
  if (prompt.includes("context/candidates/")) {
    // Blind selector picks the candidate whose deliverable has COMPLETE_DOM_DELIVERABLE.
    const dir = join(cwd, "context/candidates");
    let winner = "candidate_A";
    for (const f of readdirSync(dir).sort()) {
      if (readFileSync(join(dir, f), "utf8").includes("COMPLETE_DOM_DELIVERABLE")) winner = f.replace(/\\.md$/, "");
    }
    msgEnd("\`\`\`choice\\n" + winner + "\\n\`\`\`\\n", [{ name: "read", args: { path: "context/candidates/" + winner + ".md" } }]);
  } else if (prompt.includes("INVARIANT editor")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Inv concise rule.\\n");
    msgEnd("<notes>inv rule</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Dom thorough rule.\\n");
    msgEnd("<notes>dom rule</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("COMPOSER")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Merged bloated rule.\\n");
    // Composer cites prior-entry in a kept line, but its merged final1 will hit the budget cap and be discarded!
    msgEnd("<notes>kept -> prior-entry -> merged</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    msgEnd("NO_EXPERIENCE", []);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    if (app.includes("Merged bloated rule")) {
      // final1 hits output budget cap -> triggers F10 fallback
      writeFileSync(join(cwd, "out.txt"), "CAPPED\\n");
      msgEnd("capped", [{ name: "write", args: { path: "out.txt" } }], { input: 30, output: 50000, totalTokens: 50030, cost: { total: 0 } });
    } else if (app.includes("Inv concise rule")) {
      // probe_inv1 has 0 tool errors (would win naive toolErrors sort!) but incomplete deliverable
      writeFileSync(join(cwd, "out.txt"), "PARTIAL_INV_DELIVERABLE\\n");
      msgEnd("inv", [{ name: "write", args: { path: "out.txt" } }]);
    } else if (app.includes("Dom thorough rule")) {
      // probe_dom1 has 2 tool errors yet produces the complete deliverable!
      writeFileSync(join(cwd, "out.txt"), "COMPLETE_DOM_DELIVERABLE\\n");
      toolErr("bash");
      toolErr("bash");
      msgEnd("dom", [{ name: "write", args: { path: "out.txt" } }]);
    } else {
      writeFileSync(join(cwd, "out.txt"), "BASE_DELIVERABLE\\n");
      msgEnd("base", [{ name: "write", args: { path: "out.txt" } }]);
    }
  }
}
if (!isRpc) handle(process.argv[process.argv.length - 1] ?? "");
else {
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const l = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!l) continue;
      const cmd = JSON.parse(l);
      if (cmd.type === "prompt") {
        out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        handle(String(cmd.message ?? ""));
        out({ type: "agent_settled" });
      }
    }
  });
}
`,
	);

	const limiter = new Limiter(() => 4);
	await limiter.start();
	try {
		const job = new Job("c2-f10-blind", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", sandbox: false, workerMaxOutputTokens: 1000, piCommand: [process.execPath, fakePi] },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await job.init();
		const solved = await job.solveTask(
			{
				id: "t-c2-f10",
				kind: "folder",
				fingerprint: () => "t-c2-f10",
				title: "f10 blind test",
				prompt: "Write COMPLETE_DOM_DELIVERABLE to out.txt",
				hiddenMarkers: [],
				hiddenPaths: [],
				prepareWorkspace: async (ws) => {
					mkdirSync(ws, { recursive: true });
					return ws;
				},
				sourceForEditors: async (dst) => {
					mkdirSync(dst, { recursive: true });
				},
				deliverable: async (ws) => (existsSync(join(ws, "out.txt")) ? readFileSync(join(ws, "out.txt"), "utf8") : ""),
				names: async () => [],
			},
			{ write: false },
		);
		assert.equal(solved.finalLabel, "probe_dom1", "F10 with multiple clean probes must use blind selector (picking complete deliverable over fewer-error partial probe)");
		assert.ok(solved.summary.notes.select_k1, "blind selector must run on F10 fallback with multiple clean probes");
		const priorUse = solved.summary.used.find((u) => u.entry === "prior-entry");
		assert.ok(!priorUse || !priorUse.kept, "discarded compose1 citation must NOT mark prior-entry as kept");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("Cycle 2 regression #2: runPiRpc sends wrapUpSteer 2 turns before maxTurns, and blind selector retries empty reply", async () => {
	const root = tmp();
	const fakeSteer = join(root, "fake-wrapup.mjs");
	try {
		const steeredPath = join(root, "steered.txt");
		writeFileSync(
			fakeSteer,
			`import { appendFileSync } from "node:fs";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
let steerCount = 0;
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "steer") {
      steerCount++;
      appendFileSync(${JSON.stringify(steeredPath)}, String(cmd.message) + "\\n");
      out({ id: cmd.id, type: "response", command: "steer", success: true });
      if (steerCount === 1) {
        // Still calls one tool on turn 3 (maxTurns - 1) -> must trigger finalTurnSteer!
        out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 }, content: [{ type: "toolCall", name: "write", arguments: { path: "EXPERIENCE.md" } }] } });
      } else {
        out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30 }, content: [{ type: "text", text: "WRAPPED_UP" }] } });
        out({ type: "agent_settled" });
      }
    } else if (cmd.type === "prompt") {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      // Emit 2 toolUse turns (maxTurns=4 -> turn 2 == maxTurns - 2 triggers wrapUpSteer!)
      out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 }, content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] } });
      out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 }, content: [{ type: "toolCall", name: "read", arguments: { path: "b" } }] } });
      setTimeout(() => {
        if (steerCount < 2) {
          out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30 }, content: [{ type: "text", text: "NO_STEER" }] } });
          out({ type: "agent_settled" });
        }
      }, 300);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
		);
		const res = await runPi({
			agentDir: root,
			cwd: root,
			prompt: "test wrapUpSteer",
			model: "fake/m",
			eventsPath: join(root, "wrap.jsonl"),
			timeoutSec: 15,
			maxTurns: 4,
			wrapUpSteer: "WRAP_UP_NOW",
			finalTurnSteer: "FINAL_NO_TOOLS",
			command: [process.execPath, fakeSteer],
		});
		assert.equal(res.final, "WRAPPED_UP");
		assert.equal(readFileSync(steeredPath, "utf8").trim(), "WRAP_UP_NOW\nFINAL_NO_TOOLS");
		assert.ok(res.loopInterventions?.some((x) => x.includes("wrap-up at turn 2/4")));
		assert.ok(res.loopInterventions?.some((x) => x.includes("final-turn at turn 3/4")));

		// Blind selector retry on empty reply via bestOfN
		const agentDir = join(root, "agent");
		const stateDir = join(agentDir, "pi-autoharness");
		const workDir = join(root, "work");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}\n");
		writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');
		const selTryFile = join(root, "sel-tries.txt");
		const fakeRetry = join(root, "fake-sel-retry.mjs");
		writeFileSync(
			fakeRetry,
			`import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const tryFile = ${JSON.stringify(selTryFile)};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0 } } } });
};
function handle(prompt) {
  if (prompt.includes("context/candidates/")) {
    const n = existsSync(tryFile) ? Number(readFileSync(tryFile, "utf8")) : 0;
    writeFileSync(tryFile, String(n + 1));
    if (n === 0) {
      msgEnd("", []); // First attempt returns empty reply -> selector validator must retry!
      return;
    }
    const dir = join(cwd, "context/candidates");
    let winner = "candidate_A";
    for (const f of readdirSync(dir).sort()) {
      if (readFileSync(join(dir, f), "utf8").includes("WINNER")) winner = f.replace(/\\.md$/, "");
    }
    msgEnd("\`\`\`choice\\n" + winner + "\\n\`\`\`\\n", [{ name: "read", args: { path: "context/candidates/" + winner + ".md" } }]);
  } else {
    const idx = existsSync(join(cwd, ".idx")) ? 2 : 1;
    writeFileSync(join(cwd, "ans.txt"), prompt.includes("BON") ? (process.cwd().includes("try2") ? "WINNER\\n" : "LOSER\\n") : "OK\\n");
    msgEnd("done " + idx, [{ name: "write", args: { path: "ans.txt" } }]);
  }
}
if (!isRpc) handle(process.argv[process.argv.length - 1] ?? "");
else {
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const l = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!l) continue;
      const cmd = JSON.parse(l);
      if (cmd.type === "prompt") {
        out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        handle(String(cmd.message ?? ""));
        out({ type: "agent_settled" });
      }
    }
  });
}
`,
		);
		const limiter = new Limiter(() => 2);
		await limiter.start();
		try {
			const job = new Job("sel-retry", {
				paths: { agentDir, state: stateDir, work: workDir },
				config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", sandbox: false, piCommand: [process.execPath, fakeRetry] },
				worker: "fake/m",
				improver: "fake/m",
				limiter,
				routes: [],
				owned: {},
				log: () => {},
				signal: new AbortController().signal,
			});
			await job.init();
			const res = await job.bestOfN(
				{
					id: "t-sel-retry",
					kind: "folder",
					fingerprint: () => "t-sel-retry",
					title: "sel retry",
					prompt: "BON write WINNER",
					hiddenMarkers: [],
					hiddenPaths: [],
					prepareWorkspace: async (ws) => {
						mkdirSync(ws, { recursive: true });
						return ws;
					},
					sourceForEditors: async (dst) => {
						mkdirSync(dst, { recursive: true });
					},
					deliverable: async (ws) => (existsSync(join(ws, "ans.txt")) ? readFileSync(join(ws, "ans.txt"), "utf8") : ""),
					names: async () => [],
				},
				2,
			);
			assert.equal(readFileSync(selTryFile, "utf8"), "2", "selector must retry once on empty reply");
			assert.equal(readFileSync(join(res.finalWorkspaceDir, "ans.txt"), "utf8"), "WINNER\n");
		} finally {
			await limiter.stop();
		}
	} finally {
		rmrf(root);
	}
});

test("Chained /learn: session records injected library entries and reflector can revise/retire them on bare-vs-injected contrast", async () => {
	const root = tmp();
	try {
		// 1. readSession extracts pi-autoharness-injected custom entries ONLY on the active branch and annotates trajectory.
		const sessPath = join(root, "chained.jsonl");
		const lines = [
			JSON.stringify({ type: "session", version: 3, id: "s-chain", timestamp: "2026-12-31T00:00:00Z", cwd: root }),
			JSON.stringify({ type: "custom", id: "c1", parentId: null, timestamp: "2026-12-31T00:00:01Z", customType: "pi-autoharness-injected", data: { entries: ["prior-lesson"] } }),
			JSON.stringify({ type: "message", id: "m1", parentId: "c1", timestamp: "2026-12-31T00:00:02Z", message: { role: "user", content: [{ type: "text", text: "Fix the parser bug" }] } }),
			// Abandoned branch injecting a different entry must NOT leak into active branch:
			JSON.stringify({ type: "custom", id: "c_dead", parentId: "m1", timestamp: "2026-12-31T00:00:03Z", customType: "pi-autoharness-injected", data: { entries: ["abandoned-lesson"] } }),
			JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-31T00:00:04Z", message: { role: "assistant", provider: "fake", model: "m", content: [{ type: "text", text: "done" }] } }),
		];
		writeFileSync(sessPath, `${lines.join("\n")}\n`);
		const rec = readSession(sessPath);
		assert.deepEqual(rec.injectedEntries, ["prior-lesson"]);
		assert.match(rec.trajectory, /\[INJECTED LIBRARY ENTRIES DURING THIS SESSION: prior-lesson\]/);
		assert.ok(!rec.trajectory.includes("abandoned-lesson"));

		// 2. Reflector mounts sessionInjected entries into context/library_used/ even when candidates didn't copy them,
		//    and applies a revision/retirement written by the reflector!
		const agentDir = join(root, "agent");
		const stateDir = join(agentDir, "pi-autoharness");
		const workDir = join(root, "work");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}\n");
		writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');
		const lib = new Library(join(stateDir, "library"));
		lib.add("prior-lesson", { "APPEND_SYSTEM.md": "Bad prior rule.\n" }, "## Domain\nparser\n## Situation\nParsing.\n## Lessons\n- Old rule.\n", [], "j1", "prior-lesson");

		const fakePi = join(root, "fake-chain.mjs");
		const seenUseFile = join(root, "seen-use.json");
		writeFileSync(
			fakePi,
			`import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0 } } } });
};
function handle(prompt) {
  if (prompt.includes("INVARIANT editor")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Fresh clean rule.\\n");
    msgEnd("<notes>fresh rule</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    msgEnd("<notes>KEEP_BASE</notes>", []);
  } else if (prompt.includes("COMPOSER")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Fresh clean rule.\\n");
    msgEnd("<notes>kept -> inv1</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    const usePath = join(cwd, "context/library_used/prior-lesson/this_task_use.json");
    if (existsSync(usePath)) {
      writeFileSync(${JSON.stringify(seenUseFile)}, readFileSync(usePath, "utf8"));
      writeFileSync(join(cwd, "context/library_used/prior-lesson/EXPERIENCE.md"), "## Domain\\nparser\\n## Status\\nretired: bare ref1 outperformed injected original-session\\n");
    }
    msgEnd("NO_EXPERIENCE", []);
  } else {
    writeFileSync(join(cwd, "out.txt"), "OK\\n");
    msgEnd("done", [{ name: "write", args: { path: "out.txt" } }]);
  }
}
if (!isRpc) handle(process.argv[process.argv.length - 1] ?? "");
else {
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const l = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!l) continue;
      const cmd = JSON.parse(l);
      if (cmd.type === "prompt") {
        out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        handle(String(cmd.message ?? ""));
        out({ type: "agent_settled" });
      }
    }
  });
}
`,
		);
		const limiter = new Limiter(() => 2);
		await limiter.start();
		try {
			const job = new Job("chain-test", {
				paths: { agentDir, state: stateDir, work: workDir },
				config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", sandbox: false, finalSelectAtK1: "off", piCommand: [process.execPath, fakePi] },
				worker: "fake/m",
				improver: "fake/m",
				limiter,
				routes: [],
				owned: {},
				log: () => {},
				signal: new AbortController().signal,
			});
			await job.init();
			const summary = await job.trainTask({
				id: "t-chain",
				kind: "session",
				fingerprint: () => "t-chain",
				title: "chained task",
				prompt: "Fix the parser bug",
				original: rec.trajectory,
				sessionInjected: rec.injectedEntries,
				hiddenMarkers: [],
				prepareWorkspace: async (ws) => {
					mkdirSync(ws, { recursive: true });
					return ws;
				},
				sourceForEditors: async (dst) => {
					mkdirSync(dst, { recursive: true });
				},
				deliverable: async () => "ok",
				names: async () => [],
			});
			const seenUse = JSON.parse(readFileSync(seenUseFile, "utf8")) as { injected_in_original_session?: boolean };
			assert.equal(seenUse.injected_in_original_session, true, "reflector must see injected_in_original_session: true");
			assert.deepEqual(summary.retired, ["prior-lesson"], "reflector must be able to retire a session-injected lesson even when editors didn't reuse it");
			assert.ok(!job.lib.entries().includes("prior-lesson"));
		} finally {
			await limiter.stop();
		}
	} finally {
		rmrf(root);
	}
});

test("runPi token-budget steering triggers wrapUpSteer and finalTurnSteer before maxTotalTokens abort", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-toksteer-"));
	try {
		const steeredPath = join(root, "steered.txt");
		const fakeTok = join(root, "fake-tok.mjs");
		// Use 200k per turn with maxTotalTokens=1_000_000 so wrapUp fires at cum=400k (rem=600k <= 3*200k)
		// and finalTurn fires at cum=800k (rem=200k <= 1.5*200k).
		writeFileSync(
			fakeTok,
			`import { appendFileSync } from "node:fs";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
let steerCount = 0;
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const l = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!l) continue;
    const cmd = JSON.parse(l);
    if (cmd.type === "steer") {
      steerCount++;
      appendFileSync(${JSON.stringify(steeredPath)}, String(cmd.message) + "\\n");
      out({ id: cmd.id, type: "response", command: "steer", success: true });
      if (steerCount === 1) {
        // Turn 3: cum=750k/1000k (rem=250k <= 1.5*350k) -> triggers finalTurnSteer
        out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 349000, output: 1000, totalTokens: 350000 }, content: [{ type: "toolCall", name: "write", arguments: { path: "EXPERIENCE.md" } }] } });
      } else {
        // Turn 4: clean final text reply pushing cum to 1100k -> completes cleanly without abort
        out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 349000, output: 1000, totalTokens: 350000 }, content: [{ type: "text", text: "FINAL_EDITS" }] } });
        out({ type: "agent_settled" });
      }
    } else if (cmd.type === "abort") {
      out({ id: cmd.id, type: "response", command: "abort", success: true });
    } else if (cmd.type === "prompt") {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      // T1: 200k (rem 800k > 600k), T2: 200k (cum 400k, rem 600k <= 600k -> wrapUpSteer!)
      out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 199000, output: 1000, totalTokens: 200000 }, content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] } });
      out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 199000, output: 1000, totalTokens: 200000 }, content: [{ type: "toolCall", name: "read", arguments: { path: "b" } }] } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
		);
		const res = await runPi({
			agentDir: root,
			cwd: root,
			prompt: "test token steer",
			model: "fake/m",
			eventsPath: join(root, "tok.jsonl"),
			timeoutSec: 15,
			maxTurns: 30,
			maxTotalTokens: 1_000_000,
			wrapUpSteer: "TOK_WRAP",
			finalTurnSteer: "TOK_FINAL",
			command: [process.execPath, fakeTok],
		});
		assert.equal(res.final, "FINAL_EDITS");
		assert.equal(res.budgetExceeded, undefined, "clean plain-text completion after finalTurnSteer should not be flagged budgetExceeded");
		assert.equal(readFileSync(steeredPath, "utf8").trim(), "TOK_WRAP\nTOK_FINAL");
		assert.ok(res.loopInterventions?.some((x) => x.includes("wrap-up at tokens 400000/1000000")));
		assert.ok(res.loopInterventions?.some((x) => x.includes("final-turn at tokens")));

		// If the model ignores steering and keeps calling tools past maxTotalTokens, it MUST still hard-abort.
		const fakeRunaway = join(root, "fake-runaway.mjs");
		writeFileSync(
			fakeRunaway,
			`const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const l = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!l) continue;
    const cmd = JSON.parse(l);
    if (cmd.type === "prompt") {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 600000, output: 1000, totalTokens: 601000 }, content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] } });
      out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 600000, output: 1000, totalTokens: 601000 }, content: [{ type: "toolCall", name: "read", arguments: { path: "b" } }] } });
    } else if (cmd.type === "abort") {
      out({ id: cmd.id, type: "response", command: "abort", success: true });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
		);
		const run2 = await runPi({
			agentDir: root,
			cwd: root,
			prompt: "test runaway",
			model: "fake/m",
			eventsPath: join(root, "runaway.jsonl"),
			timeoutSec: 15,
			maxTurns: 30,
			maxTotalTokens: 1_000_000,
			command: [process.execPath, fakeRunaway],
		});
		assert.match(run2.budgetExceeded ?? "", /^maxTotalTokens \(1202000\/1000000\)$/);
	} finally {
		rmrf(root);
	}
});

test("formatRolloutForEditor frames worker trajectories with [WORKER_*] tags, omits [THINKING], and summarizes huge writes", () => {
	const raw = [
		"[TASK]\nImplement a SQL engine in src/engine.ts.",
		`[THINKING]\nNow adjust imports in parser.ts. Let's edit lexer.ts.\n${"x".repeat(600)}`,
		`[ACTION] write ${JSON.stringify({ path: "src/parser.ts", content: "y".repeat(800) })}`,
		"[OBSERVATION] (write)\nSuccessfully wrote to src/parser.ts",
		"[ERROR] (edit)\nFound 2 occurrences of the text in src/engine.ts.",
		"[ASSISTANT]\nDone.",
	].join("\n\n");
	const formatted = formatRolloutForEditor(raw, "ref1");
	assert.ok(formatted.includes("READ-ONLY WORKER ROLLOUT LOG: ref1"));
	assert.ok(formatted.includes("[WORKER_PROMPT]\nImplement a SQL engine"));
	assert.ok(formatted.includes("[WORKER_ACTION] write "));
	assert.ok(formatted.includes("800 chars written; see context/deliverables/*.diff"));
	assert.ok(formatted.includes("[WORKER_OBSERVATION] (write)"));
	assert.ok(formatted.includes("[WORKER_ERROR] (edit)"));
	assert.ok(formatted.includes("[WORKER_ASSISTANT]\nDone."));
	assert.ok(!formatted.includes("\n[ACTION]"), "raw [ACTION] tag must be relabeled to [WORKER_ACTION]");
	assert.ok(!formatted.includes("Now adjust imports in parser.ts"), "first-person worker [THINKING] monologue must be omitted");

	// LoopGuard allowedWritePrefix immediately steers off-target edits outside context/harness/
	const guard = new LoopGuard({ allowedWritePrefix: "context/harness/", commitNudge: { afterCalls: 5 } });
	const bad = guard.observe("edit", { path: "context/source/src/parser.ts" });
	assert.equal(bad.kind, "steer");
	assert.ok(bad.kind === "steer" && bad.message.includes("OUTSIDE context/harness/"));
	assert.equal(guard.stats.hasWritten, false, "off-target write must NOT satisfy harness write check");
	const good = guard.observe("write", { path: "context/harness/APPEND_SYSTEM.md" });
	assert.equal(good.kind, "ok");
	assert.equal(guard.stats.hasWritten, true);
});

test("retrieveForPrompt default minSimilarity (0.12) blocks cross-domain false positives on shared generic terms", () => {
	const root = tmp();
	try {
		const lib = new Library(join(root, "lib"));
		lib.add(
			"go-dag-runner",
			{ "APPEND_SYSTEM.md": "# Go concurrency\n- Run go test -race after each edit.\n" },
			[
				"# EXPERIENCE: Go concurrent DAG runner",
				"## Domain\ngo-concurrency",
				"## Situation\nImplementing a concurrent Go DAG scheduler with goroutines, mutex locks, priority queues, FakeClock, and go test -race verification.",
				"## Lessons\n1. Use go vet and go test -race between edits; avoid time.Sleep in fake-clock tests and verify order and error handling carefully.",
				"## Components\n- APPEND_SYSTEM.md",
			].join("\n\n"),
			[],
			"Go DAG runner",
			"test/m",
		);
		// Cross-domain TypeScript SQL prompt shares generic words ("order", "error", "verify", "tests")
		// but has completely different domain vocabulary -> must NOT trigger Go DAG entry.
		const sqlPrompt =
			"Implement a multi-file in-memory SQL query engine in TypeScript with lexer, parser, SELECT DISTINCT, WHERE three-valued NULL logic, LEFT JOIN, GROUP BY, HAVING, ORDER BY NULLS LAST, and unit tests verifying error handling.";
		const sqlRes = retrieveForPrompt(lib, sqlPrompt, root);
		assert.deepEqual(sqlRes.entries, [], `expected no cross-domain injection for SQL prompt, got ${JSON.stringify(sqlRes.scores)}`);

		// True domain match (Go concurrency + FakeClock + -race) MUST still match!
		const goPrompt =
			"Implement a concurrent race-free Go circuit breaker with mutex state transitions, FakeClock cooldowns, goroutine probe limits, and go test -race unit tests.";
		const goRes = retrieveForPrompt(lib, goPrompt, root);
		assert.deepEqual(goRes.entries, ["go-dag-runner"]);
	} finally {
		rmrf(root);
	}
});

test("validate gives actionable kebab-case rename guidance for underscored skill/prompt/sub_agent names", () => {
	const errs = validate(
		{
			"APPEND_SYSTEM.md": "Use the `typescript_style` skill when editing TypeScript.\n",
			"skills/typescript_style/SKILL.md": "---\nname: typescript_style\ndescription: Style rules\n---\nBody\n",
		},
		{ forbidden: new Set(), existingSkills: new Set(), alwaysOnMax: 4000 },
	);
	assert.ok(
		errs.some((e) => e.includes('invalid skills name "typescript_style"') && e.includes('rename to "typescript-style"')),
		`expected actionable kebab-case error, got: ${JSON.stringify(errs)}`,
	);
});

test("editor retries automatically when a model exits with an empty reply or Harmony raw tool-call glitch", async () => {
	const root = tmp();
	try {
		const agentDir = join(root, "agent");
		const stateDir = join(agentDir, "pi-autoharness");
		const workDir = join(root, "work");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}\n");
		writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');
		const tryFile = join(root, "tries.txt");
		const fakePi = join(root, "fake-harmony-glitch.mjs");
		writeFileSync(
			fakePi,
			`import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const tryFile = ${JSON.stringify(tryFile)};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const l = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!l) continue;
    const cmd = JSON.parse(l);
    if (cmd.type === "prompt") {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      const n = existsSync(tryFile) ? Number(readFileSync(tryFile, "utf8")) : 0;
      writeFileSync(tryFile, String(n + 1));
      if (n === 0) {
        // Attempt 1: Harmony raw tool-call leak inside thinking + empty text reply!
        out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0 } }, content: [{ type: "thinking", thinking: "Read rollout.</assistant to=functions.read<|channel|>commentary<|message|>{}" }] } });
      } else {
        // Attempt 2: writes real harness rule and emits <notes>
        writeFileSync(join(process.cwd(), "context/harness/APPEND_SYSTEM.md"), "- Run tests after each edit.\\n");
        out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0 } }, content: [{ type: "text", text: "<notes>\\nadded test rule -> worker skipped tests\\n</notes>" }] } });
      }
      out({ type: "agent_settled" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
		);
		const limiter = new Limiter(() => 2);
		await limiter.start();
		try {
			const job = new Job("harmony-retry", {
				paths: { agentDir, state: stateDir, work: workDir },
				config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", sandbox: false, allowUnsandboxed: true, piCommand: [process.execPath, fakePi] },
				worker: "fake/m",
				improver: "fake/m",
				limiter,
				routes: [],
				owned: {},
				log: () => {},
				signal: new AbortController().signal,
			});
			await job.init();
			const res = await job.editor("s", "inv1", "Inspect and edit.", async (ctx) => { mkdirSync(ctx, { recursive: true }); }, {}, []);
			assert.equal(readFileSync(tryFile, "utf8"), "2", "editor must retry after empty/Harmony-glitch reply");
			assert.equal(res.fellBack, false);
			assert.ok(res.tree["APPEND_SYSTEM.md"]?.includes("Run tests after each edit"));

			// Also verify zero-tool-call KEEP_BASE ("Without seeing rollouts... KEEP_BASE") triggers a retry!
			writeFileSync(
				fakePi,
				`import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const tryFile = ${JSON.stringify(join(root, "zero-tries.txt"))};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const l = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!l) continue;
    const cmd = JSON.parse(l);
    if (cmd.type === "prompt") {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      const n = existsSync(tryFile) ? Number(readFileSync(tryFile, "utf8")) : 0;
      writeFileSync(tryFile, String(n + 1));
      if (n === 0) {
        // Attempt 1: zero tool calls, blind KEEP_BASE!
        out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0 } }, content: [{ type: "text", text: "<notes>KEEP_BASE -> did not inspect</notes>" }] } });
      } else {
        // Attempt 2: actually reads context/ before deciding
        out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0 } }, content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "context/task.md" } }] } });
        out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0 } }, content: [{ type: "text", text: "<notes>KEEP_BASE -> verified clean after reading rollout</notes>" }] } });
      }
      out({ type: "agent_settled" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
			);
			const res2 = await job.editor("s", "dom1", "Inspect and edit.", async (ctx) => { mkdirSync(ctx, { recursive: true }); }, {}, []);
			assert.equal(readFileSync(join(root, "zero-tries.txt"), "utf8"), "2", "editor must retry when try 1 makes zero tool calls");
			assert.equal(res2.fellBack, false);
		} finally {
			await limiter.stop();
		}
	} finally {
		rmrf(root);
	}
});

test("reflect retries once when candidates exist but attempt 1 returns 0 parsed <edits> rows", async () => {
	const root = tmp();
	try {
		const agentDir = join(root, "agent");
		const stateDir = join(agentDir, "pi-autoharness");
		const workDir = join(root, "work");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}\n");
		writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');
		const reflTries = join(root, "refl-tries.txt");
		const fakePi = join(root, "fake-refl-retry.mjs");
		writeFileSync(
			fakePi,
			`import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const reflTries = ${JSON.stringify(reflTries)};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const emit = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0 } }, content } });
};
function handle(p) {
  if (p.includes("EXPERIENCE REFLECTOR")) {
    const n = existsSync(reflTries) ? Number(readFileSync(reflTries, "utf8")) : 0;
    writeFileSync(reflTries, String(n + 1));
    if (n === 0) {
      // Lazy try 1: outputs <edits>NO_EXPERIENCE</edits> with 0 parsed rows!
      emit("<edits>\\nNO_EXPERIENCE\\n</edits>", [{ name: "read", args: { path: "context/record/task.md" } }]);
    } else {
      // Retry 2: emits valid 5-line <edits> row
      emit("<edits>\\ncomponent: APPEND_SYSTEM.md\\ncandidates: inv1\\nchange: added check rule\\nobserved: probe ran check\\nverdict: helped\\n</edits>\\n\\nNO_EXPERIENCE", [{ name: "read", args: { path: "context/record/adopted/diff.patch" } }]);
    }
  } else if (p.includes("Your scope: the INVARIANT editor")) {
    writeFileSync(join(process.cwd(), "context/harness/APPEND_SYSTEM.md"), "- Always run tests.\\n");
    emit("<notes>added rule</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (p.includes("Your scope: the DOMAIN editor")) {
    emit("<notes>KEEP_BASE -> nothing</notes>", [{ name: "read", args: { path: "context/task.md" } }]);
  } else if (p.includes("Your role: COMPOSER")) {
    writeFileSync(join(process.cwd(), "context/harness/APPEND_SYSTEM.md"), "- Always run tests.\\n");
    emit("<notes>kept -> rule -> probe ran tests</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else {
    writeFileSync(join(process.cwd(), "out.txt"), "ok\\n");
    emit("done", [{ name: "write", args: { path: "out.txt" } }]);
  }
}
if (!process.argv.includes("rpc")) {
  handle(process.argv[process.argv.length - 1] ?? "");
} else {
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const l = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!l) continue;
      const cmd = JSON.parse(l);
      if (cmd.type === "prompt") {
        out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        handle(String(cmd.message ?? ""));
        out({ type: "agent_settled" });
      }
    }
  });
}
`,
		);
		const limiter = new Limiter(() => 2);
		await limiter.start();
		try {
			const job = new Job("refl-retry", {
				paths: { agentDir, state: stateDir, work: workDir },
				config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", sandbox: false, allowUnsandboxed: true, finalSelectAtK1: "off", piCommand: [process.execPath, fakePi] },
				worker: "fake/m",
				improver: "fake/m",
				limiter,
				routes: [],
				owned: {},
				log: () => {},
				signal: new AbortController().signal,
			});
			await job.init();
			await job.trainTask({
				id: "t-refl-retry",
				kind: "folder",
				fingerprint: () => "t-refl-retry",
				title: "refl retry",
				prompt: "Do work",
				hiddenMarkers: [],
				prepareWorkspace: async (ws) => { mkdirSync(ws, { recursive: true }); return ws; },
				sourceForEditors: async (dst) => { mkdirSync(dst, { recursive: true }); },
				deliverable: async () => "ok",
				names: async () => [],
			});
			assert.equal(readFileSync(reflTries, "utf8"), "2", "reflector must retry once when candidates exist but try 1 parsed 0 <edits> rows");
		} finally {
			await limiter.stop();
		}
	} finally {
		rmrf(root);
	}
});

test("parseReflectEdits drops task repo source files and formatPoolSummary exposes bashCalls", () => {
	const raw = `<edits>
component: \`context/harness/APPEND_SYSTEM.md\`
candidates: inv1
change: added test-run rule
observed: probe ran npm test and caught SyntaxError
verdict: helped

component: src/semver.ts
candidates: inv1
change: implemented parser
observed: tests passed
verdict: helped

component: test/resolver.test.ts
candidates: inv1
change: added assertions
observed: passed
verdict: helped

component: skills/semver-rules/SKILL.md
candidates: dom1
change: added skill
observed: read once
verdict: confounded
</edits>`;
	const rows = parseReflectEdits(raw, { surfaceOnly: true });
	assert.deepEqual(
		rows.map((r) => r.component),
		["APPEND_SYSTEM.md", "skills/semver-rules/SKILL.md"],
		"repo source files (src/*, test/*) must never enter EDITS.md",
	);

	const summary = formatPoolSummary(
		[
			{
				label: "ref1",
				diffLines: 120,
				meta: {
					label: "ref1",
					task: "t1",
					model: "m",
					rc: 0,
					secs: 10,
					queueSecs: 0,
					requests: 5,
					cost: 0,
					toolCalls: 16,
					toolErrors: 2,
					tools: { read: 4, write: 6, edit: 6 },
					firstInputTokens: 100,
					inputTokens: 100,
					cacheReadTokens: 0,
					outputTokens: 200,
					totalTokens: 300,
					turns: 17,
					modelErrors: [],
					system: { sections: [], addendum: "", skills: [], chars: 0 },
					skillReads: 0,
					skillScriptRuns: 0,
					touched: [],
					leaks: [],
					extensionErrors: [],
					zeroSettle: false,
					final: "",
				},
			},
		],
		[
			{
				id: "inv1",
				runs: [
					{
						label: "probe_inv1",
						diffLines: 180,
						meta: {
							label: "probe_inv1",
							task: "t1",
							model: "m",
							rc: 0,
							secs: 20,
							queueSecs: 0,
							requests: 10,
							cost: 0,
							toolCalls: 32,
							toolErrors: 7,
							tools: { read: 4, write: 6, edit: 16, bash: 6 },
							firstInputTokens: 100,
							inputTokens: 100,
							cacheReadTokens: 0,
							outputTokens: 400,
							totalTokens: 500,
							turns: 33,
							modelErrors: [],
							system: { sections: [], addendum: "", skills: [], chars: 0 },
							skillReads: 0,
							skillScriptRuns: 0,
							touched: [],
							leaks: [],
							extensionErrors: [],
							zeroSettle: false,
							final: "",
						},
					},
				],
			},
		],
	);
	assert.ok(summary.includes("| bashCalls |"));
	assert.ok(summary.includes("| ref1 | 0 | 17 | 16 | 2 | 200 | 300 | no | 0 | 120 | 0 |"));
	assert.ok(summary.includes("| inv1 (probe) | 0 | 33 | 32 | 7 | 400 | 500 | no | 0 | 180 | 6 |"));
});

test("retrieve ignores ## History cross-domain bloat and does not truncate high-similarity matches before filtering", () => {
	const root = tmp();
	try {
		const lib = new Library(join(root, "lib"));
		// 4 verbose off-domain entries (including one whose ## History mentions TypeScript diff/patch!)
		lib.add(
			"cookie-jar",
			{ "APPEND_SYSTEM.md": "- Check cookie RFC rules.\n" },
			[
				"# EXPERIENCE: HTTP cookie jar",
				"## Domain\nhttp-spec",
				"## Situation\nImplementing an RFC 6265 HTTP cookie jar in Python.",
				"## Lessons\n1. Validate cookie attributes and domain matching strictly.",
				"## Components\n- APPEND_SYSTEM.md",
				"## History\n- diffpatch task: confirmed unified diff patch CLI Node-native TypeScript ESM node:test describe it round-trip reverse.",
			].join("\n\n"),
			[],
			"cookie jar",
			"test/m",
		);
		for (let i = 1; i <= 4; i++) {
			lib.add(
				`verbose-other-${i}`,
				{ "APPEND_SYSTEM.md": `- Generic rule ${i}.\n` },
				[
					`# EXPERIENCE: Other domain ${i}`,
					"## Domain\nother",
					"## Situation\nGeneral multi-file spec verification with tests, errors, files, output, lines, exit codes, and CLI flags.",
					"## Lessons\n1. Check files, lines, errors, tests, output, exit codes, flags, and strict behavior across multiple cases.",
					"## Components\n- APPEND_SYSTEM.md",
				].join("\n\n"),
				[],
				`other ${i}`,
				"test/m",
			);
		}
		// 5th entry: crisp, concise exact match for Node-native TS diff/patch CLI!
		lib.add(
			"ts-diffpatch",
			{ "APPEND_SYSTEM.md": "- Import describe/it from node:test in Node-native TS.\n" },
			[
				"## Domain\nspec-implementation",
				"## Situation\nA request asks for a strict line-based unified diff/patch transformer and CLI in Node-native TypeScript with node:test.",
				"## Lessons\n1. Import describe/it explicitly from node:test and keep ESM imports.",
				"## Components\n- APPEND_SYSTEM.md",
			].join("\n\n"),
			[],
			"diffpatch",
			"test/m",
		);

		const q =
			"Implement a strict GNU unified diff generator and unified patch applier with reverse mode and CLI in Node-native TypeScript tested with node:test.";
		const res = retrieveForPrompt(lib, q, root);
		assert.equal(res.entries[0], "ts-diffpatch", `expected ts-diffpatch ranked #1, got ${JSON.stringify(res.entries)}`);
		assert.ok(!res.entries.includes("cookie-jar"), "cookie-jar must not match via its ## History section");
	} finally {
		rmrf(root);
	}
});
