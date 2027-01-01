import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyOverlay, stripOwned } from "../src/agentdir.ts";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { Job } from "../src/engine.ts";
import { activeOverlay, install, undo } from "../src/install.ts";
import { Library } from "../src/library.ts";
import { Limiter } from "../src/proxy.ts";
import { validate } from "../src/surface.ts";
import { rmrf } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-h2-m4-"));

test("M4.1: Library aggregates <edits> into INDEX.md track record and EDITS.md with strict leave-one-out exclusion", () => {
	const dir = tmp();
	try {
		const lib = new Library(dir);
		lib.recordEdits("task-a", "job-1", [
			{
				component: "TOOL_GUIDANCE.md",
				candidates: "inv1",
				change: "Added bounded retry cap for failing grep",
				observed: "probe_inv1 cut tool errors 5 -> 1",
				verdict: "helped",
			},
			{
				component: "APPEND_SYSTEM.md (dom1 variant)",
				candidates: "dom1",
				change: "Added verbose checklist",
				observed: "probe_dom1 hit maxTurns",
				verdict: "hurt",
			},
		]);
		lib.recordEdits("task-b", "job-2", [
			{
				component: "APPEND_SYSTEM.md",
				candidates: "inv1",
				change: "Added style reminder",
				observed: "no rollout change",
				verdict: "no observed effect",
			},
			{
				component: "TOOL_GUIDANCE.md",
				candidates: "inv1",
				change: "Clarified python3 -m unittest flag",
				observed: "probe_inv1 passed tests on turn 4",
				verdict: "helped",
			},
		]);

		// Global stats aggregate across both tasks, sorted by decisive signal (helped + hurt)
		const stats = lib.editStats();
		assert.equal(stats.length, 2);
		const toolRow = stats.find((s) => s.component === "TOOL_GUIDANCE.md");
		const appRow = stats.find((s) => s.component === "APPEND_SYSTEM.md");
		assert.ok(toolRow && appRow);
		assert.equal(toolRow.helped, 2);
		assert.equal(toolRow.tasks.length, 2);
		assert.equal(appRow.hurt, 1);
		assert.equal(appRow.noEffect, 1);

		// Leave-one-out exclusion hides task-a's own records when exporting for task-a
		const dst = join(dir, "export-for-a");
		lib.exportTo(dst, ["task-a"]);
		const idxA = readFileSync(join(dst, "INDEX.md"), "utf8");
		const editsA = readFileSync(join(dst, "EDITS.md"), "utf8");
		assert.match(idxA, /## Component edit track record/);
		assert.match(idxA, /`TOOL_GUIDANCE\.md`: 1 helped _\(1 task\)_/);
		assert.doesNotMatch(idxA, /1 hurt/, "task-a's own hurt record must be excluded from task-a's index");
		assert.match(editsA, /task-b/);
		assert.doesNotMatch(editsA, /task-a/);

		// On-disk INDEX.md updated automatically by recordEdits()
		const diskIdx = readFileSync(join(dir, "INDEX.md"), "utf8");
		assert.match(diskIdx, /`TOOL_GUIDANCE\.md`: 2 helped _\(2 tasks\)_/);
		assert.match(diskIdx, /`APPEND_SYSTEM\.md`: 1 hurt, 1 no observed effect _\(2 tasks\)_/);
	} finally {
		rmrf(dir);
	}
});

test("M4.1 end-to-end: editors and reflector receive INDEX.md track record and EDITS.md from earlier NO_EXPERIENCE task", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-m4-edits.mjs");
	const seenByT2 = join(root, "seen-by-t2.json");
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
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const msgEnd = (text, calls = []) => {
  const content = calls.map((c, i) => ({ type: "toolCall", id: "c" + i, name: c.name, arguments: c.args }));
  if (text) content.push({ type: "text", text });
  out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content, usage: { input: 50, output: 20, totalTokens: 70, cost: { total: 0 } } } });
};

