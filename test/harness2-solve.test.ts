import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULTS } from "../src/config.ts";
import { formatPoolSummary, isUsableRun, Job, type RunMeta } from "../src/engine.ts";
import { Limiter } from "../src/proxy.ts";
import { rmrf } from "../src/util.ts";

function fakeMeta(over: Partial<RunMeta> = {}): RunMeta {
	return {
		label: "ref1",
		task: "t1",
		model: "fake/m",
		rc: 0,
		secs: 5,
		queueSecs: 0,
		requests: 1,
		cost: 0,
		toolCalls: 4,
		toolErrors: 0,
		tools: { read: 2, write: 2 },
		firstInputTokens: 1000,
		outputTokens: 1200,
		totalTokens: 5000,
		turns: 4,
		modelErrors: [],
		system: { sections: [], addendum: "", skills: [], chars: 0 },
		skillReads: 0,
		skillScriptRuns: 0,
		touched: ["a.py"],
		leaks: [],
		final: "done",
		...over,
	};
}

test("F11 isUsableRun and formatPoolSummary", () => {
	assert.equal(isUsableRun(fakeMeta()), true);
	assert.equal(isUsableRun(fakeMeta({ rc: "timeout" })), false);
	assert.equal(isUsableRun(fakeMeta({ rc: null })), false);
	assert.equal(isUsableRun(fakeMeta({ modelErrors: ["502"] })), false);
	assert.equal(isUsableRun(fakeMeta({ toolCalls: 0 })), false);
	assert.equal(isUsableRun(fakeMeta({ zeroSettle: true })), false);

	const summary = formatPoolSummary(
		[{ label: "ref1", meta: fakeMeta({ turns: 4, toolCalls: 5, toolErrors: 1, outputTokens: 2000 }), diffLines: 12 }],
		[
			{
				id: "inv1",
				runs: [
					{
						label: "probe_inv1",
						meta: fakeMeta({ turns: 20, toolCalls: 22, toolErrors: 2, outputTokens: 15000, budgetExceeded: "maxTurns", skillReads: 1 }),
						diffLines: 30,
					},
				],
			},
		],
	);
	assert.match(summary, /\| ref1 \| 0 \| 4 \| 5 \| 1 \| 2000 \| 5000 \| no \| 0 \| 12 \|/);
	assert.match(summary, /inv1: turns 4 -> 20 \(\+16\), toolCalls 5 -> 22 \(\+17\), toolErrors 1 -> 2 \(\+1\), outputTokens 2000 -> 15000 \(\+13000\), budgetExceeded 0\/1 -> 1\/1/);
});

