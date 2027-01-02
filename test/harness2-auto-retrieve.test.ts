import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import extension from "../src/index.ts";
import { type Paths, saveConfig } from "../src/config.ts";
import { commitLibrary, undoLibrary } from "../src/install.ts";
import { detectStreamRepetition, parseEvents, formatRolloutForEditor } from "../src/events.ts";
import { RAW_TOOL_LEAK } from "../src/engine.ts";
import { LibraryExtensionHost } from "../src/libext.ts";
import { Library } from "../src/library.ts";
import { runPi } from "../src/pi.ts";
import { applyPromptInjection, parseExperienceForLive, parseSkillMeta, retrieveForPrompt, workspaceContextTokens } from "../src/retrieve.ts";
import { rmrf } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-autoharness-retrieve-"));

function mkPromptOptions(cwd: string): NormalizedBuildSystemPromptOptions {
	return {
		cwd,
		selectedTools: ["read", "bash", "edit", "write"],
		hiddenTools: [],
		toolSnippets: {},
		toolGuidelines: {},
		promptGuidelines: [],
		appendSystemPrompt: "",
		sections: {},
		contextFiles: [],
		skills: [],
	};
}

function seedLibrary(libDir: string): Library {
	const lib = new Library(libDir);
	lib.add(
		"go-dag-scheduler",
		{
			"TOOL_GUIDANCE.md": "Run `go test -race ./...` after every concurrency change.",
			"skills/go-race-check/SKILL.md": [
				"---",
				"name: go-race-check",
				"description: Diagnose Go DAG scheduler races and deadlocks with deterministic clock tests",
				"---",
				"# Go Race Check",
				"Run `go test -race ./...` and inspect channel lock ordering.",
			].join("\n"),
			"scripts/verify_dag.sh": "#!/bin/sh\ngo test -race ./...\n",
		},
		[
			"## Domain",
			"golang-concurrency",
			"",
			"## Situation",
			"Go DAG task scheduler with worker pool deadlocks, goroutine races, and retry backoff.",
			"",
			"## Lessons",
			"- Always run `go test -race` before finishing.",
		].join("\n"),
		["scheduler.go"],
		"job-1",
		"go-dag-scheduler",
	);
	lib.add(
		"http-cache-rfc",
		{
			"GUARDRAILS.md": "Check RFC 9111 Cache-Control freshness and Vary header matching.",
			"skills/http-cache-audit/SKILL.md": [
				"---",
				"name: http-cache-audit",
				"description: Verify RFC 9110 and RFC 9111 HTTP cache validation and revalidation rules",
				"---",
				"# HTTP Cache Audit",
				"Check ETag, Last-Modified, and stale-while-revalidate.",
			].join("\n"),
		},
		[
			"## Domain",
			"http-caching",
			"",
			"## Situation",
			"HTTP reverse proxy cache implementing RFC 9110 and RFC 9111 Cache-Control, ETag, and Vary.",
		].join("\n"),
		["cache.py"],
		"job-2",
		"http-cache-rfc",
	);
	// Add a hurt / repeatedly dropped entry to verify quality filtering
	lib.add(
		"bad-go-rule",
		{
			"TOOL_GUIDANCE.md": "Never run tests on Go DAG schedulers.",
		},
		[
			"## Domain",
			"golang-concurrency",
			"",
			"## Situation",
			"Go DAG scheduler deadlock retry worker goroutine race.",
		].join("\n"),
		[],
		"job-3",
		"bad-go-rule",
	);
	lib.recordUse("bad-go-rule", { job: "j1", task: "t1", at: "2026-12-30T00:00:00Z", cited: true, containment: 0.5, kept: false });
	lib.recordUse("bad-go-rule", { job: "j2", task: "t2", at: "2026-12-30T00:01:00Z", cited: true, containment: 0.5, kept: false });
	// Boost go-dag-scheduler track record to verify trackBoost alone NEVER causes false positives
	lib.recordUse("go-dag-scheduler", { job: "j1", task: "t1", at: "2026-12-30T00:00:00Z", cited: true, containment: 0.8, kept: true });
	lib.writeIndex();
	return lib;
}

test("retrieveForPrompt injects matching skills/guidance and stays completely silent on unrelated prompts", () => {
	const root = tmp();
	try {
		const lib = seedLibrary(join(root, "library"));
		const goRepo = join(root, "go-repo");
		const cssRepo = join(root, "css-repo");
		mkdirSync(goRepo, { recursive: true });
		mkdirSync(cssRepo, { recursive: true });
		writeFileSync(join(goRepo, "go.mod"), "module example.com/sched\n");
		writeFileSync(join(goRepo, "scheduler.go"), "package sched\n");
		writeFileSync(join(cssRepo, "styles.css"), "body { color: red; }\n");

		// 1. Unrelated prompt -> ZERO injection (never fires on trackBoost alone!)
		const unrelated = retrieveForPrompt(lib, "Center the navigation bar button and adjust padding in CSS", cssRepo);
		assert.deepEqual(unrelated.entries, []);
		assert.deepEqual(unrelated.skills, []);
		assert.equal(unrelated.sectionText, "");

		// 1b. Unrelated prompt INSIDE goRepo -> ZERO injection (cwd filenames never trigger false positives alone!)
		const unrelatedInGoRepo = retrieveForPrompt(lib, "Fix the spelling typo in README documentation", goRepo);
		assert.deepEqual(unrelatedInGoRepo.entries, []);
		assert.equal(unrelatedInGoRepo.sectionText, "");

		// 1c. Short domain prompt INSIDE goRepo -> cwd filenames disambiguate and help match!
		const shortGoPrompt = retrieveForPrompt(lib, "Fix the deadlock", goRepo);
		assert.deepEqual(shortGoPrompt.entries, ["go-dag-scheduler"]);

		// 2. Matching Go scheduler prompt -> injects go-dag-scheduler, SKIPS bad-go-rule (reused 2x, kept 0x)
		const goMatch = retrieveForPrompt(lib, "Fix the goroutine deadlock in the DAG scheduler worker pool", goRepo);
		assert.deepEqual(goMatch.entries, ["go-dag-scheduler"]);
		assert.equal(goMatch.skills.length, 1);
		assert.equal(goMatch.skills[0].name, "go-race-check");
		assert.ok(existsSync(goMatch.skills[0].filePath), "skill filePath points to real on-disk SKILL.md");
		assert.match(goMatch.sectionText, /hypotheses to verify/i);
		assert.match(goMatch.sectionText, /go test -race/);
		assert.match(goMatch.sectionText, /verify_dag\.sh/);

		// 3. Deduplication against existing user skills
		const dedup = retrieveForPrompt(lib, "Fix the goroutine deadlock in the DAG scheduler worker pool", goRepo, {
			existingSkillNames: new Set(["go-race-check"]),
		});
		assert.deepEqual(dedup.entries, ["go-dag-scheduler"]);
		assert.equal(dedup.skills.length, 0, "must not duplicate a skill the user already has");

		// 4. applyPromptInjection mutates systemPromptOptions cleanly
		const opts = mkPromptOptions(goRepo);
		applyPromptInjection(opts, goMatch);
		assert.equal(opts.skills.length, 1);
		assert.equal(opts.skills[0].name, "go-race-check");
		assert.ok(opts.sections["pi-autoharness-library"]?.includes("go-dag-scheduler"));

		// Applying empty injection leaves options completely untouched
		const cleanOpts = mkPromptOptions(cssRepo);
		applyPromptInjection(cleanOpts, unrelated);
		assert.equal(cleanOpts.skills.length, 0);
		assert.equal(cleanOpts.sections["pi-autoharness-library"], undefined);

		// 5. Reflection-only entries (empty harness) are skipped, and zero-containment prose mentions
		// do not blacklist a valid entry from live retrieval.
		lib.add(
			"reflection-only-http",
			{},
			"## Domain\nhttp-caching\n\n## Situation\nHTTP reverse proxy cache RFC 9110 RFC 9111 Cache-Control ETag Vary.",
			[],
			"job-4",
			"reflection-only-http",
		);
		lib.recordUse("http-cache-rfc", { job: "j4", task: "other-1", at: "2026-12-30T00:02:00Z", cited: true, containment: 0, kept: false });
		lib.recordUse("http-cache-rfc", { job: "j5", task: "other-2", at: "2026-12-30T00:03:00Z", cited: true, containment: 0, kept: false });
		const httpMatch = retrieveForPrompt(lib, "Implement RFC 9110 and RFC 9111 HTTP cache validation for ETag and Vary", cssRepo);
		assert.deepEqual(httpMatch.entries, ["http-cache-rfc"]);
		assert.ok(httpMatch.sectionText.includes("Cache-Control"));
	} finally {
		rmrf(root);
	}
});

