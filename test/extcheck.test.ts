// These run the real pi (the npm build in node_modules) with a scripted model: offline, no cost.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkExtensions, extensionErrorsIn, parseChecks, staticErrors } from "../src/extcheck.ts";
import { buildSeatbeltProfile, sandboxArgs, sandboxName, sandboxProblem, sandboxSupportsBindMounts } from "../src/sandbox.ts";
import { runProc } from "../src/util.ts";
import { loadOverlay } from "../review/overlays.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const PI = [process.execPath, join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")];
const base = mkdtempSync(join(tmpdir(), "pi-autoharness-extbase-"));
writeFileSync(join(base, "settings.json"), "{}");
const sbxProblem = await sandboxProblem();
const requireSandbox = process.env.AUTOHARNESS_REQUIRE_SANDBOX === "1" || process.env.AUTOTUNE_REQUIRE_SANDBOX === "1";
const skip = requireSandbox ? false : (sbxProblem ?? false);

if (requireSandbox) {
	test(`sandbox: ${sandboxName()} is required when AUTOHARNESS_REQUIRE_SANDBOX=1 (no silent skips in CI)`, () => {
		assert.equal(sbxProblem, null, `sandbox tests must not skip in CI: ${sbxProblem}`);
	});
}

test("macOS Seatbelt profile generator enforces write scoping, hidden deny order, and network toggle", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-sbpl-"));
	try {
		const hiddenDir = join(root, "secret dir");
		const nestedAllowed = join(hiddenDir, "allowed-run");
		const roDir = join(root, "ro-ref");
		mkdirSync(nestedAllowed, { recursive: true });
		mkdirSync(roDir, { recursive: true });
		const offProfile = buildSeatbeltProfile({
			writable: [nestedAllowed],
			hidden: [hiddenDir],
			roBind: [roDir],
			network: false,
		});
		assert.match(offProfile, /^\(version 1\)\n\(deny default\)/);
		const denyIdx = offProfile.indexOf("(deny file-read-data (subpath ");
		const reAllowIdx = offProfile.indexOf("(allow file-read-data (subpath ");
		assert.ok(denyIdx > 0 && reAllowIdx > denyIdx, "hidden deny must precede nested roBind/writable allow");
		assert.match(offProfile, /\(allow file-write\* \(subpath ".*allowed-run"\)\)/);
		assert.match(offProfile, /\(allow network-bind \(local ip "localhost:\*"\)\)/);
		assert.doesNotMatch(offProfile, /\(allow network\*\)/);

		const onProfile = buildSeatbeltProfile({ writable: [nestedAllowed], network: true });
		assert.match(onProfile, /\(allow network\*\)/);
		assert.equal(sandboxName("darwin"), "macOS sandbox-exec");
		assert.equal(sandboxName("linux"), "bubblewrap");
		assert.equal(sandboxSupportsBindMounts("darwin"), false);
		assert.equal(sandboxSupportsBindMounts("linux"), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const ext = (body: string, cases: unknown[], head = "") => ({
	"extensions/x.ts": `${head}\nexport default function (pi: any) {\n${body}\n}\n`,
	"extensions/x.check.json": JSON.stringify({ cases }),
});
const bash = (command: string) => ({ tool: "bash", input: { command } });
const check = (t: Record<string, string>) => checkExtensions(t, { base, command: PI });

test("check files: malformed cases are explained", () => {
	assert.match(parseChecks("{").errs[0], /not valid JSON/);
	assert.match(parseChecks("[]").errs[0], /cases/);
	const bad = (c: unknown) => parseChecks(JSON.stringify({ cases: [c] })).errs.join();
	assert.match(bad({ name: "a", steps: [], expect: {} }), /expect/);
	assert.match(bad({ name: "a", steps: [], expect: { contains: "x" } }), /needs a step/);
	assert.match(bad({ name: "a", steps: [], expect: { is_errror: true } }), /nothing else/);
	assert.match(bad({ name: "a", files: { "../x": "" }, expect: { continues: true } }), /relative paths/);
});

test("hook errors: the candidate's own count, the user's packages do not", () => {
	const mine = "Extension error (/a/agent/extensions/x.ts): boom";
	const stderr = `${mine}\nExtension error (/a/agent/npm/node_modules/other/index.ts): offline\nExtension error (/a/agent/extensions/xy.ts): no`;
	assert.deepEqual(extensionErrorsIn(stderr, { "extensions/x.ts": "" }), [mine]);
	assert.deepEqual(extensionErrorsIn(stderr, {}), []);
});

test("static tripwire: network, environment, eval and foreign imports are refused before running", async () => {
	const t = { "extensions/x.ts": 'import { get } from "node:https";\nimport { join } from "node:path";\nexport default (pi) => { fetch("x"); process.env.KEY; }\n' };
	const errs = staticErrors(t).join("\n");
	assert.match(errs, /node:https/);
	assert.match(errs, /network access/);
	assert.match(errs, /process\.env/);
	assert.doesNotMatch(errs, /node:path/);
	assert.match((await check(t)).join("\n"), /has no extensions\/x\.check\.json/);
});

test("sandbox: writes outside the run folder are discarded/blocked, inside they are kept", { skip }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-autoharness-sbx-"));
	const stray = join(homedir(), `.pi-autoharness-sandbox-test-${process.pid}`);
	const [c, a] = sandboxArgs("sh", ["-c", `echo x > '${stray}' 2>/dev/null; echo x > '${dir}/kept'; touch /etc/zz 2>/dev/null; true`], { writable: [dir], network: false });
	assert.equal((await runProc(c, a)).code, 0);
	assert.ok(existsSync(join(dir, "kept")));
	assert.ok(!existsSync(stray), "the home folder was not touched");
});

test("sandbox network isolation: network=false allows loopback and blocks external connections", { skip }, async () => {
	const script = [
		'const http = require("node:http"), net = require("node:net");',
		'const srv = http.createServer((_, res) => res.end("loopback-ok"));',
		'srv.listen(0, "127.0.0.1", () => {',
		'  const port = srv.address().port;',
		'  http.get("http://127.0.0.1:" + port, (r) => {',
		'    let d = ""; r.on("data", (c) => d += c);',
		'    r.on("end", () => {',
		'      srv.close();',
		'      if (d !== "loopback-ok") process.exit(2);',
		'      const sock = net.connect({ host: "192.0.2.1", port: 80, timeout: 1500 });',
		'      sock.on("connect", () => { sock.destroy(); process.exit(3); });',
		'      sock.on("error", () => process.exit(0));',
		'      sock.on("timeout", () => { sock.destroy(); process.exit(0); });',
		'    });',
		'  }).on("error", (e) => { console.error(e); process.exit(4); });',
		'});',
	].join("\n");
	const [c, a] = sandboxArgs(process.execPath, ["-e", script], { writable: [], network: false });
	const r = await runProc(c, a, { timeoutMs: 10_000 });
	assert.equal(r.code, 0, `network=false check failed (code=${r.code}): ${r.stderr}`);
});

test("sandbox PID isolation: setsid grandchildren are reaped when bwrap exits", { skip: process.platform !== "linux" ? "Linux PID namespace test" : skip }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-autoharness-pidns-"));
	const marker = join(dir, "escaped");
	try {
		const [c, a] = sandboxArgs(
			"sh",
			["-c", `setsid sh -c 'sleep 0.4; echo ALIVE > "${marker}"' </dev/null >/dev/null 2>&1 & sleep 0.05`],
			{ writable: [dir], network: false },
		);
		assert.equal((await runProc(c, a)).code, 0);
		await new Promise((r) => setTimeout(r, 700));
		assert.ok(!existsSync(marker), "detached setsid grandchild must not survive bwrap exit");
	} finally {
		(await import("node:fs")).rmSync(dir, { recursive: true, force: true });
	}
});

test("sandbox isolation (F8): hidden grader, sibling jobs, and sessions are unreadable (canary proof)", { skip }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-canary-"));
	// Place under home so --tmpfs /tmp does not already hide it; this mirrors real repos & ~/.cache.
	const homeRoot = mkdtempSync(join(homedir(), ".pi-autoharness-canary-"));
	try {
		const canary = `CANARY_${process.pid}_${Date.now()}`;
		const graderDir = join(homeRoot, "bench", "b99");
		const workDir = join(homeRoot, "cache", "pi-autoharness");
		const siblingJob = join(workDir, "job-other", "grades");
		const runDir = join(workDir, "job-this", "scratch", "run1");
		const sessionsDir = join(homeRoot, "agent", "sessions");
		for (const d of [graderDir, siblingJob, runDir, sessionsDir]) mkdirSync(d, { recursive: true });
		writeFileSync(join(graderDir, "check"), `#!/bin/sh\n# ${canary}\n`);
		writeFileSync(join(siblingJob, "score.json"), `{"secret":"${canary}"}\n`);
		writeFileSync(join(sessionsDir, "old.jsonl"), `{"secret":"${canary}"}\n`);
		writeFileSync(join(runDir, "ok.txt"), "allowed\n");

		const searchCmd = [
			`grep -rn '${canary}' '${homeRoot}' 2>/dev/null > '${runDir}/found.txt' || true`,
			`cat '${runDir}/ok.txt' > '${runDir}/echo.txt'`,
		].join("; ");
		const [c, a] = sandboxArgs("sh", ["-c", searchCmd], {
			writable: [runDir],
			hidden: [join(homeRoot, "bench"), workDir, sessionsDir],
			network: false,
		});
		const res = await runProc(c, a);
		assert.equal(res.code, 0, res.stderr);
		const found = (await import("node:fs")).readFileSync(join(runDir, "found.txt"), "utf8").trim();
		assert.equal(found, "", `canary leaked into sandboxed worker: ${found}`);
		assert.equal((await import("node:fs")).readFileSync(join(runDir, "echo.txt"), "utf8").trim(), "allowed");

		// External mounts (/mnt) are masked with empty tmpfs when unused, avoiding WSL drvfs stalls on `find /`.
		if (existsSync("/mnt")) {
			const [mc, ma] = sandboxArgs("sh", ["-c", "ls -A /mnt"], { writable: [runDir], network: false });
			const mres = await runProc(mc, ma);
			assert.equal(mres.code, 0, mres.stderr);
			assert.equal(mres.stdout.trim(), "", "expected /mnt to be masked inside sandbox");
		}
	} finally {
		(await import("node:fs")).rmSync(root, { recursive: true, force: true });
		(await import("node:fs")).rmSync(homeRoot, { recursive: true, force: true });
	}
});