function handle(prompt) {
  if (prompt.includes("INVARIANT editor")) {
    const taskTxt = readFileSync(join(cwd, "context/task.md"), "utf8");
    if (taskTxt.includes("TASK_TWO")) {
      const idx = readFileSync(join(cwd, "context/library/INDEX.md"), "utf8");
      const hasEdits = existsSync(join(cwd, "context/library/EDITS.md"));
      const edits = hasEdits ? readFileSync(join(cwd, "context/library/EDITS.md"), "utf8") : "";
      writeFileSync(${JSON.stringify(seenByT2)}, JSON.stringify({ idx, hasEdits, edits }));
    }
    writeFileSync(join(cwd, "context/harness/TOOL_GUIDANCE.md"), "Bound retries to 1.\\n");
    msgEnd("<notes>added tool guidance</notes>", [{ name: "write", args: { path: "context/harness/TOOL_GUIDANCE.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    msgEnd("<notes>KEEP_BASE -> none</notes>", []);
  } else if (prompt.includes("Your role: COMPOSER")) {
    const tg = readFileSync(join(cwd, "context/pool/inv1/harness/TOOL_GUIDANCE.md"), "utf8");
    writeFileSync(join(cwd, "context/harness/TOOL_GUIDANCE.md"), tg);
    msgEnd("<notes>kept -> TOOL_GUIDANCE.md -> probe improved</notes>", [{ name: "write", args: { path: "context/harness/TOOL_GUIDANCE.md" } }]);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    const taskTxt = readFileSync(join(cwd, "context/record/task.md"), "utf8");
    if (taskTxt.includes("TASK_TWO")) {
      const prev = existsSync(${JSON.stringify(seenByT2)}) ? JSON.parse(readFileSync(${JSON.stringify(seenByT2)}, "utf8")) : {};
      prev.reflectHasEdits = existsSync(join(cwd, "context/library/EDITS.md"));
      prev.reflectIdx = readFileSync(join(cwd, "context/library/INDEX.md"), "utf8");
      writeFileSync(${JSON.stringify(seenByT2)}, JSON.stringify(prev));
    }
    msgEnd("<edits>\\ncomponent: TOOL_GUIDANCE.md\\ncandidates: inv1\\nchange: Bounded retries\\nobserved: cut errors\\nverdict: hurt\\n</edits>\\nNO_EXPERIENCE", []);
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

	const limiter = new Limiter(() => 4);
	await limiter.start();
	try {
		const job = new Job("m4-edits-e2e", {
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
			deliverable: async (ws: string) => (existsSync(join(ws, "out.txt")) ? readFileSync(join(ws, "out.txt"), "utf8") : "(no changes)"),
			names: async () => [],
		});

		const r1 = await job.solveTask(mkTask("t-one", "TASK_ONE"));
		assert.equal(r1.summary.library, false, "task 1 emitted NO_EXPERIENCE");
		assert.equal(job.lib.editsFor("t-one").length, 1);

		await job.solveTask(mkTask("t-two", "TASK_TWO"));
		const seen = JSON.parse(readFileSync(seenByT2, "utf8")) as {
			idx: string;
			hasEdits: boolean;
			edits: string;
			reflectHasEdits: boolean;
			reflectIdx: string;
		};
		assert.equal(seen.hasEdits, true, "task 2 editor received EDITS.md");
		assert.match(seen.idx, /`TOOL_GUIDANCE\.md`: 1 hurt/);
		assert.match(seen.edits, /t-one/);
		assert.match(seen.edits, /Bounded retries/);
		assert.equal(seen.reflectHasEdits, true, "task 2 reflector also received EDITS.md");
		assert.match(seen.reflectIdx, /`TOOL_GUIDANCE\.md`: 1 hurt/);
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("M4.2: k=1 harness-blind Final Selection catches silent regression on novel final1 and respects off/novel/always", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-m4-k1sel.mjs");
	const auditPath = join(root, "selector-audit.json");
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
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Inv Rule\\n");
    msgEnd("<notes>added inv</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    msgEnd("<notes>KEEP_BASE -> none</notes>", []);
  } else if (prompt.includes("Your role: COMPOSER")) {
    const taskTxt = readFileSync(join(cwd, "context/task.md"), "utf8");
    if (taskTxt.includes("REUSE_PROBE")) {
      writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Inv Rule\\n");
      msgEnd("<notes>kept -> inv1</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
    } else {
      // Novel merged harness (differs from inv1) -> triggers final1
      writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), "Novel Merged Rule\\n");
      msgEnd("<notes>revised -> APPEND_SYSTEM.md -> merged</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
    }
  } else if (prompt.includes("ANONYMIZED FINAL SELECTOR")) {
    const ctxDir = join(cwd, "context");
    const top = readdirSync(ctxDir).sort();
    const candDir = join(ctxDir, "candidates");
    const ids = readdirSync(candDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
    writeFileSync(${JSON.stringify(auditPath)}, JSON.stringify({ top, ids }));
    // Always pick the candidate whose deliverable contains GOOD_RESULT
    const best = ids.find((id) => readFileSync(join(candDir, id + ".md"), "utf8").includes("GOOD_RESULT")) ?? ids[0];
    msgEnd("<why>\\nFIDELITY: picked GOOD_RESULT\\n</why>\\n\\n\`\`\`choice\\n" + best + "\\n\`\`\`", []);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    msgEnd("NO_EXPERIENCE", []);
  } else {
    const app = existsSync(join(agent, "APPEND_SYSTEM.md")) ? readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8") : "";
    let val;
    if (prompt.includes("RESCUE_PROBE")) {
      // Base and novel merged final1 both fail softly; inv1 probe already delivered GOOD_RESULT!
      val = app.includes("Inv Rule") ? "GOOD_RESULT" : app.includes("Novel Merged") ? "SILENT_REGRESSION" : "BAD_BASE";
    } else {
      // Base produces GOOD_RESULT; novel merge silently regresses to SILENT_REGRESSION (clean exit, no budget cap!)
      val = app.includes("Novel Merged") ? "SILENT_REGRESSION" : app.includes("Inv Rule") ? "PROBE_REGRESSION" : "GOOD_RESULT";
    }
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
		// 1. Default ("novel"): novel merged final1 silently regresses -> blind selector catches it and reverts to ref1
		const jobNovel = new Job("m4-k1-novel", {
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
		await jobNovel.init();
		const resNovel = await jobNovel.solveTask(mkTask("t-novel-reg", "NOVEL_MERGE"), { library: null, write: false });
		assert.equal(resNovel.keepBase, true, "blind selector reverted silently regressed novel merge back to base");
		assert.equal(resNovel.finalLabel, "ref1");
		assert.equal(readFileSync(join(resNovel.finalWorkspaceDir, "out.txt"), "utf8"), "GOOD_RESULT\n");
		assert.ok(resNovel.summary.notes.select_k1);
		const audit = JSON.parse(readFileSync(auditPath, "utf8")) as { top: string[]; ids: string[] };
		assert.deepEqual(audit.top, ["candidates", "source", "task.md"], "k=1 selector is strictly harness-blind");
		assert.equal(audit.ids.length, 3, "compares [base, final1, ...cleanProbes] so a proven probe is never lost");

		// 2. "off": skips blind selector on novel merge
		const jobOff = new Job("m4-k1-off", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, finalSelectAtK1: "off", worker: "fake/m", improver: "fake/m", sandbox: false, piCommand: [process.execPath, fakePi] },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await jobOff.init();
		const resOff = await jobOff.solveTask(mkTask("t-off", "NOVEL_MERGE"), { library: null, write: false });
		assert.equal(resOff.keepBase, false);
		assert.equal(resOff.finalLabel, "final1");
		assert.equal(resOff.summary.notes.select_k1, undefined);

		// 3. "always": catches regression even when composer reused an already-probed candidate
		const jobAlways = new Job("m4-k1-always", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...DEFAULTS, finalSelectAtK1: "always", worker: "fake/m", improver: "fake/m", sandbox: false, piCommand: [process.execPath, fakePi] },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await jobAlways.init();
		const resAlways = await jobAlways.solveTask(mkTask("t-always", "REUSE_PROBE"), { library: null, write: false });
		assert.equal(resAlways.keepBase, true, "always mode runs blind selection even on reused probe");
		assert.equal(resAlways.finalLabel, "ref1");
		assert.ok(resAlways.summary.notes.select_k1);

		// 4. Rescue proven probe: when both base and novel final1 fail softly, select_k1 rescues the winning probe
		const jobRescue = new Job("m4-k1-rescue", {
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
		await jobRescue.init();
		const resRescue = await jobRescue.solveTask(mkTask("t-rescue", "RESCUE_PROBE"), { library: null, write: false });
		assert.equal(resRescue.keepBase, false, "blind selector rescues winning probe instead of throwing it away for KEEP_BASE");
		assert.equal(resRescue.finalLabel, "probe_inv1");
		assert.equal(resRescue.adopted["APPEND_SYSTEM.md"], "Inv Rule\n");
		assert.equal(readFileSync(join(resRescue.finalWorkspaceDir, "out.txt"), "utf8"), "GOOD_RESULT\n");
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});

test("M4.3: C2 GUARDRAILS.md and C4 TOOL_GUIDANCE.md share alwaysOnMax cap and round-trip cleanly through install/undo", () => {
	const V = { forbidden: new Set<string>(), existingSkills: new Set<string>(), alwaysOnMax: 240 };
	const good = {
		"APPEND_SYSTEM.md": "Keep diffs minimal.\n",
		"GUARDRAILS.md": "Never rename requested CSV columns.\n",
		"TOOL_GUIDANCE.md": "Use the `check-csv` skill before running bash checks.\n",
		"MEMORY.md": "Ledger amounts use half-even rounding.\n",
		"skills/check-csv/SKILL.md": "---\nname: check-csv\ndescription: Verify CSV schema\n---\nCheck headers.\n",
	};
	assert.deepEqual(validate(good, V), []);

	// Shared alwaysOnMax cap catches combined bloat across all 4 always-on files
	const bloated = {
		"APPEND_SYSTEM.md": "a".repeat(80),
		"GUARDRAILS.md": "g".repeat(80),
		"TOOL_GUIDANCE.md": "t".repeat(80),
		"MEMORY.md": "m".repeat(80),
	};
	const bloatErrs = validate(bloated, V);
	assert.ok(bloatErrs.some((e) => e.includes("total 320 chars; cap 240")));

	// Template braces & marker guards apply to GUARDRAILS.md and TOOL_GUIDANCE.md
	const bad = {
		"GUARDRAILS.md": "Never emit {{placeholder}}.\n",
		"TOOL_GUIDANCE.md": "<!-- pi-autoharness:begin -->\n",
	};
	const badErrs = validate(bad, V);
	assert.ok(badErrs.some((e) => e.includes("GUARDRAILS.md contains template braces")));
	assert.ok(badErrs.some((e) => e.includes("TOOL_GUIDANCE.md must not contain pi-autoharness markers")));

	// install -> activeOverlay -> undo -> applyOverlay -> stripOwned round-trip
	const agent = tmp();
	try {
		writeFileSync(join(agent, "APPEND_SYSTEM.md"), "User personal rule.\n");
		const p: Paths = { agentDir: agent, state: join(agent, "pi-autoharness"), work: tmp() };
		install(p, good, "job-m4-c24");
		const liveApp = readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8");
		assert.match(liveApp, /User personal rule\./);
		assert.match(liveApp, /## Guardrails\nNever rename requested CSV columns\./);
		assert.match(liveApp, /## Tool Guidance\nUse the `check-csv` skill/);
		assert.match(liveApp, /## Domain Memory\nLedger amounts use half-even rounding\./);
		assert.equal(existsSync(join(agent, "GUARDRAILS.md")), false, "GUARDRAILS.md is mounted in the managed block, not as a stray file");
		assert.equal(existsSync(join(agent, "TOOL_GUIDANCE.md")), false, "TOOL_GUIDANCE.md is mounted in the managed block, not as a stray file");
		assert.deepEqual(activeOverlay(p), good, "activeOverlay preserves exact GUARDRAILS.md and TOOL_GUIDANCE.md keys");

		undo(p);
		assert.equal(readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8").trim(), "User personal rule.");

		applyOverlay(agent, good);
		stripOwned(agent, good);
		assert.equal(readFileSync(join(agent, "APPEND_SYSTEM.md"), "utf8").trim(), "User personal rule.");
	} finally {
		rmrf(agent);
	}
});