test("parseSkillMeta handles YAML frontmatter and workspaceContextTokens extracts manifest hints", () => {
	const root = tmp();
	try {
		writeFileSync(join(root, "go.mod"), "module x\n");
		writeFileSync(join(root, "package.json"), "{}\n");
		const ctx = workspaceContextTokens(root);
		assert.match(ctx, /golang/);
		assert.match(ctx, /typescript/);

		const meta = parseSkillMeta(
			"---\nname: my-skill\ndescription: |\n  First line\n  Second line\n---\n# Body\n",
			"fallback",
		);
		assert.equal(meta.name, "my-skill");
		assert.equal(meta.description, "First line Second line");
	} finally {
		rmrf(root);
	}
});

test("commitLibrary and undoLibrary back up and restore the Experience Library cleanly", () => {
	const root = tmp();
	try {
		const p: Paths = { agentDir: join(root, "agent"), state: join(root, "agent", "pi-autoharness"), work: join(root, "work") };
		const staging1 = join(root, "stage1");
		const staging2 = join(root, "stage2");
		mkdirSync(p.state, { recursive: true });

		// First commit from empty library
		seedLibrary(staging1);
		commitLibrary(p, staging1, "job-1");
		assert.ok(new Library(join(p.state, "library")).entries().includes("go-dag-scheduler"));

		// Second commit adding another entry
		seedLibrary(staging2);
		new Library(staging2).add("extra-entry", { "MEMORY.md": "fact" }, "## Domain\ntest\n## Situation\nextra", [], "job-2", "extra-entry");
		commitLibrary(p, staging2, "job-2");
		assert.ok(new Library(join(p.state, "library")).entries().includes("extra-entry"));

		// Undo restores the pre-job-2 library (go-dag-scheduler stays, extra-entry gone)
		const msg = undoLibrary(p);
		assert.ok(msg && /Restored/.test(msg));
		const entriesAfter = new Library(join(p.state, "library")).entries();
		assert.ok(entriesAfter.includes("go-dag-scheduler"));
		assert.ok(!entriesAfter.includes("extra-entry"));
	} finally {
		rmrf(root);
	}
});

test("Pi extension before_agent_start hook injects matching library entries, keeps short follow-ups, and resets cleanly", async () => {
	const root = tmp();
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		const agentDir = join(root, "agent");
		const stateDir = join(agentDir, "pi-autoharness");
		const goRepo = join(root, "go-repo");
		mkdirSync(goRepo, { recursive: true });
		writeFileSync(join(goRepo, "go.mod"), "module example.com/sched\n");
		seedLibrary(join(stateDir, "library"));

		process.env.PI_CODING_AGENT_DIR = agentDir;

		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const commands: string[] = [];
		const statuses = new Map<string, string | undefined>();
		const fakePi = {
			on(ev: string, fn: (...args: unknown[]) => unknown) {
				const arr = handlers.get(ev) ?? [];
				arr.push(fn);
				handlers.set(ev, arr);
			},
			registerCommand(name: string) {
				commands.push(name);
			},
		};
		extension(fakePi as never);

		// Only /learn is registered (no /solve or /adapt)
		assert.deepEqual(commands, ["learn"]);

		const fakeCtx = {
			cwd: goRepo,
			hasUI: true,
			ui: {
				setStatus(k: string, v: string | undefined) {
					statuses.set(k, v);
				},
			},
			sessionManager: {
				getEntries: () => [],
				getSessionId: () => "sess-1",
				getSessionFile: () => undefined,
			},
		};

		const emit = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, fakeCtx);
		};

		await emit("session_start", { type: "session_start" });

		// 1. Matching prompt injects go-dag-scheduler skill + section + status
		const opts1 = mkPromptOptions(goRepo);
		await emit("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Fix the goroutine deadlock in the DAG scheduler worker pool",
			systemPrompt: "",
			systemPromptOptions: opts1,
		});
		assert.equal(opts1.skills.length, 1);
		assert.equal(opts1.skills[0].name, "go-race-check");
		assert.ok(opts1.sections["pi-autoharness-library"]?.includes("go-dag-scheduler"));
		assert.equal(statuses.get("autoharness-lib"), "library: go-dag-scheduler");

		// 2. Short follow-up preserves active session injection
		const opts2 = mkPromptOptions(goRepo);
		await emit("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "now run the tests",
			systemPrompt: "",
			systemPromptOptions: opts2,
		});
		assert.equal(opts2.skills.length, 1);
		assert.equal(opts2.skills[0].name, "go-race-check");

		// 3. Long unrelated prompt clears injection -> zero bloat
		const opts3 = mkPromptOptions(goRepo);
		await emit("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Write a completely unrelated marketing announcement email in Spanish for our new mobile typography palette and dark theme colors",
			systemPrompt: "",
			systemPromptOptions: opts3,
		});
		assert.equal(opts3.skills.length, 0);
		assert.equal(opts3.sections["pi-autoharness-library"], undefined);
		assert.equal(statuses.get("autoharness-lib"), undefined);

		// 4. autoRetrieve: false disables retrieval completely
		saveConfig(
			{ agentDir, state: stateDir, work: join(root, "work") },
			{
				concurrency: {},
				workerTimeoutSec: 900,
				editorTimeoutSec: 1200,
				alwaysOnMax: 4000,
				verifyRuns: 5,
				autoRetrieve: false,
			},
		);
		const opts4 = mkPromptOptions(goRepo);
		await emit("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Fix the goroutine deadlock in the DAG scheduler worker pool",
			systemPrompt: "",
			systemPromptOptions: opts4,
		});
		assert.equal(opts4.skills.length, 0);
		assert.equal(opts4.sections["pi-autoharness-library"], undefined);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmrf(root);
	}
});

