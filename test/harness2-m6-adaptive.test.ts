import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decideAdaptiveBudget, DEFAULT_ADAPTIVE_POLICY, isDeliverableEmpty } from "../src/adaptive.ts";
import { DEFAULTS } from "../src/config.ts";
import { Job, type RunMeta } from "../src/engine.ts";
import { Limiter } from "../src/proxy.ts";
import { rmrf } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-h2-m6-"));

function mkMeta(over: Partial<RunMeta> = {}): RunMeta {
	return {
		label: "ref1",
		task: "t1",
		model: "fake/m",
		rc: 0,
		secs: 10,
		queueSecs: 0,
		requests: 4,
		cost: 0,
		toolCalls: 5,
		toolErrors: 0,
		tools: { read: 2, write: 2, bash: 1 },
		firstInputTokens: 1000,
		outputTokens: 8000,
		totalTokens: 15000,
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

test("M6 decideAdaptiveBudget: fast_exit, standard, and failure-triggered escalation", () => {
	const policy = { ...DEFAULT_ADAPTIVE_POLICY, baseK: 1, baseProbes: 1 };

	assert.equal(isDeliverableEmpty(""), true);
	assert.equal(isDeliverableEmpty(" (no changes)\n"), true);
	assert.equal(isDeliverableEmpty("+++ b/a.py"), false);

	// 1. Clean fast zero-error run -> fast_exit
	const fast = decideAdaptiveBudget(
		{ meta: mkMeta({ turns: 4, toolErrors: 0, outputTokens: 8000 }), deliverableEmpty: false, maxTurns: 35, maxOutputTokens: 40000 },
		policy,
		"parallel",
	);
	assert.equal(fast.action, "fast_exit");
	assert.equal(fast.effectiveK, 0);

	// 1a. Crisp 3-call inspect/edit/verify run (e.g. read+edit+bash or bash*2+edit) -> fast_exit
	const threeCall = decideAdaptiveBudget(
		{
			meta: mkMeta({ turns: 4, toolCalls: 3, toolErrors: 0, tools: { bash: 2, edit: 1 }, outputTokens: 600 }),
			deliverableEmpty: false,
			maxTurns: 35,
			maxOutputTokens: 40000,
		},
		policy,
		"parallel",
	);
	assert.equal(threeCall.action, "fast_exit");
	assert.equal(threeCall.effectiveK, 0);

	// 1b. Premature stop (only 2 tool calls or zero shell checks) must NOT fast-exit -> stays at standard k=1
	const premature = decideAdaptiveBudget(
		{
			meta: mkMeta({ turns: 3, toolCalls: 2, toolErrors: 0, tools: { read: 1, write: 1 }, outputTokens: 5000 }),
			deliverableEmpty: false,
			maxTurns: 35,
			maxOutputTokens: 40000,
		},
		policy,
		"parallel",
	);
	assert.equal(premature.action, "standard");
	assert.equal(premature.effectiveK, 1);

	const noShell = decideAdaptiveBudget(
		{
			meta: mkMeta({ turns: 4, toolCalls: 3, toolErrors: 0, tools: { read: 2, edit: 1 }, outputTokens: 1000 }),
			deliverableEmpty: false,
			maxTurns: 35,
			maxOutputTokens: 40000,
		},
		policy,
		"parallel",
	);
	assert.equal(noShell.action, "standard");
	assert.equal(noShell.effectiveK, 1);

	// 2. Empty deliverable NEVER fast-exits -> escalates to k=2 parallel
	const empty = decideAdaptiveBudget(
		{ meta: mkMeta({ turns: 2, toolErrors: 0, outputTokens: 1000 }), deliverableEmpty: true, maxTurns: 35, maxOutputTokens: 40000 },
		policy,
		"sequential",
	);
	assert.equal(empty.action, "escalate");
	assert.equal(empty.effectiveK, 2);
	assert.equal(empty.effectiveMode, "parallel");

	// 3. Budget cutoff -> escalates to k=2 parallel
	const bud = decideAdaptiveBudget(
		{
			meta: mkMeta({ turns: 11, toolErrors: 1, outputTokens: 41000, budgetExceeded: "maxOutputTokens (41000/40000)" }),
			deliverableEmpty: false,
			maxTurns: 35,
			maxOutputTokens: 40000,
		},
		policy,
		"parallel",
	);
	assert.equal(bud.action, "escalate");
	assert.equal(bud.effectiveK, 2);
	assert.ok(bud.reasons.some((r) => r.includes("budgetExceeded")));

	// 4. High tool errors -> escalates
	const errs = decideAdaptiveBudget(
		{ meta: mkMeta({ turns: 6, toolErrors: 3, outputTokens: 12000 }), deliverableEmpty: false, maxTurns: 35, maxOutputTokens: 40000 },
		policy,
		"parallel",
	);
	assert.equal(errs.action, "escalate");
	assert.equal(errs.effectiveK, 2);

	// 5. High output pressure (>= 75% of cap) even without hitting cap -> escalates
	const pressure = decideAdaptiveBudget(
		{ meta: mkMeta({ turns: 8, toolErrors: 0, outputTokens: 32000 }), deliverableEmpty: false, maxTurns: 35, maxOutputTokens: 40000 },
		policy,
		"parallel",
	);
	assert.equal(pressure.action, "escalate");

	// 6. Moderate run (7 turns, 1 error, normal output) -> stays at standard k=1
	const std = decideAdaptiveBudget(
		{ meta: mkMeta({ turns: 7, toolErrors: 1, outputTokens: 15000 }), deliverableEmpty: false, maxTurns: 35, maxOutputTokens: 40000 },
		policy,
		"parallel",
	);
	assert.equal(std.action, "standard");
	assert.equal(std.effectiveK, 1);
	assert.equal(std.effectiveProbes, 1);
});

test("M6 end-to-end: adaptiveBudget fast-exits clean runs with 0 editors and escalates budget-hit runs to parallel k=2", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-m6.mjs");
	const editorLog = join(root, "editors.log");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), "{}\n");
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');

	writeFileSync(
		fakePi,
		`import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const isRpc = process.argv.includes("rpc");
const cwd = process.cwd();
const agent = process.env.PI_CODING_AGENT_DIR ?? "";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = [], usage = { input: 50, output: 100, totalTokens: 150, cost: { total: 0 } }) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage } });
};

function handle(prompt) {
  if (prompt.includes("INVARIANT editor")) {
    const m = /candidate (\\d+) of (\\d+)/.exec(prompt);
    const idx = m ? m[1] : "1";
    appendFileSync(${JSON.stringify(editorLog)}, "inv" + idx + "\\n");
    writeFileSync(join(cwd, "context/harness/TOOL_GUIDANCE.md"), "Inv rule " + idx + "\\n");
    msgEnd("<notes>inv " + idx + "</notes>", [{ name: "write", args: { path: "context/harness/TOOL_GUIDANCE.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    const m = /candidate (\\d+) of (\\d+)/.exec(prompt);
    const idx = m ? m[1] : "1";
    appendFileSync(${JSON.stringify(editorLog)}, "dom" + idx + "\\n");
    writeFileSync(join(cwd, "context/harness/GUARDRAILS.md"), "Dom rule " + idx + "\\n");
    msgEnd("<notes>dom " + idx + "</notes>", [{ name: "write", args: { path: "context/harness/GUARDRAILS.md" } }]);
  } else if (prompt.includes("Your role: COMPOSER")) {
    const m = /composer (\\d+) of (\\d+)/.exec(prompt);
    const j = m ? m[1] : "1";
    appendFileSync(${JSON.stringify(editorLog)}, "compose" + j + "\\n");
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Escalated variant " + j + "\\n");
    msgEnd("<notes>kept -> variant " + j + "</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("ANONYMIZED FINAL SELECTOR")) {
    appendFileSync(${JSON.stringify(editorLog)}, "select\\n");
    const candDir = join(cwd, "context/candidates");
    const ids = readdirSync(candDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
    const best = ids.find((id) => readFileSync(join(candDir, id + ".md"), "utf8").includes("ESCALATED_WIN")) ?? ids[0];
    msgEnd("<why>\\nDELIVERY: picked ESCALATED_WIN\\n</why>\\n\\n\`\`\`choice\\n" + best + "\\n\`\`\`", [{ name: "read", args: { path: "context/candidates/" + best + ".md" } }]);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    msgEnd("NO_EXPERIENCE", []);
  } else if (prompt.includes("EASY_TASK")) {
    writeFileSync(join(cwd, "out.txt"), "EASY_CLEAN\\n");
    msgEnd("easy done", [
      { name: "read", args: { path: "a" } },
      { name: "read", args: { path: "b" } },
      { name: "write", args: { path: "out.txt" } },
      { name: "bash", args: { command: "test -f out.txt" } },
    ], { input: 50, output: 100, totalTokens: 150, cost: { total: 0 } });
  } else {
    // HARD_TASK: base hits workerMaxOutputTokens (1000); escalated variant 2 succeeds cleanly under cap
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    if (app.includes("Escalated variant 2")) {
      writeFileSync(join(cwd, "out.txt"), "ESCALATED_WIN\\n");
      msgEnd("win", [{ name: "write", args: { path: "out.txt" } }], { input: 50, output: 200, totalTokens: 250, cost: { total: 0 } });
    } else if (app.includes("Escalated variant 1")) {
      writeFileSync(join(cwd, "out.txt"), "VARIANT_1\\n");
      msgEnd("v1", [{ name: "write", args: { path: "out.txt" } }], { input: 50, output: 200, totalTokens: 250, cost: { total: 0 } });
    } else {
      writeFileSync(join(cwd, "out.txt"), "CAPPED_BASE\\n");
      msgEnd("capped", [{ name: "write", args: { path: "out.txt" } }], { input: 50, output: 5000, totalTokens: 5050, cost: { total: 0 } });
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
	const mkTask = (id: string, prompt: string) => ({
		id,
		kind: "folder" as const,
		fingerprint: () => id,
		title: id,
		prompt,
		hiddenMarkers: [],
		hiddenPaths: [],
		prepareWorkspace: async (ws: string) => {
			mkdirSync(ws, { recursive: true });
			return ws;
		},
		sourceForEditors: async (dst: string) => {
			mkdirSync(dst, { recursive: true });
		},
		deliverable: async (ws: string) =>
			existsSync(join(ws, "out.txt")) ? `--- /dev/null\n+++ b/out.txt\n@@ -0,0 +1 @@\n+${readFileSync(join(ws, "out.txt"), "utf8")}` : "(no changes)",
		names: async () => [],
	});

	try {
		const job = new Job("m6-adaptive-e2e", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: {
				...DEFAULTS,
				worker: "fake/m",
				improver: "fake/m",
				recursionK: 1,
				adaptiveBudget: true,
				adaptiveMaxK: 2,
				workerMaxOutputTokens: 1000,
				sandbox: false,
				piCommand: [process.execPath, fakePi],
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

		// 1. Clean fast task -> fast_exit with ZERO editor calls
		const easy = await job.solveTask(mkTask("t-easy", "EASY_TASK"), { library: null, write: false });
		assert.equal(easy.keepBase, true);
		assert.equal(easy.summary.adaptive?.action, "fast_exit");
		assert.equal(easy.summary.adaptive?.effectiveK, 0);
		assert.equal(existsSync(editorLog), false, "fast_exit must invoke ZERO editors");
		assert.equal(readFileSync(join(easy.finalWorkspaceDir, "out.txt"), "utf8"), "EASY_CLEAN\n");

		// 2. Hard budget-hit task -> escalates k=1 -> k=2 parallel (ref2 + 4 editors + 2 composers + blind selector)
		const hard = await job.solveTask(mkTask("t-hard", "HARD_TASK"), { library: null, write: false });
		assert.equal(hard.keepBase, false);
		assert.equal(hard.summary.adaptive?.action, "escalate");
		assert.equal(hard.summary.adaptive?.effectiveK, 2);
		assert.ok(existsSync(join(job.dir, "tasks", "t-hard", "runs", "ref2", "meta.json")), "escalated k=2 ran ref2");
		const editorsRan = readFileSync(editorLog, "utf8").trim().split("\n").sort();
		assert.deepEqual(editorsRan, ["compose1", "compose2", "dom1", "dom2", "inv1", "inv2", "select"]);
		assert.equal(readFileSync(join(hard.finalWorkspaceDir, "out.txt"), "utf8"), "ESCALATED_WIN\n");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});