test("True Harness² solveTask allows workspace facts, runs inv+dom + SUMMARY.md, returns final workspace, and feeds adaptTask", async () => {
	const root = join(tmpdir(), `pi-h2-${Date.now()}`);
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-pi.mjs");
	const sawSummary = join(root, "saw-summary.txt");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), '{"packages":[]}\n');
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');

	writeFileSync(
		fakePi,
		`import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const agent = process.env.PI_CODING_AGENT_DIR ?? "";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  emit({ type: "message_end", message: { role: "assistant", content, usage: { input: 100, output: 50, totalTokens: 150, cost: { total: 0 } } } });
};

function handle(prompt) {
  if (prompt.includes("Your scope: the INVARIANT editor")) {
    // Workspace-specific fact naming widget_engine.py MUST pass in taskScoped solveTask mode
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "# Rules\\nIn this workspace, verify widget_engine.py output.\\n");
    msgEnd("<notes>grounded workspace fact for widget_engine.py</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("Your scope: the DOMAIN editor")) {
    mkdirSync(join(cwd, "context/harness/skills/domain-check"), { recursive: true });
    writeFileSync(join(cwd, "context/harness/skills/domain-check/SKILL.md"), "---\\nname: domain-check\\ndescription: domain check\\n---\\nCheck edge cases.\\n");
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "# Rules\\nUse the \`domain-check\` skill when checking domain invariants.\\n");
    msgEnd("<notes>added domain-check skill</notes>", [{ name: "write", args: { path: "context/harness/skills/domain-check/SKILL.md" } }]);
  } else if (prompt.includes("Your role: COMPOSER")) {
    const sumPath = join(cwd, "context/SUMMARY.md");
    if (!existsSync(sumPath)) throw new Error("missing context/SUMMARY.md");
    writeFileSync(${JSON.stringify(sawSummary)}, readFileSync(sumPath, "utf8"));
    // Adopt inv1's harness directly
    const invApp = readFileSync(join(cwd, "context/pool/inv1/harness/APPEND_SYSTEM.md"), "utf8");
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), invApp);
    msgEnd("<notes>kept -> inv1 -> fixed widget_engine.py</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("ANONYMIZED FINAL SELECTOR")) {
    const candDir = join(cwd, "context/candidates");
    const ids = readdirSync(candDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
    const best = ids.find((id) => readFileSync(join(candDir, id + ".md"), "utf8").includes("MERGED_OK")) ?? ids[0];
    msgEnd("<why>\\nDELIVERY: picked MERGED_OK\\n</why>\\n\\n\`\`\`choice\\n" + best + "\\n\`\`\`", []);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    writeFileSync(join(cwd, "EXPERIENCE.md"), "## Domain\\npython-tools\\n\\n## Situation\\nDebugging python modules.\\n\\n## Lessons\\n1. **Verify output.** *Evidence*: ref1 vs probe_inv1. Confidence: high.\\n\\n## Components\\nAPPEND_SYSTEM.md\\n\\n## Unsupported\\nnone\\n");
    msgEnd("written", []);
  } else if (prompt.includes("fast task-conditioned harness adaptation")) {
    const idx = readFileSync(join(cwd, "context/library/INDEX.md"), "utf8");
    if (!idx.includes("t-solve")) throw new Error("library index missing t-solve");
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "# Adapted\\nVerify module output.\\n");
    msgEnd("<notes>reused t-solve -> APPEND_SYSTEM.md -> matching python task</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    const improved = app.includes("widget_engine.py") || app.includes("Verify module output");
    writeFileSync(join(cwd, "widget_engine.py"), improved ? "RESULT = 'GOOD'\\n" : "RESULT = 'BAD'\\n");
    msgEnd(improved ? "fixed" : "initial", [{ name: "write", args: { path: "widget_engine.py" } }]);
  }
}

if (!isRpc) {
  handle(process.argv[process.argv.length - 1] ?? "");
} else {
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const cmd = JSON.parse(line);
      if (cmd.type === "prompt") {
        emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        handle(String(cmd.message ?? ""));
        emit({ type: "agent_settled" });
      }
    }
  });
}
`,
	);

	const limiter = new Limiter(() => 4);
	await limiter.start();
	try {
		const job = new Job("h2-test", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: {
				...DEFAULTS,
				worker: "fake/m",
				improver: "fake/m",
				sandbox: false,
				piCommand: [process.execPath, fakePi],
				workerTimeoutSec: 30,
				editorTimeoutSec: 30,
			},
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await job.init();

		const mkTask = (id: string) => ({
			id,
			kind: "folder" as const,
			fingerprint: () => id,
			title: id,
			prompt: "Fix widget_engine.py",
			hiddenMarkers: [],
			hiddenPaths: [],
			prepareWorkspace: async (wsRoot: string) => {
				mkdirSync(wsRoot, { recursive: true });
				writeFileSync(join(wsRoot, "widget_engine.py"), "RESULT = 'INIT'\n");
				return wsRoot;
			},
			sourceForEditors: async (dst: string) => {
				mkdirSync(dst, { recursive: true });
				writeFileSync(join(dst, "widget_engine.py"), "RESULT = 'INIT'\n");
			},
			deliverable: async (wsRoot: string) => readFileSync(join(wsRoot, "widget_engine.py"), "utf8"),
			names: async () => ["widget_engine.py"],
		});

		// 1. solveTask: inv+dom run, workspace fact allowed, SUMMARY.md written, finalWorkspaceDir has GOOD result, library updated
		const solved = await job.solveTask(mkTask("t-solve"));
		assert.equal(solved.keepBase, false);
		assert.equal(solved.summary.library, true);
		assert.equal(existsSync(sawSummary), true);
		assert.match(readFileSync(sawSummary, "utf8"), /inv1 \(probe\)/);
		assert.match(readFileSync(sawSummary, "utf8"), /dom1 \(probe\)/);
		assert.equal(readFileSync(join(solved.finalWorkspaceDir, "widget_engine.py"), "utf8"), "RESULT = 'GOOD'\n");

		// 2. adaptTask on a second task reads t-solve from the library and produces GOOD result in 1 shot
		const adapted = await job.adaptTask(mkTask("t-adapt"));
		assert.equal(adapted.keepBase, false);
		assert.equal(readFileSync(join(adapted.finalWorkspaceDir, "widget_engine.py"), "utf8"), "RESULT = 'GOOD'\n");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("F10 mechanical safeguard falls back from a degraded merged final1 to the clean winning probe", async () => {
	const root = join(tmpdir(), `pi-h2-f10-${Date.now()}`);
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-pi.mjs");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), '{"packages":[]}\n');
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');

	writeFileSync(
		fakePi,
		`import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const agent = process.env.PI_CODING_AGENT_DIR ?? "";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const msgEnd = (text, calls = [], usage = { input: 100, output: 50, totalTokens: 150, cost: { total: 0 } }) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  emit({ type: "message_end", message: { role: "assistant", content, usage } });
};

function handle(prompt) {
  if (prompt.includes("Your scope: the INVARIANT editor")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "# Clean Probe\\nUse clean script.\\n");
    msgEnd("<notes>added clean probe</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("Your scope: the DOMAIN editor")) {
    msgEnd("<notes>KEEP_BASE -> nothing</notes>", []);
  } else if (prompt.includes("Your role: COMPOSER")) {
    // Emit a merged/modified harness that differs from inv1 so final1 runs
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "# Merged Broken\\nUse clean script + extra bloat.\\n");
    msgEnd("<notes>revised -> APPEND_SYSTEM.md -> merged</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("ANONYMIZED FINAL SELECTOR")) {
    const candDir = join(cwd, "context/candidates");
    const ids = readdirSync(candDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
    const best = ids.find((id) => readFileSync(join(candDir, id + ".md"), "utf8").includes("MERGED_OK")) ?? ids[0];
    msgEnd("<why>\\nDELIVERY: picked MERGED_OK\\n</why>\\n\\n\`\`\`choice\\n" + best + "\\n\`\`\`", []);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    msgEnd("NO_EXPERIENCE", []);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    if (app.includes("Merged Broken")) {
      // Simulate final1 hitting maxOutputTokens (budgetExceeded) with broken code
      writeFileSync(join(cwd, "out.txt"), "BROKEN_FINAL\\n");
      msgEnd("capped", [{ name: "write", args: { path: "out.txt" } }], { input: 100, output: 50000, totalTokens: 50100, cost: { total: 0 } });
    } else if (app.includes("Clean Probe")) {
      writeFileSync(join(cwd, "out.txt"), "CLEAN_PROBE\\n");
      msgEnd("clean", [{ name: "write", args: { path: "out.txt" } }]);
    } else {
      writeFileSync(join(cwd, "out.txt"), "BASE_REF\\n");
      msgEnd("base", [{ name: "write", args: { path: "out.txt" } }]);
    }
  }
}

if (!isRpc) {
  handle(process.argv[process.argv.length - 1] ?? "");
} else {
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const cmd = JSON.parse(line);
      if (cmd.type === "prompt") {
        emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        handle(String(cmd.message ?? ""));
        emit({ type: "agent_settled" });
      }
    }
  });
}
`,
	);

	const limiter = new Limiter(() => 4);
	await limiter.start();
	try {
		const job = new Job("h2-f10-test", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: {
				...DEFAULTS,
				worker: "fake/m",
				improver: "fake/m",
				sandbox: false,
				piCommand: [process.execPath, fakePi],
				workerMaxOutputTokens: 1000,
				workerTimeoutSec: 30,
				editorTimeoutSec: 30,
			},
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
			id: "t-f10",
			kind: "folder" as const,
			fingerprint: () => "t-f10",
			title: "f10 test",
			prompt: "Write out.txt",
			hiddenMarkers: [],
			hiddenPaths: [],
			prepareWorkspace: async (wsRoot: string) => {
				mkdirSync(wsRoot, { recursive: true });
				return wsRoot;
			},
			sourceForEditors: async (dst: string) => {
				mkdirSync(dst, { recursive: true });
			},
			deliverable: async (wsRoot: string) => readFileSync(join(wsRoot, "out.txt"), "utf8"),
			names: async () => [],
		};
		const solved = await job.solveTask(task, { library: null, write: false });
		assert.equal(solved.finalLabel, "probe_inv1");
		assert.equal(readFileSync(join(solved.finalWorkspaceDir, "out.txt"), "utf8"), "CLEAN_PROBE\n");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("k=2 parallel recursion with 1 unique novel composition runs final1 instead of ENOENT on unprobed comp_1", async () => {
	const root = join(tmpdir(), `pi-h2-k2-uniq1-${Date.now()}`);
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-pi.mjs");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), '{"packages":[]}\n');
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');

	writeFileSync(
		fakePi,
		`import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const agent = process.env.PI_CODING_AGENT_DIR ?? "";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  emit({ type: "message_end", message: { role: "assistant", content, usage: { input: 100, output: 50, totalTokens: 150, cost: { total: 0 } } } });
};

function handle(prompt) {
  if (prompt.includes("Your scope: the INVARIANT editor")) {
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "# Inv Rule\\n");
    msgEnd("<notes>added inv</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("Your scope: the DOMAIN editor")) {
    msgEnd("<notes>KEEP_BASE -> none</notes>", []);
  } else if (prompt.includes("composer 1 of 2")) {
    // Composer 1 writes a novel merged tree (not equal to inv1)
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "# Novel Merged Rule\\n");
    msgEnd("<notes>revised -> APPEND_SYSTEM.md -> refined</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("composer 2 of 2")) {
    // Composer 2 keeps base -> uniqueComps has length 1 with an unprobed novel tree!
    msgEnd("<notes>KEEP_BASE -> none</notes>", []);
  } else if (prompt.includes("ANONYMIZED FINAL SELECTOR")) {
    const candDir = join(cwd, "context/candidates");
    const ids = readdirSync(candDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
    const best = ids.find((id) => readFileSync(join(candDir, id + ".md"), "utf8").includes("MERGED_OK")) ?? ids[0];
    msgEnd("<why>\\nDELIVERY: picked MERGED_OK\\n</why>\\n\\n\`\`\`choice\\n" + best + "\\n\`\`\`", []);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    msgEnd("NO_EXPERIENCE", []);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    writeFileSync(join(cwd, "out.txt"), app.includes("Novel Merged") ? "MERGED_OK\\n" : "OTHER\\n");
    msgEnd("done", [{ name: "write", args: { path: "out.txt" } }]);
  }
}

if (!isRpc) {
  handle(process.argv[process.argv.length - 1] ?? "");
} else {
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const cmd = JSON.parse(line);
      if (cmd.type === "prompt") {
        emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        handle(String(cmd.message ?? ""));
        emit({ type: "agent_settled" });
      }
    }
  });
}
`,
	);

	const limiter = new Limiter(() => 4);
	await limiter.start();
	try {
		const job = new Job("h2-k2-uniq1", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: {
				...DEFAULTS,
				worker: "fake/m",
				improver: "fake/m",
				recursionK: 2,
				recursionMode: "parallel",
				sandbox: false,
				piCommand: [process.execPath, fakePi],
				workerTimeoutSec: 30,
				editorTimeoutSec: 30,
			},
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
			id: "t-k2-u1",
			kind: "folder" as const,
			fingerprint: () => "t-k2-u1",
			title: "k2 uniq1",
			prompt: "Write out.txt",
			hiddenMarkers: [],
			hiddenPaths: [],
			prepareWorkspace: async (wsRoot: string) => {
				mkdirSync(wsRoot, { recursive: true });
				return wsRoot;
			},
			sourceForEditors: async (dst: string) => {
				mkdirSync(dst, { recursive: true });
			},
			deliverable: async (wsRoot: string) => readFileSync(join(wsRoot, "out.txt"), "utf8"),
			names: async () => [],
		};
		const solved = await job.solveTask(task, { library: null, write: true });
		assert.equal(solved.finalLabel, "comp_1");
		assert.equal(readFileSync(join(solved.finalWorkspaceDir, "out.txt"), "utf8"), "MERGED_OK\n");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});