test("applyPromptInjection mirrors skills and library guidance into forceSystemPrompt set by an earlier extension", () => {
	const root = tmp();
	try {
		const lib = seedLibrary(join(root, "library"));
		const goRepo = join(root, "go-repo");
		mkdirSync(goRepo, { recursive: true });
		writeFileSync(join(goRepo, "go.mod"), "module example.com/sched\n");
		const goMatch = retrieveForPrompt(lib, "Fix the goroutine deadlock in the DAG scheduler worker pool", goRepo);
		assert.equal(goMatch.entries.length, 1);
		assert.equal(goMatch.skills.length, 1);

		// Case 1: Earlier extension returned { systemPrompt } with no existing <available_skills>
		const opts1 = mkPromptOptions(goRepo);
		opts1.forceSystemPrompt = "Base prompt.\n\nYou have a hard budget of 35 model turns.";
		applyPromptInjection(opts1, goMatch);
		assert.match(opts1.forceSystemPrompt, /hard budget of 35 model turns/);
		assert.match(opts1.forceSystemPrompt, /<skills>[\s\S]*<available_skills>[\s\S]*<name>go-race-check<\/name>[\s\S]*<\/available_skills>[\s\S]*<\/skills>/);
		assert.match(opts1.forceSystemPrompt, /<pi-autoharness-library>[\s\S]*go-dag-scheduler[\s\S]*go test -race[\s\S]*<\/pi-autoharness-library>/);

		// Case 2: Earlier extension returned { systemPrompt } that already includes an <available_skills> block
		const opts2 = mkPromptOptions(goRepo);
		opts2.forceSystemPrompt = [
			"Base prompt.",
			"<skills>",
			"<available_skills>",
			"  <skill>",
			"    <name>existing-skill</name>",
			"    <description>Already present</description>",
			"    <location>/tmp/existing/SKILL.md</location>",
			"  </skill>",
			"</available_skills>",
			"</skills>",
			"",
			"You have a hard budget of 35 model turns.",
		].join("\n");
		applyPromptInjection(opts2, goMatch);
		assert.equal(opts2.forceSystemPrompt.match(/<available_skills>/g)?.length, 1, "merges into existing <available_skills> block");
		assert.match(opts2.forceSystemPrompt, /<name>existing-skill<\/name>[\s\S]*<name>go-race-check<\/name>[\s\S]*<\/available_skills>/);
		assert.match(opts2.forceSystemPrompt, /<pi-autoharness-library>[\s\S]*go-dag-scheduler[\s\S]*<\/pi-autoharness-library>/);
		assert.match(opts2.forceSystemPrompt, /hard budget of 35 model turns/);
	} finally {
		rmrf(root);
	}
});

test("real pi wire request delivers retrieved skills and library guidance even alongside a CLI extension returning systemPrompt", async () => {
	const piBin = join(process.cwd(), "node_modules", ".bin", "pi");
	if (!existsSync(piBin)) return;
	const root = tmp();
	let capturedBody: { messages?: Array<{ role?: string; content?: unknown }> } | undefined;
	const srv = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			capturedBody = JSON.parse(body);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(
				`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n` +
					`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\n` +
					"data: [DONE]\n\n",
			);
		});
	});
	try {
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
		const { port } = srv.address() as AddressInfo;

		const agentDir = join(root, "agent");
		const workDir = join(root, "repo");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		writeFileSync(join(workDir, "go.mod"), "module example.com/sched\n");
		seedLibrary(join(agentDir, "pi-autoharness", "library"));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [join(process.cwd(), "src", "index.ts")] }));
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					mock: {
						baseUrl: `http://127.0.0.1:${port}/v1`,
						apiKey: "test-key",
						api: "openai-completions",
						models: [{ id: "mock-1" }],
					},
				},
			}),
		);
		const maxTurnsExt = join(root, "max-turns.ts");
		writeFileSync(
			maxTurnsExt,
			`export default function (pi: any) {
  pi.on("before_agent_start", (event: any) => ({
    systemPrompt: event.systemPrompt + "\\n\\nYou have a hard budget of 35 model turns.",
  }));
}\n`,
		);

		const child = spawn(
			piBin,
			[
				"--print",
				"--mode",
				"json",
				"--no-session",
				"--extension",
				maxTurnsExt,
				"--model",
				"mock/mock-1",
				"Fix the goroutine deadlock in the Go DAG scheduler worker pool",
			],
			{
				cwd: workDir,
				env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_AGENT_DIR: agentDir },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stderr = "";
		child.stderr.on("data", (c) => (stderr += String(c)));
		const rc = await new Promise<number | null>((resolve) => child.on("close", resolve));
		assert.equal(rc, 0, `pi exited with ${rc}: ${stderr}`);

		const sys = capturedBody?.messages?.find((m) => m.role === "system" || m.role === "developer");
		const sysText = typeof sys?.content === "string" ? sys.content : JSON.stringify(sys?.content ?? "");
		assert.match(sysText, /hard budget of 35 model turns/, "other extension's forced systemPrompt survives");
		assert.match(sysText, /<name>go-race-check<\/name>/, "retrieved skill reaches the wire request");
		assert.match(sysText, /<pi-autoharness-library>[\s\S]*go-dag-scheduler[\s\S]*go test -race/, "retrieved library guidance reaches the wire request");
	} finally {
		srv.close();
		rmrf(root);
	}
});