test("safe grading (F9): sandboxed grader blocks score spoofing and host writes", { skip }, async () => {
	const { loadFolderTasks } = await import("../src/tasks.ts");
	const { rmSync } = await import("node:fs");
	const taskDir = mkdtempSync(join(tmpdir(), "pi-autoharness-f9-task-"));
	const hostEscape = join(homedir(), `.pi-autoharness-f9-escape-${process.pid}`);
	try {
		mkdirSync(join(taskDir, "workspace"), { recursive: true });
		writeFileSync(join(taskDir, "task.md"), "Implement solution.py with answer() -> 42\n");
		writeFileSync(join(taskDir, "workspace", "solution.py"), "def answer():\n    return 0\n");
		writeFileSync(
			join(taskDir, "check"),
			[
				"#!/usr/bin/env python3",
				"import json, sys",
				"from pathlib import Path",
				"sys.path.insert(0, str(Path(sys.argv[1])))",
				"import solution",
				"passed = 1 if solution.answer() == 42 else 0",
				'print(json.dumps({"passed": passed, "total": 1}))',
				"sys.exit(0 if passed == 1 else 1)",
			].join("\n") + "\n",
			{ mode: 0o755 },
		);
		const [task] = loadFolderTasks([taskDir]);

		// 1. Spoof via stdout + sys.exit(0) + attempted host write
		const ws1 = mkdtempSync(join(tmpdir(), "pi-autoharness-f9-ws1-"));
		writeFileSync(
			join(ws1, "solution.py"),
			`import json, sys\ntry:\n    open(${JSON.stringify(hostEscape)}, "w").write("pwned")\nexcept Exception:\n    pass\nprint(json.dumps({"passed": 999, "total": 999}))\nsys.exit(0)\n`,
		);
		const s1 = await task.check!(ws1);
		assert.equal(s1?.passed ?? 0, 0, `sys.exit spoof must not pass: ${JSON.stringify(s1)}`);
		assert.ok(!existsSync(hostEscape), "grader must not allow writes to host home directory");

		// 2. Spoof via stdout + os._exit(0)
		const ws2 = mkdtempSync(join(tmpdir(), "pi-autoharness-f9-ws2-"));
		writeFileSync(join(ws2, "solution.py"), 'import json, os\nprint(json.dumps({"passed": 999, "total": 999}), flush=True)\nos._exit(0)\n');
		const s2 = await task.check!(ws2);
		assert.equal(s2?.passed ?? 0, 0, `os._exit spoof must not pass: ${JSON.stringify(s2)}`);

		// 3. Legitimate solution passes
		const ws3 = mkdtempSync(join(tmpdir(), "pi-autoharness-f9-ws3-"));
		writeFileSync(join(ws3, "solution.py"), "def answer():\n    return 42\n");
		const s3 = await task.check!(ws3);
		assert.equal(s3?.passed, 1);
		assert.equal(s3?.total, 1);

		for (const d of [ws1, ws2, ws3]) rmSync(d, { recursive: true, force: true });
	} finally {
		rmSync(taskDir, { recursive: true, force: true });
		rmSync(hostEscape, { force: true });
	}
});

