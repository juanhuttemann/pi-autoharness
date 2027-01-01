import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "../src/args.ts";
import { DEFAULTS } from "../src/config.ts";
import { Job } from "../src/engine.ts";
import { Library } from "../src/library.ts";
import { Limiter } from "../src/proxy.ts";
import { rmrf } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-h2-m7-"));

test("M7.1: Library.retrieve and bounded exportTo mount only top-K relevant entries while keeping full INDEX.md", () => {
	const dir = tmp();
	try {
		const lib = new Library(dir);
		const topics: Array<[string, string, string, string]> = [
			["t-http-1", "http-cache", "HTTP RFC 9110/9111 cache freshness, ETag, Vary, and conditional validation.", "skills/rfc-cache/SKILL.md"],
			["t-http-2", "http-cache", "HTTP cache invalidation and Age header computation per RFC 9111.", "skills/http-age/SKILL.md"],
			["t-go-1", "go-concurrency", "Go DAG scheduler race detector mutex and deadlock prevention.", "skills/go-race/SKILL.md"],
			["t-go-2", "go-concurrency", "Go worker pool cancellation and context propagation.", "skills/go-ctx/SKILL.md"],
			["t-sql-1", "billing-ledger", "Event-sourced billing ledger FX rounding and proration.", "skills/ledger/SKILL.md"],
			["t-csv-1", "data-audit", "CSV reconciliation vendor close accruals and credit notes.", "skills/csv-close/SKILL.md"],
		];
		for (const [id, dom, sit, skillPath] of topics) {
			lib.add(
				id,
				{
					"APPEND_SYSTEM.md": `Use skill for ${dom}.\n`,
					[skillPath]: `---\nname: ${skillPath.split("/")[1]}\ndescription: ${dom}\n---\n${sit}\n`,
				},
				`## Domain\n${dom}\n\n## Situation\n${sit}\n\n## Lessons\n1. Verify ${dom} invariants.\n`,
				[],
				"job-seed",
				id,
			);
		}
		// Give t-http-2 strong survival history and t-go-1 a hurt edit
		lib.recordUse("t-http-2", { job: "j2", task: "x1", at: "2026-12-30T10:00:00Z", cited: true, containment: 0.8, kept: true });
		lib.recordEdits("x2", "j3", [
			{ component: "skills/go-race/SKILL.md", candidates: "inv1", change: "x", observed: "y", verdict: "hurt" },
		]);

		const ranked = lib.retrieve("Implement RFC 9111 HTTP cache ETag freshness validation", { limit: 2 });
		assert.equal(ranked.length, 2);
		assert.deepEqual(ranked.map((r) => r.entry).sort(), ["t-http-1", "t-http-2"]);

		// Export bounded to maxEntries: 2 while excluding t-http-1 (LOO)
		const dst = join(dir, "exported");
		lib.exportTo(dst, {
			exclude: ["t-http-1"],
			query: "Implement RFC 9111 HTTP cache ETag freshness validation",
			maxEntries: 2,
		});
		const mountedDirs = readdirSync(dst).filter((f) => existsSync(join(dst, f, "EXPERIENCE.md")));
		assert.equal(mountedDirs.length, 2, "only top-2 entries are mounted on disk");
		assert.ok(mountedDirs.includes("t-http-2"), "top HTTP entry mounted");
		assert.equal(mountedDirs.includes("t-http-1"), false, "excluded entry never mounted");

		const idx = readFileSync(join(dst, "INDEX.md"), "utf8");
		assert.match(idx, /2 of 5 active entries are mounted/);
		assert.match(idx, /`t-http-2\/`.*mounted;/);
		assert.match(idx, /index-only;/);
	} finally {
		rmrf(dir);
	}
});

