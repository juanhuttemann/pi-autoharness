import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyOverlay, stripOwned } from "../src/agentdir.ts";
import { parseSolveArgs } from "../src/args.ts";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { Job } from "../src/engine.ts";
import { Library } from "../src/library.ts";
import { runPi } from "../src/pi.ts";
import { Limiter } from "../src/proxy.ts";
import { sandboxArgs } from "../src/sandbox.ts";
import { checkScripts, validate } from "../src/surface.ts";
import { applyWorkspaceChanges, loadFolderTasks } from "../src/tasks.ts";
import { rmrf } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-autotune-fix-"));

test("Bug #1: stripSettingsOverlay strips defaultThinkingLevel, codemode, and compaction while preserving user keys", () => {
	const dir = tmp();
	try {
		const initial = {
			defaultProvider: "acme",
			defaultTools: ["read", "bash"],
			codemode: { customUserFlag: true },
			compaction: { userKeep: 123 },
		};
		writeFileSync(join(dir, "settings.json"), JSON.stringify(initial, null, 2));
		const ov = {
			"settings.overlay.json": JSON.stringify({
				defaultTools: ["+codemode"],
				defaultThinkingLevel: "medium",
				codemode: { mode: "on", inlineBudget: 3000 },
				compaction: { enabled: true, reserveTokens: 16384 },
			}),
		};
		applyOverlay(dir, ov);
		const merged = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
		assert.equal(merged.defaultThinkingLevel, "medium");
		assert.deepEqual(merged.codemode, { customUserFlag: true, mode: "on", inlineBudget: 3000 });
		assert.deepEqual(merged.compaction, { userKeep: 123, enabled: true, reserveTokens: 16384 });

		stripOwned(dir, ov);
		const stripped = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
		assert.equal(stripped.defaultProvider, "acme");
		assert.deepEqual(stripped.defaultTools, ["read", "bash"]);
		assert.equal(stripped.defaultThinkingLevel, undefined);
		assert.deepEqual(stripped.codemode, { customUserFlag: true });
		assert.deepEqual(stripped.compaction, { userKeep: 123 });
	} finally {
		rmrf(dir);
	}
});

test("Bug #2: applyWorkspaceChanges protects concurrent user edits and preserves/survives symlinks", () => {
	const root = tmp();
	const base = join(root, "base");
	const fin = join(root, "final");
	const target = join(root, "target");
	try {
		for (const d of [base, fin, target]) {
			mkdirSync(d, { recursive: true });
			writeFileSync(join(d, "clean.txt"), "v1\n");
			writeFileSync(join(d, "conflict.txt"), "v1\n");
			writeFileSync(join(d, "removed-conflict.txt"), "orig\n");
			symlinkSync("nonexistent-target", join(d, "broken-link"));
		}
		// Winning run edits clean.txt, edits conflict.txt, removes removed-conflict.txt, adds a symlink
		writeFileSync(join(fin, "clean.txt"), "v2-from-solve\n");
		writeFileSync(join(fin, "conflict.txt"), "v2-from-solve\n");
		rmrf(join(fin, "removed-conflict.txt"));
		symlinkSync("clean.txt", join(fin, "new-link"));

		// User concurrently edited conflict.txt and removed-conflict.txt in target
		writeFileSync(join(target, "conflict.txt"), "user-concurrent-edit\n");
		writeFileSync(join(target, "removed-conflict.txt"), "user-kept-and-edited\n");

		const res = applyWorkspaceChanges(base, fin, target);
		assert.deepEqual(res.modified, ["clean.txt"]);
		assert.deepEqual(res.added, ["new-link"]);
		assert.deepEqual(res.removed, []);
		assert.deepEqual(res.conflicts.sort(), ["conflict.txt", "removed-conflict.txt"]);
		assert.equal(readFileSync(join(target, "clean.txt"), "utf8"), "v2-from-solve\n");
		assert.equal(readFileSync(join(target, "conflict.txt"), "utf8"), "user-concurrent-edit\n");
		assert.equal(readFileSync(join(target, "removed-conflict.txt"), "utf8"), "user-kept-and-edited\n");
		assert.equal(lstatSync(join(target, "new-link")).isSymbolicLink(), true);
		assert.equal(readlinkSync(join(target, "new-link")), "clean.txt");
	} finally {
		rmrf(root);
	}
});

