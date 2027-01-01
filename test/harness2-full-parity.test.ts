import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyOverlay, stripOwned } from "../src/agentdir.ts";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { Job, parseSelection } from "../src/engine.ts";
import { install, undo } from "../src/install.ts";
import { Library, parseReflectEdits } from "../src/library.ts";
import { Limiter } from "../src/proxy.ts";
import { renderDeliverable } from "../src/render.ts";
import { SUBAGENT_RUNNER_FILE } from "../src/subagent-runner.ts";
import { checkScripts, validate } from "../src/surface.ts";
import { readTree } from "../src/tree.ts";
import { rmrf } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-h2-parity-"));

test("C3/C5/C7 surfaces: MEMORY.md, sub_agents/<name>/AGENT.md, standalone scripts/, install/undo, and .placeholder ignore", async () => {
	const V = { forbidden: new Set<string>(), existingSkills: new Set<string>(), alwaysOnMax: 4000 };
	const good = {
		"APPEND_SYSTEM.md": "Check scripts/verify.py before finishing.\n",
		"MEMORY.md": "Always compare floats within 1e-6 tolerance.\n",
		"scripts/verify.py": "#!/usr/bin/env python3\nprint('ok')\n",
		"sub_agents/auditor/AGENT.md": "---\nmode: subagent\ndescription: Audits files read-only\n---\nInspect files and report exact line numbers.\n",
	};
	assert.deepEqual(validate(good, V), []);
	assert.deepEqual(await checkScripts(good), []);

	// Bad subagent & bad standalone script are rejected
	const bad = {
		"scripts/broken.py": "print('no shebang')\n",
		"sub_agents/bad/AGENT.md": "---\nmode: wrong\n---\n\n",
	};
	assert.ok(validate(bad, V).some((e) => e.includes("mode: subagent")));
	assert.ok((await checkScripts(bad)).some((e) => e.includes("scripts/broken.py") && e.includes("shebang")));

	// applyOverlay + stripOwned + install + undo round-trip
	const agent = tmp();
	try {
		writeFileSync(join(agent, "APPEND_SYSTEM.md"), "User personal rule.\n");
		const p: Paths = { agentDir: agent, state: join(agent, "pi-autoharness"), work: tmp() };
		install(p, good, "job-c357");
		const liveApp = readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8");
		assert.match(liveApp, /User personal rule\./);
		assert.match(liveApp, /## Domain Memory/);
		assert.match(liveApp, /1e-6 tolerance/);
		assert.match(liveApp, /## Harness Scripts/);
		assert.match(liveApp, new RegExp(`\`verify\\.py\`: \`${join(agent, "scripts", "verify.py").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``));
		assert.doesNotMatch(liveApp, /- `scripts\/verify\.py`/);
		assert.ok(existsSync(join(agent, "scripts", "verify.py")));
		assert.ok(existsSync(join(agent, "sub_agents", "auditor", "AGENT.md")));
		assert.ok(existsSync(join(agent, SUBAGENT_RUNNER_FILE)), "built-in SDK subagent runner auto-mounted");

		// undo restores exact original state
		undo(p);
		assert.equal(readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8").trim(), "User personal rule.");
		assert.equal(existsSync(join(agent, "scripts", "verify.py")), false);
		assert.equal(existsSync(join(agent, "sub_agents", "auditor", "AGENT.md")), false);
		assert.equal(existsSync(join(agent, SUBAGENT_RUNNER_FILE)), false);

		// applyOverlay + stripOwned round-trip independently of install/undo
		applyOverlay(agent, good);
		assert.ok(existsSync(join(agent, SUBAGENT_RUNNER_FILE)));
		stripOwned(agent, good);
		assert.equal(readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8").trim(), "User personal rule.");
		assert.equal(existsSync(join(agent, "scripts", "verify.py")), false);
		assert.equal(existsSync(join(agent, "sub_agents", "auditor", "AGENT.md")), false);
		assert.equal(existsSync(join(agent, SUBAGENT_RUNNER_FILE)), false);

		// Discovery .placeholder files are ignored by readTree
		const hdir = join(agent, "hcheck");
		mkdirSync(join(hdir, "scripts"), { recursive: true });
		writeFileSync(join(hdir, "scripts", ".placeholder"), "hint\n");
		assert.deepEqual(readTree(hdir), {});
	} finally {
		rmrf(agent);
	}
});

test("parseSelection parses Paper Appendix H ```choice blocks alongside legacy SELECT/KEEP_BASE", () => {
	const a = { "APPEND_SYSTEM.md": "A" };
	const b = { "APPEND_SYSTEM.md": "B" };
	const base = {};
	const appH = "<why>\nDELIVERY: candidate_B is complete.\n</why>\n\n```choice\ncandidate_B\n```\n";
	assert.deepEqual(parseSelection(appH, { candidate_A: a, candidate_B: b }, base), { chosen: "candidate_B", tree: b });
});

test("parseReflectEdits parses structured <edits> rows and defaults unknown verdicts to confounded", () => {
	const reply = `<edits>
component: skills/verify/SKILL.md
candidates: inv1, inv2
change: Added check step
observed: probe_inv1 caught error on turn 3
verdict: helped

component: APPEND_SYSTEM.md
candidates: dom1
change: Rewrote intro
observed: single noisy rollout
verdict: maybe
</edits>
NO_EXPERIENCE`;
	const rows = parseReflectEdits(reply);
	assert.equal(rows.length, 2);
	assert.equal(rows[0].verdict, "helped");
	assert.equal(rows[1].verdict, "confounded");

	// Also handles multiple separate <edits>...</edits> blocks (real-Pi reflector output shape).
	const multi = `<edits>\ncomponent: A\ncandidates: inv1\nchange: x\nobserved: y\nverdict: helped\n</edits>\n\n<edits>\ncomponent: B\ncandidates: dom1\nchange: p\nobserved: q\nverdict: hurt\n</edits>`;
	assert.equal(parseReflectEdits(multi).length, 2);

	const dir = tmp();
	try {
		const lib = new Library(dir);
		lib.recordEdits("t1", "job-1", rows);
		assert.equal(lib.entries().length, 0, "_edits must not show up as an active experience entry");
		assert.equal(lib.editsFor("t1")[0].rows.length, 2);
	} finally {
		rmrf(dir);
	}
});

test("renderDeliverable renders diffs and binary document placeholders with zero harness metadata", async () => {
	const ws = tmp();
	try {
		writeFileSync(join(ws, "report.pdf"), Buffer.from("%PDF-1.4 fake"));
		const md = await renderDeliverable({
			candidateId: "candidate_A",
			deliverableDiff: "--- /dev/null\n+++ b/report.pdf\n@@ -0,0 +1 @@\n+binary\n",
			workspaceDir: ws,
		});
		assert.match(md, /Candidate candidate_A/);
		assert.match(md, /report\.pdf/);
		assert.doesNotMatch(md, /APPEND_SYSTEM|toolErrors|budgetExceeded/);
	} finally {
		rmrf(ws);
	}
});

test("Full Harness² parallel k=2: k base runs, 2k scoped candidates, harness-blind Final Selection, and reflector <edits>", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-par.mjs");
	const selectorAudit = join(root, "selector-audit.json");
	const candCountFile = join(root, "cand-ids.log");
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
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage: { input: 50, output: 20, totalTokens: 70, cost: { total: 0 } } } });
};

function handle(prompt) {
  if (prompt.includes("INVARIANT editor")) {
    const m = /candidate (\\d+) of (\\d+)/.exec(prompt);
    const idx = m ? m[1] : "1";
    appendFileSync(${JSON.stringify(candCountFile)}, "inv" + idx + "\\n");
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "INV rule variant " + idx + "\\n");
    msgEnd("<notes>inv variant " + idx + "</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    const m = /candidate (\\d+) of (\\d+)/.exec(prompt);
    const idx = m ? m[1] : "1";
    appendFileSync(${JSON.stringify(candCountFile)}, "dom" + idx + "\\n");
    writeFileSync(join(cwd, "context/harness/MEMORY.md"), "Domain fact " + idx + "\\n");
    msgEnd("<notes>dom variant " + idx + "</notes>", [{ name: "write", args: { path: "context/harness/MEMORY.md" } }]);
  } else if (prompt.includes("Your role: COMPOSER")) {
    const m = /composer (\\d+) of (\\d+)/.exec(prompt);
    const j = m ? m[1] : "1";
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Composed variant " + j + "\\n");
    msgEnd("<notes>kept -> variant " + j + "</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("ANONYMIZED FINAL SELECTOR")) {
    const ctxDir = join(cwd, "context");
    const top = readdirSync(ctxDir).sort();
    const candDir = join(ctxDir, "candidates");
    const cands = readdirSync(candDir).filter((f) => f.endsWith(".md")).sort();
    writeFileSync(${JSON.stringify(selectorAudit)}, JSON.stringify({ top, cands }));
    const best = cands.map((f) => f.slice(0, -3)).find((id) => readFileSync(join(candDir, id + ".md"), "utf8").includes("WINNER_2")) ?? cands[0].slice(0, -3);
    msgEnd("<why>\\nDELIVERY: " + best + " has WINNER_2\\n</why>\\n\\n\`\`\`choice\\n" + best + "\\n\`\`\`", []);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    // Emit structured <edits> WITHOUT writing EXPERIENCE.md (NO_EXPERIENCE) to prove edit rows still persist!
    msgEnd("<edits>\\ncomponent: APPEND_SYSTEM.md\\ncandidates: inv1, inv2\\nchange: Added variant rule\\nobserved: comp_2 produced WINNER_2\\nverdict: helped\\n</edits>\\nNO_EXPERIENCE", []);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    const val = app.includes("Composed variant 2") ? "WINNER_2" : app.includes("Composed variant 1") ? "COMP_1" : "BASE_OUT";
    writeFileSync(join(cwd, "out.txt"), val + "\\n");
    msgEnd(val, [{ name: "write", args: { path: "out.txt" } }]);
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
		const job = new Job("full-par-k2", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", recursionK: 2, recursionMode: "parallel", probes: 1, sandbox: false, piCommand: [process.execPath, fakePi] },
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
			id: "t-par",
			kind: "folder" as const,
			fingerprint: () => "t-par",
			title: "par k=2",
			prompt: "Produce WINNER_2",
			hiddenMarkers: [],
			hiddenPaths: [],
			prepareWorkspace: async (ws: string) => {
				mkdirSync(ws, { recursive: true });
				return ws;
			},
			sourceForEditors: async (dst: string) => {
				mkdirSync(dst, { recursive: true });
			},
			deliverable: async (ws: string) => (existsSync(join(ws, "out.txt")) ? `--- /dev/null\n+++ b/out.txt\n@@ -0,0 +1 @@\n+${readFileSync(join(ws, "out.txt"), "utf8")}` : "(no changes)"),
			names: async () => [],
		};
		const solved = await job.solveTask(task);
		// 1. k=2 base executions ran (ref1 + ref2) even though probes=1
		assert.ok(existsSync(join(job.dir, "tasks", "t-par", "runs", "ref1", "meta.json")));
		assert.ok(existsSync(join(job.dir, "tasks", "t-par", "runs", "ref2", "meta.json")));
		// 2. 2k=4 independent scoped candidates ran (inv1, inv2, dom1, dom2)
		const proposed = readFileSync(candCountFile, "utf8").trim().split("\n").sort();
		assert.deepEqual(proposed, ["dom1", "dom2", "inv1", "inv2"]);
		// 3. Selector saw ONLY candidates, source, task.md (ZERO harness/, pool/, rollouts/, SUMMARY.md, library/)
		const audit = JSON.parse(readFileSync(selectorAudit, "utf8")) as { top: string[]; cands: string[] };
		assert.deepEqual(audit.top, ["candidates", "source", "task.md"]);
		assert.equal(audit.cands.length, 3, "selector compares base + 2 composed deliverables");
		assert.equal(readFileSync(join(solved.finalWorkspaceDir, "out.txt"), "utf8"), "WINNER_2\n");
		// 4. Reflector persisted structured <edits> even with NO_EXPERIENCE
		assert.equal(solved.summary.library, false);
		assert.equal(job.lib.editsFor("t-par").length, 1);
		assert.equal(job.lib.editsFor("t-par")[0].rows[0].verdict, "helped");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("Full Harness² sequential k=2: carries context/history/round_1/ and runs harness-blind Final Selection over base + checkpoints", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-seq-full.mjs");
	const sawHistory = join(root, "saw-history.json");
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
const agent = process.env.PI_CODING_AGENT_DIR ?? "";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage: { input: 50, output: 20, totalTokens: 70, cost: { total: 0 } } } });
};

function handle(prompt) {
  if (prompt.includes("INVARIANT editor")) {
    const cur = existsSync(join(cwd, "context/harness/APPEND_SYSTEM.md")) ? readFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "utf8") : "";
    const step = cur.includes("Checkpoint 1") ? 2 : 1;
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Inv Step " + step + "\\n");
    msgEnd("<notes>inv step " + step + "</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    msgEnd("<notes>KEEP_BASE -> none</notes>", []);
  } else if (prompt.includes("SEQUENTIAL COMPOSER")) {
    const isRound2 = prompt.includes("checkpoint 2 of 2");
    if (isRound2) {
      const h1 = join(cwd, "context/history/round_1");
      writeFileSync(${JSON.stringify(sawHistory)}, JSON.stringify({
        hasRound1: existsSync(h1),
        hasCheckpoint: existsSync(join(h1, "checkpoint/harness/APPEND_SYSTEM.md")),
        hasCandidates: existsSync(join(h1, "candidates")),
      }));
      writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Checkpoint 2 Final\\n");
    } else {
      writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Checkpoint 1\\n");
    }
    msgEnd("<notes>kept -> checkpoint</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("ANONYMIZED FINAL SELECTOR")) {
    const candDir = join(cwd, "context/candidates");
    const ids = readdirSync(candDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
    // Pick Checkpoint 2 deliverable
    const best = ids.find((id) => readFileSync(join(candDir, id + ".md"), "utf8").includes("SEQ_BEST_2")) ?? ids[0];
    msgEnd("<why>\\nDELIVERY: picked SEQ_BEST_2\\n</why>\\n\\n\`\`\`choice\\n" + best + "\\n\`\`\`", []);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    const val = app.includes("Checkpoint 2 Final") ? "SEQ_BEST_2" : app.includes("Checkpoint 1") ? "SEQ_CP_1" : "BASE_0";
    writeFileSync(join(cwd, "out.txt"), val + "\\n");
    msgEnd(val, [{ name: "write", args: { path: "out.txt" } }]);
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
		const job = new Job("full-seq-k2", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, worker: "fake/m", improver: "fake/m", recursionK: 2, recursionMode: "sequential", probes: 1, sandbox: false, piCommand: [process.execPath, fakePi] },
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
			id: "t-seq-full",
			kind: "folder" as const,
			fingerprint: () => "t-seq-full",
			title: "seq k=2",
			prompt: "Produce SEQ_BEST_2",
			hiddenMarkers: [],
			hiddenPaths: [],
			prepareWorkspace: async (ws: string) => {
				mkdirSync(ws, { recursive: true });
				return ws;
			},
			sourceForEditors: async (dst: string) => {
				mkdirSync(dst, { recursive: true });
			},
			deliverable: async (ws: string) => (existsSync(join(ws, "out.txt")) ? `--- /dev/null\n+++ b/out.txt\n@@ -0,0 +1 @@\n+${readFileSync(join(ws, "out.txt"), "utf8")}` : "(no changes)"),
			names: async () => [],
		};
		const solved = await job.solveTask(task, { library: null, write: false });
		assert.deepEqual(JSON.parse(readFileSync(sawHistory, "utf8")), { hasRound1: true, hasCheckpoint: true, hasCandidates: true });
		assert.ok(solved.summary.notes.select, "sequential k>1 ran Final Selection");
		assert.equal(readFileSync(join(solved.finalWorkspaceDir, "out.txt"), "utf8"), "SEQ_BEST_2\n");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("renderDeliverable emits Changed Files manifest and preserves every file header on oversized diffs", async () => {
	const bigBodyA = Array.from({ length: 400 }, (_, i) => `+line_a_${i}_${"x".repeat(60)}`).join("\n");
	const bigBodyB = Array.from({ length: 400 }, (_, i) => `+line_b_${i}_${"y".repeat(60)}`).join("\n");
	const diff = [
		"--- /dev/null",
		"+++ b/tests/test_alpha.py",
		"@@ -0,0 +1,400 @@",
		bigBodyA,
		"--- /dev/null",
		"+++ b/tests/test_beta.py",
		"@@ -0,0 +1,400 @@",
		bigBodyB,
		"--- /dev/null",
		"+++ b/tests/test_gamma.py",
		"@@ -0,0 +1,2 @@",
		"+assert True",
		"+print('ok')",
	].join("\n");
	const rendered = await renderDeliverable({ candidateId: "candidate_A", deliverableDiff: diff });
	assert.match(rendered, /## Changed Files/);
	assert.match(rendered, /`tests\/test_alpha\.py` \(\+400 \/ -0\)/);
	assert.match(rendered, /`tests\/test_beta\.py` \(\+400 \/ -0\)/);
	assert.match(rendered, /`tests\/test_gamma\.py` \(\+2 \/ -0\)/);
	// Every file header survives per-file truncation (middle file is never sliced away!)
	assert.ok(rendered.includes("+++ b/tests/test_alpha.py"));
	assert.ok(rendered.includes("+++ b/tests/test_beta.py"));
	assert.ok(rendered.includes("+++ b/tests/test_gamma.py"));
});