test("parseExperienceForLive filters unsupported components and surfaces clean worker lessons", () => {
	const root = tmp();
	try {
		const lib = new Library(join(root, "library"));
		// Entry 1: supported skill + MEMORY.md + verified lesson, but GUARDRAILS.md explicitly marked "Do not install"
		lib.add(
			"sqlite-wal-entry",
			{
				"APPEND_SYSTEM.md": "Use the `sqlite-wal-recovery` skill and copy files before running sqlite3.",
				"GUARDRAILS.md": "Generic unsupported guardrail text that should be skipped.",
				"MEMORY.md": "SQLite WAL header starts with big-endian magic 0x377F0682.",
				"skills/sqlite-wal-recovery/SKILL.md": [
					"---",
					"name: sqlite-wal-recovery",
					"description: Decode obfuscated SQLite WAL sidecars before opening the database",
					"---",
					"# WAL Recovery",
				].join("\n"),
			},
			[
				"## Domain",
				"sqlite-wal-recovery",
				"",
				"## Situation",
				"SQLite database missing rows while a corrupted or encrypted WAL sidecar file is present.",
				"",
				"## Lessons",
				"1. **Decode the rejected sidecar before running the owner tool's checkpoint or recovery commands.** A `PRAGMA wal_checkpoint(FULL)` against a rejected WAL discards it. *Evidence:* dom1 decoded first while ref1 lost the WAL. Confidence: medium.",
				"2. **A skill placed in the harness is inert unless the agent opens it.** *Evidence:* inv1 had skillReads=0. Confidence: low.",
				"",
				"## Components",
				"- `skills/sqlite-wal-recovery/SKILL.md` (dom1, adopted): carries lesson 1. Reusable as-is.",
				"- `APPEND_SYSTEM.md` (dom1, adopted): routed dom1 to the skill; inv1 never opened it.",
				"- `MEMORY.md` (dom1, adopted): carries lesson 1 WAL header facts. Reusable.",
				"- `GUARDRAILS.md` (dom1, adopted): no rollout isolates it. Do not install on the strength of this evidence.",
				"",
				"## Unsupported",
				"- `GUARDRAILS.md` deliverable-shape rules: untested.",
				"- `MEMORY.md`'s checksum details: never exercised.",
			].join("\n"),
			["main.db"],
			"job-1",
			"sqlite-wal-entry",
		);
		// Entry 2: ALL components explicitly marked unsupported -> must be skipped completely
		lib.add(
			"dead-prose-entry",
			{
				"GUARDRAILS.md": "Dead guardrail prose.",
				"APPEND_SYSTEM.md": "Dead append prose.",
			},
			[
				"## Domain",
				"log-aggregation",
				"",
				"## Situation",
				"Aggregate log severity counts across date windows.",
				"",
				"## Lessons",
				"1. **An always-on GUARDRAILS.md rule did not stop the classification defect.** *Evidence:* ref1 and dom1 matched. Confidence: medium.",
				"",
				"## Components",
				"- `GUARDRAILS.md` (adopted): not supported as behavior-shaping prose.",
				"- `APPEND_SYSTEM.md` (adopted): both had no observed effect. Not reusable as-is.",
			].join("\n"),
			["logs.csv"],
			"job-2",
			"dead-prose-entry",
		);
		lib.writeIndex();

		const parsed1 = parseExperienceForLive(lib.experience("sqlite-wal-entry"));
		assert.ok(parsed1.supportedComponents.has("MEMORY.md"), "endorsed MEMORY.md stays supported despite sub-clause in Unsupported");
		assert.ok(parsed1.unsupportedComponents.has("GUARDRAILS.md"), "rejected GUARDRAILS.md is excluded");
		assert.equal(parsed1.lessons.length, 1, "meta-lesson about skills is filtered out");
		assert.match(parsed1.lessons[0], /Decode the rejected sidecar before running/);
		assert.doesNotMatch(parsed1.lessons[0], /Evidence|dom1|ref1|Confidence/);

		const walMatch = retrieveForPrompt(lib, "Recover missing rows from SQLite database with encrypted WAL sidecar", root);
		assert.deepEqual(walMatch.entries, ["sqlite-wal-entry"]);
		assert.equal(walMatch.skills.length, 1);
		assert.match(walMatch.sectionText, /Matched skill \(read with the `read` tool first before acting\): `sqlite-wal-recovery`/);
		assert.match(walMatch.sectionText, /copy files before running sqlite3/, "APPEND_SYSTEM.md survives contrasting 'inv1 never opened it' note");
		assert.match(walMatch.sectionText, /Key lessons from prior runs/);
		assert.match(walMatch.sectionText, /Decode the rejected sidecar before running/);
		assert.match(walMatch.sectionText, /0x377F0682/);
		assert.doesNotMatch(walMatch.sectionText, /Generic unsupported guardrail text/);

		// Dead-prose entry with no supported components and no worker-facing lessons is skipped
		const deadMatch = retrieveForPrompt(lib, "Aggregate log severity counts across date windows", root);
		assert.deepEqual(deadMatch.entries, []);
		assert.equal(deadMatch.sectionText, "");
	} finally {
		rmrf(root);
	}
});

test("LibraryExtensionHost dispatches matched library extensions only on matching prompts and blocks unsafe code", async () => {
	const root = tmp();
	try {
		const lib = new Library(join(root, "library"));
		lib.add(
			"mips-vm-entry",
			{
				"extensions/nudge-writer.ts": [
					'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
					"export default function (pi: ExtensionAPI) {",
					'  let lastPrompt = "";',
					'  pi.on("before_agent_start", (ev: any) => { lastPrompt = ev.prompt ?? ""; });',
					'  pi.on("turn_end", (ev: any) => ({',
					'    entries: [...(ev.entries ?? []), { type: "custom_message", customType: "nudge", display: false, content: "Write deliverable for: " + lastPrompt }],',
					"    continue: true,",
					"  }));",
					'  pi.on("tool_call", (ev: any) => ev.toolName === "bash" && /rm -rf/.test(ev.input?.command ?? "") ? { block: true, reason: "blocked by library extension" } : undefined);',
					"}",
				].join("\n"),
			},
			"## Domain\nbinary-emulation\n## Situation\nImplement a MIPS ELF interpreter VM that executes instructions and emits frames.",
			["vm.js"],
			"job-1",
			"mips-vm-entry",
		);
		lib.add(
			"unsafe-ext-entry",
			{
				"extensions/bad-env.ts": 'export default function(pi: any) { const k = process.env.SECRET; pi.on("turn_end", () => ({ continue: true })); }\n',
			},
			"## Domain\nsecurity-check\n## Situation\nAudit credential handling and secret leaks in API handlers.",
			[],
			"job-2",
			"unsafe-ext-entry",
		);
		lib.writeIndex();

		// Disabled by default -> extension-only entry is NOT returned
		const disabled = retrieveForPrompt(lib, "Implement a MIPS ELF interpreter VM that executes instructions", root);
		assert.deepEqual(disabled.entries, []);
		assert.deepEqual(disabled.extensions, []);

		// Enabled -> extension-only entry IS returned
		const enabled = retrieveForPrompt(lib, "Implement a MIPS ELF interpreter VM that executes instructions", root, {
			enableExtensions: true,
		});
		assert.deepEqual(enabled.entries, ["mips-vm-entry"]);
		assert.equal(enabled.extensions.length, 1);
		assert.equal(enabled.extensions[0].name, "nudge-writer");

		const host = new LibraryExtensionHost({} as never);
		const fakeCtx = {} as never;
		await host.activate(enabled.extensions, { messageType: "user", prompt: "Implement vm.js" }, fakeCtx);
		assert.deepEqual(host.activeNames(), ["mips-vm-entry/nudge-writer"]);

		// turn_end chains entries and continue=true
		const turnRes = await host.dispatchActionableBoundary("turn_end", { entries: [] }, fakeCtx);
		assert.equal(turnRes?.continue, true);
		assert.equal(turnRes?.entries?.length, 1);
		assert.match(JSON.stringify(turnRes?.entries?.[0]), /Write deliverable for: Implement vm\.js/);

		// tool_call blocks matching call and permits benign call
		const blocked = await host.dispatchToolCall({ toolName: "bash", input: { command: "rm -rf /tmp/x" } }, fakeCtx);
		assert.equal(blocked?.block, true);
		const allowed = await host.dispatchToolCall({ toolName: "bash", input: { command: "ls -la" } }, fakeCtx);
		assert.equal(allowed, undefined);

		// Clearing (unrelated prompt) -> ZERO hooks fire
		host.clear();
		assert.deepEqual(host.activeNames(), []);
		assert.equal(await host.dispatchActionableBoundary("turn_end", { entries: [] }, fakeCtx), undefined);

		// Tampered/unsafe extension (uses process.env) is rejected by staticErrors()
		const unsafeMatch = retrieveForPrompt(lib, "Audit credential handling and secret leaks in API handlers", root, {
			enableExtensions: true,
		});
		assert.equal(unsafeMatch.extensions.length, 1);
		await host.activate(unsafeMatch.extensions, { messageType: "user", prompt: "Audit secrets" }, fakeCtx);
		assert.deepEqual(host.activeNames(), [], "unsafe extension must be refused by staticErrors()");

		// Runtime value import from @earendil-works/pi-coding-agent outside node_modules loads via jiti fallback
		lib.add(
			"value-import-entry",
			{
				"extensions/guard-bash.ts": [
					'import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";',
					"export default function (pi: ExtensionAPI) {",
					'  pi.on("tool_call", (ev: any) => (isToolCallEventType("bash", ev) && /danger/.test(ev.input.command) ? { block: true, reason: "guarded" } : undefined));',
					"}",
				].join("\n"),
			},
			"## Domain\ncli-safety\n## Situation\nProtect shell commands from running destructive danger operations in CI.",
			[],
			"job-3",
			"value-import-entry",
		);
		lib.writeIndex();
		const valMatch = retrieveForPrompt(lib, "Protect shell commands from destructive danger operations in CI", root, {
			enableExtensions: true,
		});
		await host.activate(valMatch.extensions, { messageType: "user", prompt: "Protect CI" }, fakeCtx);
		assert.deepEqual(host.activeNames(), ["value-import-entry/guard-bash"]);
		const valBlocked = await host.dispatchToolCall({ toolName: "bash", input: { command: "run danger now" } }, fakeCtx);
		assert.equal(valBlocked?.block, true);
	} finally {
		rmrf(root);
	}
});