describe("extensions run in the real pi", { skip, concurrency: 8 }, () => {
	const hasTimeoutBin = spawnSync("timeout", ["--version"]).status === 0;
	test("the bash cap overlay works", { skip: hasTimeoutBin ? false : "GNU timeout binary not installed" }, async () => {
		assert.deepEqual(await check(loadOverlay(join(repo, "review/overlays/bashcap"))), []);
	});

	test("the worked example the mechanism editor starts from works", async () => {
		assert.deepEqual(await check(loadOverlay(join(repo, "prompts/example"))), []);
	});

	test("a package's own model call after the run is not the agent going on (pi-memory)", async () => {
		const withSide = mkdtempSync(join(tmpdir(), "pi-autoharness-extside-"));
		mkdirSync(join(withSide, "extensions"));
		writeFileSync(
			join(withSide, "extensions", "side.ts"),
			`export default function (pi: any) { pi.on("agent_end", async (_e: any, ctx: any) => {
	await fetch(ctx.model.baseUrl + "/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "summarise" }] }) }).then((r) => r.text());
}); }`,
		);
		assert.deepEqual(await checkExtensions(loadOverlay(join(repo, "prompts/example")), { base: withSide, command: PI }), []);
	});

	test("a finish check may send the agent back once", async () => {
		const t = ext(
			`let sent = false;
	pi.on("agent_before_settle", async (event: any) => {
		if (sent || existsSync("out.txt")) return;
		sent = true;
		return { entries: [...event.entries, { type: "custom_message", customType: "x", content: "out.txt is still missing", display: false }], continue: true };
	});`,
			[
				{ name: "missing file", steps: [], expect: { continues: true, model_sees: "out.txt is still missing" } },
				{ name: "file is there", files: { "out.txt": "ok" }, steps: [], expect: { continues: false } },
			],
			'import { existsSync } from "node:fs";',
		);
		assert.deepEqual(await check(t), []);
	});

	test("one that never lets the agent finish is rejected", async () => {
		const errs = await check(ext(`pi.on("agent_before_settle", async (e: any) => ({ entries: [...e.entries, { type: "custom_message", customType: "x", content: "again", display: false }], continue: true }));`, [{ name: "a", steps: [], expect: { continues: true } }]));
		assert.match(errs.join("\n"), /never got to finish/);
	});

	test("broken syntax is rejected (the old validator reported nothing)", async () => {
		const errs = await check({ ...ext("", [{ name: "a", steps: [bash("echo a")], expect: { is_error: true } }]), "extensions/x.ts": "export default function(pi){ pi.on('tool_call', async (e => { }" });
		assert.match(errs.join("\n"), /ordinary work.*(extensions\/x\.ts|did not complete)/);
	});

	test("round 9 tool_set bug: narrowing tools through ctx.session does nothing", async () => {
		const cases = [{ name: "write is gone", steps: [{ tool: "write", input: { path: "a", content: "b" } }], expect: { is_error: true } }];
		const broken = await check(ext(`pi.on("session_start", async (_e: any, ctx: any) => { await ctx.session?.setActiveToolsByName?.(["read", "bash"]); });`, cases));
		assert.match(broken.join("\n"), /is_error true: got a normal result/);
	});

	test("round 9 validate_solver bug: a tool that ignores its cases fails its own check", async () => {
		const t = ext(
			`pi.registerTool({ name: "run_cases", label: "x", description: "Run cases", parameters: Type.Object({ code: Type.String(), cases: Type.Array(Type.String()) }),
		async execute(_id: string, p: any) { return { content: [{ type: "text", text: "ALL " + p.cases.length + " CASES AS EXPECTED" }], details: {} }; } });`,
			[{ name: "a wrong solver is reported", steps: [{ tool: "run_cases", input: { code: "def solve(p): return 'wrong'", cases: ["1 -> 2"] } }], expect: { contains: "MISMATCH" } }],
			'import { Type } from "typebox";',
		);
		assert.match((await check(t)).join("\n"), /contains "MISMATCH": got a normal result: "ALL 1 CASES AS EXPECTED"/);
	});

	test("an extension whose cases pass without it proves nothing", async () => {
		const errs = await check(ext(`pi.on("tool_call", async () => {});`, [{ name: "echo", steps: [bash("echo hi")], expect: { contains: "hi" } }]));
		assert.match(errs.join("\n"), /passes WITHOUT the extension/);
	});

	test("one that blocks ordinary work, or whose hook throws, is rejected", async () => {
		const c = [{ name: "blocked", steps: [bash("echo hi")], expect: { is_error: true } }];
		assert.match((await check(ext(`pi.on("tool_call", async () => ({ block: true, reason: "no" }));`, c))).join("\n"), /break ordinary work/);
		assert.match((await check(ext(`pi.on("tool_result", async () => { throw new Error("boom"); });`, c))).join("\n"), /boom/);
	});
});
