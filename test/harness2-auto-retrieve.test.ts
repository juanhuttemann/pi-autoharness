import assert from "node:assert/strict";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import extension from "../src/index.ts";
import { type Paths, saveConfig } from "../src/config.ts";
import { commitLibrary, undoLibrary } from "../src/install.ts";
import { Library } from "../src/library.ts";
import { applyPromptInjection, parseSkillMeta, retrieveForPrompt, workspaceContextTokens } from "../src/retrieve.ts";
import { rmrf } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-autotune-retrieve-"));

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
		assert.ok(opts.sections["pi-autotune-library"]?.includes("go-dag-scheduler"));

		// Applying empty injection leaves options completely untouched
		const cleanOpts = mkPromptOptions(cssRepo);
		applyPromptInjection(cleanOpts, unrelated);
		assert.equal(cleanOpts.skills.length, 0);
		assert.equal(cleanOpts.sections["pi-autotune-library"], undefined);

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
		const p: Paths = { agentDir: join(root, "agent"), state: join(root, "agent", "pi-autotune"), work: join(root, "work") };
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
		const stateDir = join(agentDir, "pi-autotune");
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
		assert.ok(opts1.sections["pi-autotune-library"]?.includes("go-dag-scheduler"));
		assert.equal(statuses.get("autotune-lib"), "library: go-dag-scheduler");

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
		assert.equal(opts3.sections["pi-autotune-library"], undefined);
		assert.equal(statuses.get("autotune-lib"), undefined);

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
		assert.equal(opts4.sections["pi-autotune-library"], undefined);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmrf(root);
	}
});