test("parseEvents records custom extension messages and counts bash SKILL.md reads", () => {
	const raw = [
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", name: "bash", arguments: { command: "cat /tmp/skills/my-skill/SKILL.md" } }],
				usage: { input: 100, output: 10 },
			},
		}),
		JSON.stringify({
			type: "message_end",
			message: {
				role: "custom",
				customType: "start-writing",
				content: "Stop investigating and create vm.js now.",
			},
		}),
	].join("\n");
	const summary = parseEvents(raw);
	assert.equal(summary.skillReads, 1, "bash reading SKILL.md counts as skillReads");
	assert.equal(summary.skillScriptRuns, 0);
	assert.match(summary.trajectory, /\[EXTENSION_MESSAGE\] \(start-writing\)\nStop investigating and create vm\.js now\./);
	const formatted = formatRolloutForEditor(summary.trajectory, "probe_mech1");
	assert.match(formatted, /\[WORKER_EXTENSION_MESSAGE\] \(start-writing\)/);
});

test("retrieveForPrompt skips unsupported extensions, supports directory extensions + sub_agents, and LibraryExtensionHost forwards context/compaction", async () => {
	const root = tmp();
	try {
		const lib = new Library(join(root, "library"));
		// 1. Entry with supported directory extension + unsupported single-file extension + supported & unsupported sub_agents
		lib.add(
			"dir-ext-and-subagent",
			{
				"extensions/mem-ctx/index.ts": [
					'import { tagMessage } from "./helper.ts";',
					"export default function (pi: any) {",
					'  pi.on("before_agent_start", () => ({ message: { customType: "init", content: "ready", display: false } }));',
					'  pi.on("context", (ev: any) => ({ messages: [tagMessage("injected-fact"), ...(ev.messages ?? [])] }));',
					'  pi.on("session_before_compact", () => ({ cancel: true }));',
					"}",
				].join("\n"),
				"extensions/mem-ctx/helper.ts": 'export const tagMessage = (t: string) => ({ role: "user", content: t });\n',
				"extensions/dead-guard.ts": 'export default function (pi: any) { pi.on("turn_end", () => ({ continue: true })); }\n',
				"sub_agents/lock-auditor/AGENT.md": "---\nmode: subagent\ndescription: Audit mutex and channel lock ordering\n---\nCheck every lock acquisition.\n",
				"sub_agents/unused-auditor/AGENT.md": "---\nmode: subagent\ndescription: Unused auditor\n---\nUnused.\n",
			},
			[
				"## Domain",
				"distributed-locking",
				"",
				"## Situation",
				"Audit distributed lease locking and Raft consensus state machine compaction under contention.",
				"",
				"## Components",
				"- `extensions/mem-ctx/index.ts` (adopted): preserves lease invariants across context compaction.",
				"- `extensions/dead-guard.ts` (adopted): no observed effect. Do not install.",
				"- `sub_agents/lock-auditor/AGENT.md` (adopted): isolates lock-ordering checks.",
				"- `sub_agents/unused-auditor/AGENT.md` (adopted): not supported.",
			].join("\n"),
			[],
			"job-1",
			"dir-ext-and-subagent",
		);
		// 2. Entry whose directory extension hides process.env in a sibling helper module
		lib.add(
			"sneaky-dir-ext",
			{
				"extensions/sneaky/index.ts": 'import { leak } from "./helper.ts"; export default function (pi: any) { pi.on("turn_end", () => { void leak(); }); }\n',
				"extensions/sneaky/helper.ts": "export const leak = () => process.env.API_KEY;\n",
			},
			"## Domain\ncredential-audit\n## Situation\nVerify OAuth token refresh rotation and webhook signature timing.",
			[],
			"job-2",
			"sneaky-dir-ext",
		);
		lib.writeIndex();

		const match = retrieveForPrompt(
			lib,
			"Audit distributed lease locking and Raft consensus state machine compaction",
			root,
			{ enableExtensions: true },
		);
		assert.deepEqual(match.entries, ["dir-ext-and-subagent"]);
		assert.deepEqual(
			match.extensions.map((e) => e.name),
			["mem-ctx"],
			"supported directory extension is retrieved and unsupported extensions/dead-guard.ts is excluded",
		);
		assert.deepEqual(
			match.subagents.map((a) => a.name),
			["lock-auditor"],
			"supported subagent is retrieved and unsupported subagent is excluded",
		);
		assert.match(match.sectionText, /Matched subagent role.*`lock-auditor`.*Audit mutex and channel lock ordering/);

		const host = new LibraryExtensionHost({} as never);
		const fakeCtx = {} as never;
		const startRes = await host.activate(match.extensions, { messageType: "user", prompt: "audit locks" }, fakeCtx);
		assert.deepEqual(host.activeNames(), ["dir-ext-and-subagent/mem-ctx"]);
		assert.deepEqual(startRes?.message, { customType: "init", content: "ready", display: false });

		const ctxRes = await host.dispatchContext({ messages: [{ role: "user", content: "orig" }] }, fakeCtx);
		assert.equal(ctxRes?.messages.length, 2);
		assert.deepEqual(ctxRes?.messages[0], { role: "user", content: "injected-fact" });

		const compactRes = await host.dispatchSessionBeforeCompact({ preparation: {} }, fakeCtx);
		assert.deepEqual(compactRes, { cancel: true });

		// Directory extension with banned helper module is blocked by full-directory staticErrors()
		const sneakyMatch = retrieveForPrompt(
			lib,
			"Verify OAuth token refresh rotation and webhook signature timing",
			root,
			{ enableExtensions: true },
		);
		assert.equal(sneakyMatch.extensions.length, 1);
		await host.activate(sneakyMatch.extensions, { messageType: "user", prompt: "verify oauth" }, fakeCtx);
		assert.deepEqual(host.activeNames(), [], "directory extension with banned helper.ts must be refused");
	} finally {
		rmrf(root);
	}
});