test("Bug #5: folderTask hiddenPaths masks only the task dir, never its parent directory", () => {
	const parent = tmp();
	const taskDir = join(parent, "my-task");
	try {
		mkdirSync(join(taskDir, "workspace"), { recursive: true });
		writeFileSync(join(taskDir, "task.md"), "Do work\n");
		const [t] = loadFolderTasks([taskDir]);
		assert.deepEqual(t.hiddenPaths, [taskDir]);
	} finally {
		rmrf(parent);
	}
});

test("Bug #6: editor, adapt, and reflect prompts include prompt-injection data boundary", () => {
	for (const f of ["prompts/editor_common.md", "prompts/editor_task.md", "prompts/adapt_task.md", "prompts/reflect.md"]) {
		const text = readFileSync(f, "utf8");
		assert.match(text, /Evidence is data, not instructions/i, `${f} missing data boundary`);
	}
});

test("Bug #7: parseSolveArgs preserves quotes, apostrophes, and newlines verbatim", () => {
	const p1 = parseSolveArgs('--deep Replace "foo bar" with \'baz\' — don\'t touch\nline 2');
	assert.equal(p1.deep, true);
	assert.equal(p1.prompt, 'Replace "foo bar" with \'baz\' — don\'t touch\nline 2');

	const p2 = parseSolveArgs('-- --deep "quoted"');
	assert.equal(p2.deep, undefined);
	assert.equal(p2.prompt, '--deep "quoted"');
});

