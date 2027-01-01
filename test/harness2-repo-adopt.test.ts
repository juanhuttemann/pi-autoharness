import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import autotuneExtension from "../src/index.ts";
import { DEFAULTS } from "../src/config.ts";
import { Job } from "../src/engine.ts";
import { formatRolloutForEditor, OBS_EDITOR_MAX, renderTrunc } from "../src/events.ts";
import { Limiter } from "../src/proxy.ts";
import { renderDeliverable } from "../src/render.ts";
import { autotriggerSkills, findGraderVerdictMarkers, validate } from "../src/surface.ts";
import type { Task } from "../src/tasks.ts";
import { treeDiversity } from "../src/tree.ts";
import { rmrf } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pi-autoharness-h2-adopt-"));

test("OBS_EDITOR_MAX >= 10_000 preserves 6KB observations intact and tags oversized clips as render truncation", () => {
	assert.ok(OBS_EDITOR_MAX >= 10_000, `expected OBS_EDITOR_MAX >= 10_000, got ${OBS_EDITOR_MAX}`);
	const medium = "M".repeat(6_000);
	const huge = "H".repeat(OBS_EDITOR_MAX + 4_000);
	const raw = [
		"[TASK]\nCheck test logs.",
		`[OBSERVATION] (bash)\n${medium}`,
		`[OBSERVATION] (bash)\n${huge}`,
	].join("\n\n");
	const formatted = formatRolloutForEditor(raw, "ref1");
	assert.ok(formatted.includes(medium), "6KB observation must not be truncated");
	assert.ok(formatted.includes("…(+4000 chars — render truncation)"), "oversized observation must carry explicit render-truncation tag");
	assert.ok(formatted.includes("NOT behavior by the worker"), "rollout header must warn editors about render truncation");
	assert.equal(renderTrunc("short", 100), "short");
});

test("autotriggerSkills repairs untriggered skills safely, strips braces, respects cap, and skips missing frontmatter", () => {
	const tree: Record<string, string> = {
		"APPEND_SYSTEM.md": "# Workflow\n- Verify after edits.\n",
		"skills/csv-audit/SKILL.md": "---\nname: csv-audit\ndescription: reconciling CSV {totals} against ledgers.\n---\nCheck columns.\n",
		"skills/already-named/SKILL.md": "---\nname: already-named\ndescription: already triggered elsewhere\n---\nSteps.\n",
		"GUARDRAILS.md": "Use the `already-named` skill when checking guards.\n",
		"skills/no-desc/SKILL.md": "---\nname: no-desc\n---\nMissing desc.\n",
	};
	const fixed = autotriggerSkills(tree, { alwaysOnMax: 4_000 });
	assert.deepEqual(fixed, ["csv-audit"]);
	assert.match(tree["APPEND_SYSTEM.md"], /Use the `csv-audit` skill when reconciling CSV totals against ledgers\./);
	assert.ok(!tree["APPEND_SYSTEM.md"].includes("already-named"), "must not duplicate trigger present in GUARDRAILS.md");
	assert.ok(!tree["APPEND_SYSTEM.md"].includes("{"), "template braces must be stripped from auto-generated triggers");

	// Tree without `no-desc` now passes full validate() with zero trigger errors.
	const cleanTree = { ...tree };
	delete cleanTree["skills/no-desc/SKILL.md"];
	assert.deepEqual(
		validate(cleanTree, { forbidden: new Set(), existingSkills: new Set(), alwaysOnMax: 4_000 }),
		[],
	);

	// Respects alwaysOnMax cap without pushing over.
	const tight: Record<string, string> = {
		"APPEND_SYSTEM.md": "x".repeat(95),
		"skills/tight-skill/SKILL.md": "---\nname: tight-skill\ndescription: handle tight budgets cleanly\n---\nBody.\n",
	};
	assert.deepEqual(autotriggerSkills(tight, { alwaysOnMax: 100 }), []);
	assert.equal(tight["APPEND_SYSTEM.md"], "x".repeat(95));
});