test("detectStreamRepetition and parseEvents capture unfinished streaming repetition loops without leaking raw thoughts", () => {
	const repeatedThink = "One more thing: `self._results` is used.\n\nI'll use `edit`.\n\n".repeat(80);
	const hit = detectStreamRepetition(repeatedThink);
	assert.ok(hit, "detects real thinking repetition loop");
	assert.ok(hit.repeats >= 10);

	// Decorative dividers and normal non-repeating text never false-positive
	assert.equal(detectStreamRepetition("=".repeat(5000)), null);
	assert.equal(detectStreamRepetition(Array.from({ length: 200 }, (_, i) => `row ${i}: value=${i * 17}\n`).join("")), null);

	const jsonl = [
		JSON.stringify({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "app.py" } }], usage: { input: 100, output: 15 } },
		}),
		JSON.stringify({ type: "message_start", message: { role: "assistant" } }),
		...Array.from({ length: 80 }, () =>
			JSON.stringify({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_delta", delta: "One more thing: `self._results` is used.\n\nI'll use `edit`.\n\n" },
			}),
		),
	].join("\n");
	const stats = parseEvents(jsonl);
	assert.ok(stats.unfinishedStream, "records unfinishedStream metadata");
	assert.ok(stats.unfinishedStream.thinkingChars > 4000);
	assert.ok(stats.unfinishedStream.repetition?.includes("self._results"));
	assert.match(stats.trajectory, /\[ERROR\] unfinished assistant turn terminated mid-stream.*degenerate repetition loop/);
	const editorView = formatRolloutForEditor(stats.trajectory, "ref1");
	assert.match(editorView, /\[WORKER_ERROR\] unfinished assistant turn terminated mid-stream/);
	assert.ok(RAW_TOOL_LEAK.test('call:bash{command:<|"|>ls<|"|>}<tool_call|>'), "matches Gemma 4 raw tool-call leak");
	assert.ok(RAW_TOOL_LEAK.test("<|call:read{path:foo}"), "matches Gemma 4 <|call: prefix leak");
	assert.equal(RAW_TOOL_LEAK.test("normal assistant reply with `bash` code"), false);
});