test("M7.2: Library.upkeep auto-prunes repeatedly dropped/hurt entries and consolidates overlapping same-domain entries", () => {
	const dir = tmp();
	try {
		const lib = new Library(dir);
		// 1. Entry reused 3x with 0 kept -> should be auto-pruned
		lib.add(
			"e-stale",
			{ "APPEND_SYSTEM.md": "Always double check formatting.\n" },
			"## Domain\ngeneral\n\n## Situation\nGeneric formatting.\n\n## Lessons\n1. Check format.\n",
			[],
			"j1",
			"e-stale",
		);
		for (let i = 0; i < 3; i++) {
			lib.recordUse("e-stale", { job: `j${i}`, task: `u${i}`, at: `2026-12-30T0${i}:00:00Z`, cited: true, containment: 0.5, kept: false });
		}

		// 2. Entry whose dedicated skill was marked hurt >=2x with 0 helped -> should be auto-pruned
		lib.add(
			"e-hurt",
			{
				"APPEND_SYSTEM.md": "Use `bad-check` skill.\n",
				"skills/bad-check/SKILL.md": "---\nname: bad-check\ndescription: bad\n---\nRun slow loop.\n",
			},
			"## Domain\npython-cli\n\n## Situation\nSlow checks.\n\n## Lessons\n1. Bad check.\n",
			[],
			"j2",
			"e-hurt",
		);
		lib.recordEdits("h1", "j3", [
			{ component: "skills/bad-check/SKILL.md", candidates: "inv1", change: "added loop", observed: "maxTurns", verdict: "hurt" },
			{ component: "skills/bad-check/SKILL.md", candidates: "inv1", change: "added loop", observed: "maxTurns", verdict: "hurt" },
		]);

		// 3. Two overlapping entries in the same domain (`http-cache`), older has an extra helper script & unique MEMORY line
		const sharedSkill = "---\nname: rfc-check\ndescription: Verify HTTP cache rules\n---\nAlways check Cache-Control max-age precedence over Expires.\nVerify Vary header matching on stored responses.\n";
		lib.add(
			"e-http-old",
			{
				"APPEND_SYSTEM.md": "Use `rfc-check` skill.\n",
				"MEMORY.md": "RFC 9111 s-maxage overrides max-age in shared caches.\n",
				"skills/rfc-check/SKILL.md": sharedSkill,
				"scripts/extra_check.py": "#!/usr/bin/env python3\nprint('ok')\n",
			},
			"## Domain\nhttp-cache\n\n## Situation\nHTTP caching.\n\n## Lessons\n1. Check max-age.\n",
			[],
			"j4",
			"e-http-old",
		);
		lib.add(
			"e-http-new",
			{
				"APPEND_SYSTEM.md": "Use `rfc-check` skill.\n",
				"MEMORY.md": "Age header must never be negative.\n",
				"skills/rfc-check/SKILL.md": `${sharedSkill}Also validate If-None-Match weak ETag comparisons.\n`,
			},
			"## Domain\nhttp-cache\n\n## Situation\nHTTP caching with conditional requests.\n\n## Lessons\n1. Check max-age and ETags.\n",
			[],
			"j5",
			"e-http-new",
		);
		lib.recordUse("e-http-new", { job: "j6", task: "x", at: "2026-12-30T11:00:00Z", cited: true, containment: 0.9, kept: true });

		// Dry-run reports everything without mutating disk
		const preview = lib.upkeep({ dryRun: true });
		assert.equal(preview.activeBefore, 4);
		assert.equal(preview.pruned.length, 2);
		assert.equal(preview.consolidated.length, 1);
		assert.equal(lib.entries().length, 4, "dryRun must not mutate active entries");

		// Live upkeep prunes 2 and consolidates e-http-old -> e-http-new
		const report = lib.upkeep({ job: "test-upkeep" });
		assert.equal(report.activeBefore, 4);
		assert.equal(report.activeAfter, 1);
		assert.deepEqual(lib.entries(), ["e-http-new"]);
		assert.deepEqual(lib.archived().sort(), ["e-http-old", "e-hurt", "e-stale"]);

		// Surviving entry inherited unique helper script, unique MEMORY line, and consolidation History note
		const mergedHarness = lib.harness("e-http-new");
		assert.ok("scripts/extra_check.py" in mergedHarness, "unique helper script preserved on consolidation");
		assert.match(mergedHarness["MEMORY.md"], /Age header must never be negative/);
		assert.match(mergedHarness["MEMORY.md"], /s-maxage overrides max-age/);
		assert.match(lib.experience("e-http-new"), /consolidated `e-http-old`/);
	} finally {
		rmrf(dir);
	}
});

test("M7.3: parseArgs supports /learn library [list|prune|retire <entry>]", () => {
	assert.deepEqual(parseArgs("library"), { sub: "library", libraryAction: "list", folders: [] });
	assert.deepEqual(parseArgs("library list"), { sub: "library", libraryAction: "list", folders: [] });
	assert.deepEqual(parseArgs("library prune"), { sub: "library", libraryAction: "prune", folders: [] });
	assert.deepEqual(parseArgs("library retire b28-old"), {
		sub: "library",
		libraryAction: "retire",
		libraryTarget: "b28-old",
		folders: [],
	});
	assert.throws(() => parseArgs("library retire"), /needs an entry name/);
	assert.throws(() => parseArgs("library bogus"), /unknown library action/);
});

test("M7 end-to-end: Job.adaptTask uses task-conditioned top-K export (libraryMaxExport)", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-m7-adapt.mjs");
	const seenFile = join(root, "seen-mounted.json");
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
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage: { input: 40, output: 20, totalTokens: 60, cost: { total: 0 } } } });
};

function handle(prompt) {
  if (prompt.includes("fast task-conditioned harness adaptation")) {
    const libDir = join(cwd, "context/library");
    const mounted = readdirSync(libDir).filter((f) => existsSync(join(libDir, f, "EXPERIENCE.md"))).sort();
    const idx = readFileSync(join(libDir, "INDEX.md"), "utf8");
    writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ mounted, idx }));
    msgEnd("<notes>KEEP_BASE -> checked</notes>", []);
  } else {
    writeFileSync(join(cwd, "out.txt"), "ok\\n");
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
		const job = new Job("m7-adapt-topk", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, libraryMaxExport: 2, worker: "fake/m", improver: "fake/m", sandbox: false, piCommand: [process.execPath, fakePi] },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await job.init();
		for (const [id, dom, cue] of [
			["e-wal", "distributed-storage", "WAL log recovery MVCC snapshot isolation fencing"],
			["e-raft", "distributed-storage", "Raft term fencing WAL replay idempotent recovery"],
			["e-css", "frontend", "CSS flexbox layout responsive design"],
			["e-sql", "database", "Postgres vacuum autovacuum indexes"],
			["e-csv", "finance", "Quarterly vendor accrual spreadsheet close"],
		]) {
			job.lib.add(id, { "APPEND_SYSTEM.md": `Rule for ${dom}.\n` }, `## Domain\n${dom}\n\n## Situation\n${cue}\n\n## Lessons\n1. ${cue}\n`, [], "seed", id);
		}
		await job.adaptTask({
			id: "new-wal-task",
			kind: "folder",
			fingerprint: () => "new-wal-task",
			title: "WAL MVCC recovery",
			prompt: "Fix distributed WAL replay and Raft term fencing",
			hiddenMarkers: [],
			hiddenPaths: [],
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
		const seen = JSON.parse(readFileSync(seenFile, "utf8")) as { mounted: string[]; idx: string };
		assert.deepEqual(seen.mounted, ["e-raft", "e-wal"], "only the 2 WAL/Raft entries mounted out of 5");
		assert.match(seen.idx, /2 of 5 active entries are mounted/);
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});