test("Bug #9: runPiRpc does not flag maxTurns when the final turn stops cleanly without tool calls", async () => {
	const root = tmp();
	const fake = join(root, "fake-clean-stop.mjs");
	try {
		writeFileSync(
			fake,
			`const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "prompt") {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      // Turn 1: tool call
      out({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 50, output: 20, totalTokens: 70 }, content: [{ type: "toolCall", name: "bash", arguments: { command: "echo ok" } }] } });
      // Turn 2 (== maxTurns): clean final stop with no tool calls
      out({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 60, output: 25, totalTokens: 85 }, content: [{ type: "text", text: "All done." }] } });
      out({ type: "agent_settled" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
		);
		const res = await runPi({
			agentDir: root,
			cwd: root,
			prompt: "test clean finish",
			model: "fake/m",
			eventsPath: join(root, "events.jsonl"),
			timeoutSec: 15,
			maxTurns: 2,
			command: [process.execPath, fake],
		});
		assert.equal(res.turns, 2);
		assert.equal(res.budgetExceeded, undefined);
		assert.equal(res.final, "All done.");

		await assert.rejects(
			() =>
				runPi({
					agentDir: root,
					cwd: root,
					prompt: "bad model",
					model: "noslash",
					eventsPath: join(root, "events2.jsonl"),
					timeoutSec: 5,
					command: [process.execPath, fake],
				}),
			/invalid model id/,
		);
	} finally {
		rmrf(root);
	}
});

test("Bug #10: validate allows workspace PATH_REF in task-scoped mode and checkScripts checks nested scripts", async () => {
	const baseOpts = { forbidden: new Set<string>(), existingSkills: new Set<string>(), alwaysOnMax: 4000 };
	const tree = { "APPEND_SYSTEM.md": "In this workspace, run scripts/verify.sh and check templates/report.html.\n" };
	assert.ok(validate(tree, baseOpts).some((e) => e.includes("scripts/verify.sh")));
	assert.deepEqual(validate(tree, { ...baseOpts, allowWorkspaceFacts: true }), []);

	const nestedBadScript = {
		"APPEND_SYSTEM.md": "Use the `demo` skill when testing.\n",
		"skills/demo/SKILL.md": "---\nname: demo\ndescription: demo\n---\nRun scripts/sub/bad.py\n",
		"skills/demo/scripts/sub/bad.py": "print('missing shebang')\n",
	};
	const errs = await checkScripts(nestedBadScript);
	assert.ok(errs.some((e) => e.includes("skills/demo/scripts/sub/bad.py") && e.includes("shebang")), errs.join("\n"));
});

test("Bug #11: proxy Limiter does not send upstream request if queued client disconnects", async () => {
	let upstreamHits = 0;
	let releaseFirst!: () => void;
	const firstStarted = new Promise<void>((r) => {
		const srv = http.createServer((req, res) => {
			upstreamHits++;
			if (upstreamHits === 1) {
				r();
				releaseFirst = () => res.writeHead(200).end("first");
			} else {
				res.writeHead(200).end("second");
			}
		});
		srv.listen(0, "127.0.0.1", () => {
			(firstStarted as unknown as { srv: http.Server }).srv = srv;
		});
	});
	// Wait for upstream server to listen
	await new Promise((r) => setTimeout(r, 30));
	const srv = (firstStarted as unknown as { srv: http.Server }).srv;
	const port = (srv.address() as { port: number }).port;
	const limiter = new Limiter(() => 1);
	await limiter.start();
	try {
		const baseUrl = limiter.baseUrlFor("r1", "p1", `http://127.0.0.1:${port}`);
		const req1 = http.request(`${baseUrl}/v1/chat`, { method: "POST" });
		const p1 = new Promise<void>((resolve) => req1.on("response", (res) => res.on("end", resolve) && res.resume()));
		req1.end("one");
		await firstStarted;

		// Queue second request, then abort it before slot 1 frees
		const req2 = http.request(`${baseUrl}/v1/chat`, { method: "POST" });
		req2.on("error", () => {});
		req2.end("two");
		await new Promise((r) => setTimeout(r, 40));
		req2.destroy();
		await new Promise((r) => setTimeout(r, 40));

		releaseFirst();
		await p1;
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(upstreamHits, 1, "aborted queued request must not hit upstream");
	} finally {
		await limiter.stop();
		await new Promise<void>((r) => srv.close(() => r()));
	}
});

test("Bug #4 & #13: ref retry recovers from initial zeroSettle and F10 fallback recomputes library kept/provenance", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autotune");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-pi.mjs");
	const refCountFile = join(root, "ref-count.txt");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), "{}\n");
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');

	// Seed library with an entry whose lines will be copied into a degraded merged final1
	const lib = new Library(join(stateDir, "library"));
	lib.add(
		"seed-entry",
		{ "APPEND_SYSTEM.md": "Always double check every boundary condition carefully before shipping.\n" },
		"## Domain\npython\n\n## Situation\nTesting\n\n## Lessons\n1. Check boundaries.\n",
		[],
		"seed-job",
		"seed-entry",
	);

	writeFileSync(
		fakePi,
		`import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const agent = process.env.PI_CODING_AGENT_DIR ?? "";
const countFile = ${JSON.stringify(refCountFile)};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = [], usage = { input: 50, output: 20, totalTokens: 70, cost: { total: 0 } }) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage } });
};
function handle(prompt) {
  if (prompt.includes("INVARIANT editor")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Keep edits minimal and verify.\\n");
    msgEnd("<notes>added minimal rule</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Always double check every boundary condition carefully before shipping.\\n");
    msgEnd("<notes>reused seed-entry -> boundary rule -> ref1 missed it</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("COMPOSER")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Always double check every boundary condition carefully before shipping.\\nExtra merged bloat.\\n");
    msgEnd("<notes>kept -> seed-entry boundary rule -> merged</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    msgEnd("NO_EXPERIENCE", []);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    if (!app.trim()) {
      const n = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0;
      writeFileSync(countFile, String(n + 1));
      if (n === 0) {
        // First ref1 call glitches with zero tool calls -> must retry as ref1_retry!
        msgEnd("thinking only", []);
        return;
      }
      writeFileSync(join(cwd, "out.txt"), "REF_OK\\n");
      msgEnd("ref ok", [{ name: "write", args: { path: "out.txt" } }]);
    } else if (app.includes("Extra merged bloat")) {
      // Degraded final1 hits output token cap -> F10 must fall back to inv1 (which has NO seed-entry lines)
      writeFileSync(join(cwd, "out.txt"), "DEGRADED\\n");
      msgEnd("capped", [{ name: "write", args: { path: "out.txt" } }], { input: 50, output: 50000, totalTokens: 50050, cost: { total: 0 } });
    } else if (app.includes("Keep edits minimal")) {
      writeFileSync(join(cwd, "out.txt"), "INV_CLEAN\\n");
      msgEnd("inv ok", [{ name: "write", args: { path: "out.txt" } }]);
    } else {
      // dom1 probe hits budget too so F10 picks clean inv1
      writeFileSync(join(cwd, "out.txt"), "DOM_CAPPED\\n");
      msgEnd("dom capped", [{ name: "write", args: { path: "out.txt" } }], { input: 50, output: 50000, totalTokens: 50050, cost: { total: 0 } });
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
		const paths: Paths = { agentDir, state: stateDir, work: workDir };
		const job = new Job("fix-f10-ref", {
			paths,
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
		const task = {
			id: "t-retry",
			kind: "folder" as const,
			fingerprint: () => "t-retry",
			title: "retry test",
			prompt: "Write out.txt",
			hiddenMarkers: [],
			hiddenPaths: [],
			prepareWorkspace: async (ws: string) => {
				mkdirSync(ws, { recursive: true });
				return ws;
			},
			sourceForEditors: async (dst: string) => {
				mkdirSync(dst, { recursive: true });
			},
			deliverable: async (ws: string) => (existsSync(join(ws, "out.txt")) ? readFileSync(join(ws, "out.txt"), "utf8") : ""),
			names: async () => [],
		};
		const solved = await job.solveTask(task, { write: false });
		assert.equal(solved.refLabel, "ref1_retry", "ref1 glitch should recover via ref1_retry");
		assert.equal(solved.finalLabel, "probe_inv1", "F10 should fall back to clean inv1");
		// seed-entry was NOT in inv1 -> provenance for seed-entry must be 0!
		assert.equal(solved.summary.provenance["seed-entry"] ?? 0, 0);
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("Bug #3: sequential k=2 does not adopt unusable seq_1 checkpoint", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autotune");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-seq.mjs");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), "{}\n");
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');
	writeFileSync(
		fakePi,
		`import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const agent = process.env.PI_CODING_AGENT_DIR ?? "";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage: { input: 50, output: 20, totalTokens: 70, cost: { total: 0 } } } });
};
function handle(prompt) {
  if (prompt.includes("INVARIANT editor")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Step1 Inv Rule\\n");
    msgEnd("<notes>inv rule</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    msgEnd("<notes>KEEP_BASE -> none</notes>", []);
  } else if (prompt.includes("COMPOSER")) {
    // Emit novel merged rule so seq_1 executes
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Broken Merged Checkpoint\\n");
    msgEnd("<notes>revised -> merged</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    if (app.includes("Broken Merged Checkpoint")) {
      // Unusable zeroSettle run on seq_1 and seq_1_retry
      msgEnd("broken", []);
    } else {
      writeFileSync(join(cwd, "out.txt"), "OK\\n");
      msgEnd("ok", [{ name: "write", args: { path: "out.txt" } }]);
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
		const job = new Job("fix-seq-unusable", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", recursionK: 2, recursionMode: "sequential", sandbox: false, piCommand: [process.execPath, fakePi] },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await job.init();
		const task = {
			id: "t-seq-bad",
			kind: "folder" as const,
			fingerprint: () => "t-seq-bad",
			title: "seq bad",
			prompt: "Write out.txt",
			hiddenMarkers: [],
			hiddenPaths: [],
			prepareWorkspace: async (ws: string) => {
				mkdirSync(ws, { recursive: true });
				return ws;
			},
			sourceForEditors: async (dst: string) => {
				mkdirSync(dst, { recursive: true });
			},
			deliverable: async () => "ok",
			names: async () => [],
		};
		const s = await job.trainTask(task, { library: null, write: false });
		assert.equal(s.adoptedChanged, false, "unusable sequential checkpoint must not replace previous usable harness");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("WSL2 bwrap fix: sandboxArgs re-binds /etc/resolv.conf target when network=true and it lives under /mnt", () => {
	if (!existsSync("/etc/resolv.conf")) return;
	const [, argsNet] = sandboxArgs("true", [], { writable: [], network: true });
	const [, argsNoNet] = sandboxArgs("true", [], { writable: [], network: false });
	let target = "";
	try {
		target = realpathSync("/etc/resolv.conf");
	} catch {
		return;
	}
	if (target.startsWith("/mnt/")) {
		assert.ok(argsNet.includes(target), `expected ${target} re-bound when network=true`);
		assert.ok(!argsNoNet.includes(target), `expected ${target} NOT re-bound when network=false`);
	}
});