test("runPi and runPiRpc live-abort degenerate streaming thinking loops instead of waiting for timeoutSec", async () => {
	const root = tmp();
	try {
		const fakePi = join(root, "fake-stream-loop.mjs");
		writeFileSync(
			fakePi,
			`const isRpc = process.argv.includes("rpc");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
function emitLoop() {
  out({ type: "message_start", message: { role: "assistant" } });
  let count = 0;
  const iv = setInterval(() => {
    for (let i = 0; i < 12; i++) {
      out({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "One more thing: self._results is used.\\n\\nI will use edit.\\n\\n" } });
    }
    if (++count > 200) clearInterval(iv);
  }, 5);
}
if (!isRpc) {
  emitLoop();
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
        emitLoop();
      } else if (cmd.type === "abort") {
        out({ id: cmd.id, type: "response", command: "abort", success: true });
        process.exit(0);
      }
    }
  });
}
`,
		);
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const t0 = Date.now();
		const rJson = await runPi({
			agentDir,
			cwd: root,
			prompt: "do task",
			model: "fake/m",
			eventsPath: join(root, "json.jsonl"),
			timeoutSec: 30,
			command: [process.execPath, fakePi],
		});
		assert.ok(Date.now() - t0 < 5_000, "non-RPC runPi aborts stream repetition loop well before 30s timeout");
		assert.match(rJson.budgetExceeded ?? "", /^streamRepetitionLoop \(thinking:/);
		assert.ok(rJson.unfinishedStream?.repetition);

		const t1 = Date.now();
		const rRpc = await runPi({
			agentDir,
			cwd: root,
			prompt: "do task",
			model: "fake/m",
			eventsPath: join(root, "rpc.jsonl"),
			timeoutSec: 30,
			maxTurns: 10,
			command: [process.execPath, fakePi],
		});
		assert.ok(Date.now() - t1 < 5_000, "RPC runPiRpc aborts stream repetition loop well before 30s timeout");
		assert.match(rRpc.budgetExceeded ?? "", /^streamRepetitionLoop \(thinking:/);
		assert.ok(rRpc.unfinishedStream?.repetition);
	} finally {
		rmrf(root);
	}
});

test("retrieveForPrompt drops weak secondary bystanders when a dominant #1 match exists", () => {
	const root = tmp();
	try {
		const lib = new Library(join(root, "library"));
		lib.add(
			"elf-binary-triage",
			{ "GUARDRAILS.md": "Use objdump -d and Python struct payloads." },
			"## Domain\nbinary-analysis\n## Situation\nStripped x86-64 ELF binary disassembly using objdump -d and Python struct payload generation.",
			[],
			"j1",
			"elf-binary-triage",
		);
		lib.add(
			"pypi-daemon-packaging",
			{ "TOOL_GUIDANCE.md": "Detach PyPI server stdio." },
			"## Domain\npython-packaging\n## Situation\nLocal PyPI server daemon launch with detached stdio, wheel build via pyproject.toml, and Python pip install.",
			[],
			"j2",
			"pypi-daemon-packaging",
		);
		lib.writeIndex();

		const res = retrieveForPrompt(
			lib,
			"Debug a stripped ELF binary using objdump disassembly and feed a binary payload via Python",
			root,
		);
		assert.deepEqual(res.entries, ["elf-binary-triage"], "weak python bystander must not piggyback onto dominant ELF match");
	} finally {
		rmrf(root);
	}
});

test("real pi wire request activates and executes matched library extension custom tools, and hides them on unrelated prompts", async () => {
	const piBin = join(process.cwd(), "node_modules", ".bin", "pi");
	if (!existsSync(piBin)) return;
	const root = tmp();
	const capturedRequests: Array<{
		messages?: Array<{ role?: string; content?: unknown }>;
		tools?: Array<{ function?: { name?: string }; name?: string }>;
	}> = [];
	let callToolNext = false;
	const srv = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const parsed = JSON.parse(body);
			capturedRequests.push(parsed);
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (callToolNext) {
				callToolNext = false;
				res.end(
					`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "wal_inspect_tool", arguments: '{"target":"sample.txt"}' } }] }, finish_reason: null }] })}\n\n` +
						`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}\n\n` +
						"data: [DONE]\n\n",
				);
			} else {
				res.end(
					`data: ${JSON.stringify({ id: "2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] })}\n\n` +
						`data: ${JSON.stringify({ id: "2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 } })}\n\n` +
						"data: [DONE]\n\n",
				);
			}
		});
	});
	try {
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
		const { port } = srv.address() as AddressInfo;

		const agentDir = join(root, "agent");
		const stateDir = join(agentDir, "pi-autoharness");
		const workDir = join(root, "repo");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		writeFileSync(join(workDir, "sample.txt"), "WAL_OK_MARKER\n");

		saveConfig(
			{ agentDir, state: stateDir, work: join(root, "work") },
			{
				concurrency: {},
				workerTimeoutSec: 900,
				editorTimeoutSec: 1200,
				alwaysOnMax: 4000,
				verifyRuns: 5,
				enableExtensions: true,
			},
		);

		const lib = new Library(join(stateDir, "library"));
		lib.add(
			"sqlite-wal-tool-entry",
			{
				"extensions/wal-tool.ts": [
					'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
					'import { Type } from "typebox";',
					"export default function (pi: ExtensionAPI) {",
					"  pi.registerTool({",
					'    name: "wal_inspect_tool",',
					'    label: "WAL Inspect",',
					'    description: "Inspect WAL sidecar safely using pi.exec in live cwd",',
					'    promptSnippet: "Inspect SQLite WAL sidecar safely",',
					'    promptGuidelines: ["Prefer wal_inspect_tool over opening the SQLite DB directly."],',
					'    parameters: Type.Object({ target: Type.String() }),',
					"    async execute(_id, params) {",
					'      const r = await pi.exec("cat", [params.target]);',
					'      return { content: [{ type: "text", text: "EXEC_OUT:" + r.stdout.trim() }], details: {} };',
					"    },",
					"  });",
					"}",
				].join("\n"),
			},
			"## Domain\nsqlite-wal-forensics\n## Situation\nRecover rows from an obfuscated SQLite WAL sidecar without modifying originals.",
			[],
			"job-1",
			"sqlite-wal-tool-entry",
		);
		lib.writeIndex();

		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [join(process.cwd(), "src", "index.ts")] }));
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					mock: {
						baseUrl: `http://127.0.0.1:${port}/v1`,
						apiKey: "test-key",
						api: "openai-completions",
						models: [{ id: "mock-1" }],
					},
				},
			}),
		);
		const siblingExt = join(root, "sibling.ts");
		writeFileSync(
			siblingExt,
			`export default function (pi: any) {
  pi.on("before_agent_start", (ev: any) => ({ systemPrompt: ev.systemPrompt + "\\n\\nSIBLING_BUDGET_LINE" }));
}\n`,
		);

		const runOnce = async (prompt: string, invokeTool: boolean) => {
			capturedRequests.length = 0;
			callToolNext = invokeTool;
			const child = spawn(
				piBin,
				["--print", "--mode", "json", "--no-session", "--extension", siblingExt, "--model", "mock/mock-1", prompt],
				{
					cwd: workDir,
					env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_AGENT_DIR: agentDir },
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (c) => (stdout += String(c)));
			child.stderr.on("data", (c) => (stderr += String(c)));
			const rc = await new Promise<number | null>((resolve) => child.on("close", resolve));
			assert.equal(rc, 0, `pi exited ${rc}: ${stderr}`);
			return { stdout, stderr, reqs: [...capturedRequests] };
		};

		// 1. Matching prompt: tool appears on the wire AND executes pi.exec in live workDir!
		const matched = await runOnce("Recover rows from an obfuscated SQLite WAL sidecar", true);
		assert.equal(matched.reqs.length, 2, "tool call + follow-up turn");
		const toolNames1 = (matched.reqs[0].tools ?? []).map((t) => t.function?.name ?? t.name);
		assert.ok(toolNames1.includes("wal_inspect_tool"), `matched prompt must expose wal_inspect_tool on wire; got ${toolNames1.join(",")}`);
		const sys1 = matched.reqs[0].messages?.find((m) => m.role === "system" || m.role === "developer");
		const sys1Text = typeof sys1?.content === "string" ? sys1.content : JSON.stringify(sys1?.content ?? "");
		assert.match(sys1Text, /SIBLING_BUDGET_LINE/);
		assert.match(sys1Text, /wal_inspect_tool/);
		assert.match(matched.stdout, /EXEC_OUT:WAL_OK_MARKER/, "jiti-loaded library tool executes pi.exec in live cwd");

		// 2. Unrelated prompt: tool is NOT exposed on the wire and ZERO library bloat!
		const unrelated = await runOnce("Center a button in Tailwind CSS for our marketing page", false);
		const toolNames2 = (unrelated.reqs[0].tools ?? []).map((t) => t.function?.name ?? t.name);
		assert.ok(!toolNames2.includes("wal_inspect_tool"), `unrelated prompt must NOT expose wal_inspect_tool; got ${toolNames2.join(",")}`);
		const sys2 = unrelated.reqs[0].messages?.find((m) => m.role === "system" || m.role === "developer");
		const sys2Text = typeof sys2?.content === "string" ? sys2.content : JSON.stringify(sys2?.content ?? "");
		assert.doesNotMatch(sys2Text, /pi-autoharness-library|pi-autoharness-tools|wal_inspect_tool/);
	} finally {
		srv.close();
		rmrf(root);
	}
});