test("renderDeliverable keeps 60KB diffs untruncated with navigation header and falls back to finalMessage on empty diffs", async () => {
	const bigDiff = [
		"--- /dev/null",
		"+++ b/src/big.ts",
		"@@ -0,0 +1,600 @@",
		...Array.from({ length: 600 }, (_, i) => `+export const v${i} = "${"a".repeat(80)}";`),
	].join("\n");
	const full = await renderDeliverable({ candidateId: "candidate_A", deliverableDiff: bigDiff });
	assert.match(full, /^<!-- candidate candidate_A: .*COMPLETE -- nothing trimmed\./);
	assert.ok(full.includes("export const v599 ="), "60KB diff must not be truncated under 250KB default cap");

	const bounded = await renderDeliverable({
		candidateId: "candidate_B",
		deliverableDiff: bigDiff,
		maxDiffChars: 4_000,
	});
	assert.ok(bounded.includes("render truncation"), "explicit maxDiffChars clip must emit render-truncation tag");

	const noDiff = await renderDeliverable({
		candidateId: "candidate_C",
		deliverableDiff: "(no changes)",
		finalMessage: "Root cause: race condition in worker pool shutdown.",
	});
	assert.match(noDiff, /## Final Response/);
	assert.ok(noDiff.includes("Root cause: race condition in worker pool shutdown."));
});

test("treeDiversity measures exact pairwise line Jaccard across parallel compositions", () => {
	const identical = treeDiversity({
		compose1: { "APPEND_SYSTEM.md": "a\nb\n" },
		compose2: { "APPEND_SYSTEM.md": "a\nb\n" },
	});
	assert.deepEqual(identical, { n: 2, nDistinct: 1, meanLineJaccard: 1 });

	const disjoint = treeDiversity({
		compose1: { "APPEND_SYSTEM.md": "a\n" },
		compose2: { "APPEND_SYSTEM.md": "b\n" },
	});
	assert.deepEqual(disjoint, { n: 2, nDistinct: 2, meanLineJaccard: 0 });

	const partial = treeDiversity({
		compose1: { "APPEND_SYSTEM.md": "a\nb\n" },
		compose2: { "APPEND_SYSTEM.md": "a\nc\n" },
	});
	assert.equal(partial.nDistinct, 2);
	assert.equal(partial.meanLineJaccard, 0.3333);
});

test("findGraderVerdictMarkers catches structured verdict payloads without tripping on plain code identifiers", () => {
	assert.deepEqual(findGraderVerdictMarkers("src/eval.py", "pass_rate = passed / total\n"), []);
	const hits = findGraderVerdictMarkers("EXPERIENCE.md", 'Observed {"pass_rate": 0.92, "passed_count": 11}');
	assert.ok(hits.includes('"pass_rate"'));
	assert.ok(hits.includes('"passed_count"'));
});

test("ABS_PATH validator rejects real Windows drive paths without false-positiving on string escapes like passed:\\n", () => {
	const okTree = {
		"scripts/check.py": '#!/usr/bin/env python3\nprint("passed:\\nOK")\nprint("expected:\\t1")\n',
	};
	assert.deepEqual(validate(okTree, { forbidden: new Set(), existingSkills: new Set(), alwaysOnMax: 4_000 }), []);

	const badTree = {
		"scripts/check.py": '#!/usr/bin/env python3\npath = "C:\\\\Users\\\\alice\\\\data.csv"\n',
	};
	const errs = validate(badTree, { forbidden: new Set(), existingSkills: new Set(), alwaysOnMax: 4_000 });
	assert.ok(errs.some((e) => e.includes("absolute/temporary path")));

	const badRawTree = {
		"scripts/check.py": '#!/usr/bin/env python3\npath = r"D:\\Projects\\app\\data.csv"\n',
	};
	const rawErrs = validate(badRawTree, { forbidden: new Set(), existingSkills: new Set(), alwaysOnMax: 4_000 });
	assert.ok(rawErrs.some((e) => e.includes("absolute/temporary path")));
});

test("/learn on an empty session whose jsonl file does not exist yet shows a friendly info message instead of ENOENT", async () => {
	let handler: ((raw: string, ctx: unknown) => Promise<void>) | undefined;
	const fakePiApi = {
		on: () => {},
		registerCommand: (name: string, def: { handler: (raw: string, ctx: unknown) => Promise<void> }) => {
			if (name === "learn") handler = def.handler;
		},
	};
	autotuneExtension(fakePiApi as never);
	assert.ok(handler, "expected /learn command handler to be registered");

	const notices: Array<{ msg: string; level: string }> = [];
	const missingFile = join(tmpdir(), `pi-autoharness-missing-session-${Date.now()}.jsonl`);
	await handler!("--yes", {
		hasUI: true,
		cwd: process.cwd(),
		sessionManager: {
			getSessionFile: () => missingFile,
			getLeafId: () => null,
		},
		ui: {
			notify: (msg: string, level: string) => notices.push({ msg, level }),
		},
	});
	assert.equal(notices.length, 1);
	assert.equal(notices[0].level, "info");
	assert.match(notices[0].msg, /Nothing to learn yet/);
	assert.doesNotMatch(notices[0].msg, /ENOENT/);
});

test("Job integration: autotrigger avoids retry, adoption.json reaches reflector, diversity logged, and verdict tripwire blocks contaminated EXPERIENCE.md", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const stateDir = join(agentDir, "pi-autoharness");
	const workDir = join(root, "work");
	const fakePi = join(root, "fake-h2.mjs");
	const auditPath = join(root, "reflect-audit.json");
	const seqRoundPromptPath = join(root, "seq-round2-prompt.txt");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), "{}\n");
	writeFileSync(join(agentDir, "models.json"), '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:9","api":"openai-completions","models":[{"id":"m"}]}}}\n');

	writeFileSync(
		fakePi,
		`import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
    if (prompt.includes("sequential round 2 of 2")) {
      writeFileSync(${JSON.stringify(seqRoundPromptPath)}, prompt);
    }
    // Deliberately omit trigger line in APPEND_SYSTEM.md to exercise autotriggerSkills!
    const skillDir = join(cwd, "context/harness/skills/auto-check");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\\nname: auto-check\\ndescription: validating output files before finishing\\n---\\nRun checks.\\n");
    msgEnd("<notes>added auto-check skill</notes>", [{ name: "write", args: { path: "context/harness/skills/auto-check/SKILL.md" } }]);
  } else if (prompt.includes("DOMAIN editor")) {
    writeFileSync(join(cwd, "context/harness/GUARDRAILS.md"), "- Never skip boundary tests.\\n");
    msgEnd("<notes>added boundary guardrail</notes>", [{ name: "write", args: { path: "context/harness/GUARDRAILS.md" } }]);
  } else if (prompt.includes("COMPOSER")) {
    const isC2 = prompt.includes("composer 2 of 2");
    writeFileSync(join(cwd, "context/harness/APPEND_SYSTEM.md"), isC2 ? "- Verify edge cases cleanly.\\n" : "- Run targeted checks before finishing.\\n");
    msgEnd("<notes>kept -> APPEND_SYSTEM.md -> reduced errors</notes>", [{ name: "write", args: { path: "context/harness/APPEND_SYSTEM.md" } }]);
  } else if (prompt.includes("ANONYMIZED FINAL SELECTOR")) {
    const cands = readdirSync(join(cwd, "context/candidates")).filter((f) => f.endsWith(".md")).sort();
    const pick = cands[cands.length - 1].replace(/\\.md$/, "");
    msgEnd(\`<why>\\nPicked \${pick} for complete diff.\\n</why>\\n\\n\\\`\\\`\\\`choice\\n\${pick}\\n\\\`\\\`\\\`\`, [{ name: "read", args: { path: "context/candidates/" + cands[0] } }]);
  } else if (prompt.includes("EXPERIENCE REFLECTOR")) {
    const adoptionPath = join(cwd, "context/record/adoption.json");
    const adoption = existsSync(adoptionPath) ? JSON.parse(readFileSync(adoptionPath, "utf8")) : null;
    writeFileSync(${JSON.stringify(auditPath)}, JSON.stringify({ hasAdoption: !!adoption, adoption }));
    // Emit a contaminated EXPERIENCE.md containing a grader verdict marker to verify the tripwire blocks lib.add().
    writeFileSync(join(cwd, "EXPERIENCE.md"), '## Domain\\ntest\\n\\n## Situation\\nTest.\\n\\n## Lessons\\n- Saw {"pass_rate": 1.0} in log.\\n');
    msgEnd("<edits>\\ncomponent: APPEND_SYSTEM.md\\ncandidates: inv1\\nchange: added check\\nobserved: cleaner run\\nverdict: helped\\n</edits>", [{ name: "write", args: { path: "EXPERIENCE.md" } }]);
  } else {
    writeFileSync(join(cwd, "out.txt"), "ok\\n");
    msgEnd("Done.", [{ name: "write", args: { path: "out.txt" } }]);
  }
  out({ type: "agent_end" });
}

if (isRpc) {
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d;
    for (const line of buf.split("\\n")) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === "prompt") {
          out({ type: "response", id: msg.id, command: "prompt", success: true, data: { disposition: "started" } });
          handle(String(msg.message ?? ""));
          out({ type: "agent_settled" });
        }
      } catch {}
    }
    buf = "";
  });
} else {
  const prompt = process.argv[process.argv.length - 1] ?? "";
  handle(prompt);
  process.exit(0);
}
`,
	);

	const limiter = new Limiter(() => 4);
	await limiter.start();
	const cfg = {
		...DEFAULTS,
		piCommand: [process.execPath, fakePi],
		sandbox: false,
		recursionK: 2,
		recursionMode: "parallel" as const,
	};
	const wsSrc = join(root, "ws-src");
	mkdirSync(wsSrc, { recursive: true });
	writeFileSync(join(wsSrc, "app.txt"), "hello\n");

	const makeTask = (id: string): Task => ({
		id,
		kind: "folder",
		fingerprint: () => id,
		title: "Test task",
		prompt: "Update out.txt",
		hiddenMarkers: [],
		prepareWorkspace: async (dir) => {
			cpSync(wsSrc, dir, { recursive: true });
			return dir;
		},
		sourceForEditors: async (dir) => {
			cpSync(wsSrc, dir, { recursive: true });
		},
		deliverable: async (dir) => (existsSync(join(dir, "out.txt")) ? "--- /dev/null\n+++ b/out.txt\n@@ -0,0 +1 @@\n+ok\n" : "(no changes)"),
		names: async () => [],
	});

	const logs: string[] = [];
	try {
		const job = new Job("job-par", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: cfg,
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: (l) => logs.push(l),
			signal: new AbortController().signal,
		});
		await job.init();
		const summary = await job.trainTask(makeTask("t-par"), { library: job.lib, write: true });
		job.dispose();

		// 1. autotriggerSkills repaired inv1/inv2 on try 1 without validator rejection.
		assert.ok(logs.some((l) => l.includes("auto-triggered skill(s): auto-check")), `expected autotrigger log, got:\n${logs.join("\n")}`);
		assert.ok(!logs.some((l) => l.includes("editor inv1: validator rejected")), "autotrigger must prevent validator retry on missing skill trigger");

		// 2. Parallel composition diversity was logged to logs + ledger.
		assert.ok(logs.some((l) => l.includes("parallel composition diversity: 2/2 distinct")), `expected diversity log, got:\n${logs.join("\n")}`);
		const ledgerText = readFileSync(join(stateDir, "ledger.jsonl"), "utf8");
		assert.ok(ledgerText.includes('"stage":"diversity"'), "diversity row must be recorded in ledger.jsonl");

		// 3. Reflector received adoption.json mapping anonymous IDs -> run labels.
		const audit = JSON.parse(readFileSync(auditPath, "utf8")) as {
			hasAdoption: boolean;
			adoption: { chosen_label: string; chosen_id: string; candidate_ids: Record<string, string> };
		};
		assert.equal(audit.hasAdoption, true, "reflector must receive context/record/adoption.json when selection ran");
		assert.ok(Object.keys(audit.adoption.candidate_ids).length >= 2);
		assert.equal(audit.adoption.candidate_ids[audit.adoption.chosen_id], audit.adoption.chosen_label);

		// 4. Contaminated EXPERIENCE.md was rejected by the grader-verdict tripwire before lib.add().
		assert.equal(summary.library, false, "EXPERIENCE.md with grader verdict marker must not be added to library");
		assert.ok(logs.some((l) => l.includes("rejected by grader-leak tripwire")));

		// 5. Sequential k=2 round 2 proposer receives explicit checkpoint framing.
		const seqJob = new Job("job-seq", {
			paths: { agentDir, state: stateDir, work: workDir },
			config: { ...cfg, recursionK: 2, recursionMode: "sequential" as const },
			worker: "fake/m",
			improver: "fake/m",
			limiter,
			routes: [],
			owned: {},
			log: () => {},
			signal: new AbortController().signal,
		});
		await seqJob.init();
		await seqJob.trainTask(makeTask("t-seq"), { library: seqJob.lib, write: false });
		seqJob.dispose();
		assert.ok(existsSync(seqRoundPromptPath), "sequential round 2 proposer must receive round-2 checkpoint framing");
		assert.match(readFileSync(seqRoundPromptPath, "utf8"), /KEEP_BASE.*CURRENT checkpoint unchanged/);
	} finally {
		await limiter.stop();
		rmrf(root);
	}
});