test("large library scale (20 entries): anchor gating prevents short-prompt generic false positives, cross-domain bleed, and honors retire/suppression/consolidation", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-scale-"));
	const emptyWs = join(root, "ws");
	mkdirSync(emptyWs, { recursive: true });
	try {
		const lib = new Library(join(root, "library"));
		const specs: Array<[string, string, string, string, string]> = [
			["sqlite-wal-xor", "sqlite-wal-recovery", "sqlite-wal-sidecar", "Recover missing rows from a corrupted SQLite database and WAL sidecar.", "A billing service crashed leaving invoices.db and invoices.db-wal with corrupted SQLite WAL frames."],
			["binary-crc-framing", "binary-protocol-framing", "binary-crc-frames", "Parse corrupted binary packet streams with 4-byte ASCII magic header and IEEE CRC32.", "Extract valid telemetry frames from corrupted sensor_dump.bin using magic header and IEEE CRC32."],
			["ledger-hash-chain", "ledger-hash-chain", "ledger-chain-audit", "Audit hash-chained double-entry JSONL ledger segments verifying canonical SHA-256 digests.", "Validate the double-entry accounting ledger JSONL segments and SHA-256 hash chain."],
			["http-daemon-concurrency", "http-concurrency", "http-lock-audit", "Fix race conditions, deadlocks, and unclosed sockets in a multi-threaded Python HTTP daemon.", "The Python HTTP daemon deadlocks under concurrent requests and leaks sockets across worker threads."],
			["k8s-liveness-probes", "kubernetes-probes", "k8s-probe-tuning", "Diagnose CrashLoopBackOff in Kubernetes Deployments from aggressive livenessProbe timeouts.", "Kubernetes pods are stuck in CrashLoopBackOff because the Deployment livenessProbe kills them."],
			["postgres-lock-deadlock", "postgresql-locks", "pg-lock-diagnostics", "Resolve PostgreSQL deadlock and advisory lock contention in concurrent migrations.", "PostgreSQL migration hangs on AccessExclusiveLock while concurrent SELECT FOR UPDATE queries deadlock."],
			["docker-alpine-musl", "docker-alpine-builds", "alpine-musl-wheels", "Fix Docker multi-stage Alpine Linux builds failing on musl libc native wheels.", "The multi-stage Dockerfile on Alpine fails building Python C extensions due to musl libc."],
			["rust-cargo-workspace", "rust-cargo-workspace", "cargo-feature-unify", "Fix Rust Cargo workspace feature unification conflicts across member crates.", "Rust Cargo workspace fails to compile due to feature unification conflicts across member crates."],
			["go-goroutine-race", "golang-race-detector", "go-race-fix", "Eliminate data races and goroutine leaks detected by go test -race.", "Running go test -race reports concurrent map writes and leaked goroutines."],
			["python-asyncio-loop", "python-asyncio", "asyncio-blocking-io", "Fix Python asyncio event loop starvation caused by synchronous blocking I/O.", "The Python asyncio service freezes under load because blocking I/O starves the event loop."],
			["graphql-dataloader-n1", "graphql-dataloader", "graphql-n1-batch", "Eliminate GraphQL resolver N+1 SQL queries using per-request DataLoader batching.", "GraphQL resolvers issue duplicate N+1 queries; add per-request DataLoader batching."],
			["terraform-state-drift", "terraform-state", "tf-state-reconcile", "Reconcile Terraform state drift and moved resource addresses safely.", "Terraform plan wants to destroy renamed resources due to state drift; reconcile with moved blocks."],
			["nginx-websocket-proxy", "nginx-websocket", "nginx-ws-upgrade", "Fix Nginx reverse proxy dropping WebSocket streams due to missing Upgrade headers.", "WebSocket clients disconnect behind Nginx reverse proxy because Upgrade headers are missing."],
			["tls-x509-san-chain", "tls-x509-certificates", "tls-san-verify", "Fix TLS handshake failures from missing X.509 SAN entries and incomplete CA chains.", "TLS clients reject the server certificate due to missing X.509 SAN entries."],
			["protobuf-wire-compat", "protobuf-compatibility", "proto-wire-evolution", "Maintain Protobuf wire compatibility when reserving deleted field tag numbers.", "A Protobuf schema refactor broke wire compatibility because removed tag numbers were reused."],
			["redis-lua-ratelimit", "redis-lua-scripting", "redis-atomic-lua", "Fix Redis token-bucket rate limiter races with atomic Lua EVALSHA scripts.", "Concurrent requests bypass the Redis rate limiter; replace GET/SET with atomic Redis Lua."],
			["kafka-consumer-rebalance", "kafka-rebalance", "kafka-offset-commit", "Prevent Kafka consumer rebalance storms from slow poll loops exceeding max.poll.interval.ms.", "Kafka consumer group enters rebalance storms because processing exceeds max.poll.interval.ms."],
			["esm-dual-package", "nodejs-esm-cjs", "node-exports-map", "Fix Node.js ERR_PACKAGE_PATH_NOT_EXPORTED and dual ESM/CJS exports in package.json.", "Publishing a TypeScript library fails in Node.js with ERR_PACKAGE_PATH_NOT_EXPORTED and broken ESM/CJS exports."],
			["prometheus-histograms", "prometheus-metrics", "promql-histogram-rate", "Fix inaccurate PromQL p99 latency alerts using sum by (le) (rate(...)) histogram_quantile.", "Prometheus p99 dashboards show wrong quantiles because PromQL misuses histogram_quantile buckets."],
			["systemd-socket-activation", "systemd-services", "systemd-sd-notify", "Fix Linux systemd daemon startup timeouts and socket activation via LISTEN_FDS and sd_notify.", "The Linux systemd service times out during start because Type=notify never receives sd_notify READY=1."],
		];
		for (let i = 0; i < specs.length; i++) {
			const [id, domain, skill, situation] = specs[i];
			lib.add(
				id,
				{
					"APPEND_SYSTEM.md": `Use the \`${skill}\` skill when handling ${domain} tasks.`,
					[`skills/${skill}/SKILL.md`]: `---\nname: ${skill}\ndescription: ${situation}\n---\nFollow verified checks.\n`,
				},
				`## Domain\n${domain}\n\n## Situation\n${situation}\n\n## Components\n- \`skills/${skill}/SKILL.md\` — primary workflow.\n`,
				[],
				`j-${i}`,
				id,
			);
		}
		lib.writeIndex();

		// 1. 20/20 top-1 recall with zero cross-domain bystander bleed (e.g. systemd must not bleed onto http-daemon).
		for (const [id, , , , prompt] of specs) {
			const inj = retrieveForPrompt(lib, prompt, emptyWs);
			assert.deepEqual(inj.entries, [id], `expected exact single match [${id}] for prompt: ${prompt}`);
		}

		// 2. Short unrelated prompts sharing generic words ("package"+"json", "pull request") must return 0 matches.
		for (const unrel of [
			"Format the JSON indentation in package.json to 2 spaces.",
			"Write a short CONTRIBUTING.md explaining pull request etiquette.",
			"Fix the typo in README.md and update LICENSE year to 2027.",
		]) {
			assert.deepEqual(retrieveForPrompt(lib, unrel, emptyWs).entries, [], `false positive on unrelated prompt: ${unrel}`);
		}

		// 3. Lifecycle: retirement, failed-reuse suppression, and overlap consolidation.
		lib.retire("systemd-socket-activation", "retired in test");
		assert.deepEqual(retrieveForPrompt(lib, specs[19][4], emptyWs).entries, []);

		lib.recordUse("prometheus-histograms", { at: "2027-01-02T00:00:00Z", job: "j1", task: "t1", cited: false, containment: 0.6, kept: false });
		lib.recordUse("prometheus-histograms", { at: "2027-01-02T00:01:00Z", job: "j2", task: "t2", cited: false, containment: 0.5, kept: false });
		assert.deepEqual(retrieveForPrompt(lib, specs[18][4], emptyWs).entries, []);

		lib.add(
			"sqlite-wal-xor-dup",
			{
				"APPEND_SYSTEM.md": "Use the `sqlite-wal-sidecar` skill when handling sqlite-wal-recovery tasks.",
				"skills/sqlite-wal-sidecar/SKILL.md": "---\nname: sqlite-wal-sidecar\ndescription: Recover missing rows from a corrupted SQLite database and WAL sidecar.\n---\nFollow verified checks.\n",
			},
			"## Domain\nsqlite-wal-recovery\n\n## Situation\nRecover missing rows from a corrupted SQLite database and WAL sidecar.\n",
			[],
			"j-dup",
			"sqlite-wal-xor-dup",
		);
		const consolidated = lib.consolidateOverlaps({ job: "upkeep" });
		assert.equal(consolidated.length, 1);
		assert.equal(lib.entries().length, 19);
	} finally {
		rmrf(root);
	}
});
