import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildManifest, exactOneSidedPermP, hierarchicalBootstrapCI90, verifyManifest } from "../research/eval_stats.ts";
import { rmrf, runProc } from "../src/util.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_PI = join(REPO, "test", "fake-pi.mjs");

test("evaluator stats: exact one-sided permutation p-values and hierarchical bootstrap CI90", () => {
	// Exact combinatorics: C(6,3)=20 -> 1/20 = 0.05; C(10,5)=252 -> 1/252 ≈ 0.003968
	assert.ok(Math.abs(exactOneSidedPermP([0.1, 0.2, 0.3], [0.7, 0.8, 0.9]) - 1 / 20) < 1e-12);
	assert.ok(Math.abs(exactOneSidedPermP([0.1, 0.2, 0.2, 0.3, 0.3], [0.7, 0.8, 0.8, 0.9, 0.9]) - 1 / 252) < 1e-12);
	assert.equal(exactOneSidedPermP([0.5, 0.5, 0.5], [0.5, 0.5, 0.5]), 1);

	const champ = [
		[0.4, 0.5, 0.6],
		[0.45, 0.55, 0.5],
		[0.42, 0.48, 0.58],
	];
	const cand = [
		[0.8, 0.85, 0.9],
		[0.78, 0.88, 0.92],
		[0.82, 0.86, 0.89],
	];
	const [lo, hi] = hierarchicalBootstrapCI90(champ, cand, 2000, 42);
	assert.ok(lo > 0.25 && hi < 0.5, `expected positive CI, got [${lo}, ${hi}]`);
	const [nLo, nHi] = hierarchicalBootstrapCI90(champ, champ, 2000, 42);
	assert.ok(nLo <= 0 && nHi >= 0, `null CI should span 0, got [${nLo}, ${nHi}]`);
});

test("evaluator manifest: SHA-256 verification detects any modification to frozen files", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-autoharness-manifest-"));
	try {
		mkdirSync(join(dir, "research"), { recursive: true });
		writeFileSync(join(dir, "research", "thresholds.json"), '{"margin":0.03}\n');
		const m = buildManifest(dir, ["research/thresholds.json"]);
		assert.deepEqual(verifyManifest(dir, m), []);
		writeFileSync(join(dir, "research", "thresholds.json"), '{"margin":0.01}\n');
		const errs = verifyManifest(dir, m);
		assert.equal(errs.length, 1);
		assert.match(errs[0], /hash mismatch: research\/thresholds\.json/);
	} finally {
		rmrf(dir);
	}
});

test("evaluator end-to-end smoke: produce + frozen score + ledger + summary block (offline fake-pi)", async () => {
	const ledger = mkdtempSync(join(tmpdir(), "pi-autoharness-eval-ledger-"));
	const fakeAgent = mkdtempSync(join(tmpdir(), "pi-autoharness-eval-agent-"));
	const overlaysOut = mkdtempSync(join(tmpdir(), "pi-autoharness-eval-ov-"));
	try {
		writeFileSync(
			join(fakeAgent, "settings.json"),
			JSON.stringify({
				defaultThinkingLevel: "medium",
				packages: ["npm:fake-user-pkg-that-must-be-stripped"],
				piBolt: { packages: ["npm:fake-bolt-pkg"], packagesOverlay: true },
			}) + "\n",
		);
		const r = await runProc(
			process.execPath,
			[
				"--import",
				"jiti/register",
				join(REPO, "research", "evaluate.ts"),
				"--candidate",
				REPO,
				"--champion",
				REPO,
				"--worker",
				"mock/worker",
				"--improver",
				"mock/improver",
				"--pi",
				`${process.execPath} ${FAKE_PI}`,
				"--tier",
				"core",
				"--replicates",
				"1",
				"--runs-per-task",
				"1",
				"--empty-champion",
				"--skip-hash-check",
				"--source-agent-dir",
				fakeAgent,
				"--ledger",
				ledger,
				"--save-overlays",
				overlaysOut,
				"--kind",
				"baseline",
				"--description",
				"offline evaluator smoke test",
			],
			{ cwd: REPO, env: { ...process.env, AUTOHARNESS_ALLOW_UNSANDBOXED: "1" }, timeoutMs: 120_000 },
		);
		assert.equal(r.code, 0, `evaluate.ts failed:\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
		assert.match(r.stdout, /---\nstatus:\s+ok\n/);
		assert.match(r.stdout, /tier:\s+core\n/);
		assert.match(r.stdout, /heldout_score:\s+\d+\.\d{4}\n/);
		assert.match(r.stdout, /delta_ci90:\s+\[-?\d+\.\d{4}, -?\d+\.\d{4}\]\n/);
		assert.match(r.stdout, /p_one_sided:\s+\d+\.\d{4}\n/);
		assert.match(r.stdout, /learn_tokens_M:\s+\d+\.\d{4}\n/);

		const tsv = readFileSync(join(ledger, "results.tsv"), "utf8").trim().split("\n");
		assert.equal(tsv.length, 2, "header + 1 data row");
		assert.equal(tsv[0].split("\t").length, 17);
		assert.equal(tsv[1].split("\t").length, 17);
		assert.ok(existsSync(join(overlaysOut, "cand_rep_1.json")));
	} finally {
		rmrf(ledger);
		rmrf(fakeAgent);
		rmrf(overlaysOut);
	}
});

test("evaluator shutdown: SIGTERM aborts active produce_worker cleanly with no orphan", async () => {
	const { spawn } = await import("node:child_process");
	const ledger = mkdtempSync(join(tmpdir(), "pi-autoharness-eval-sig-ledger-"));
	const fakeAgent = mkdtempSync(join(tmpdir(), "pi-autoharness-eval-sig-agent-"));
	const slowPi = join(fakeAgent, "slow-pi.mjs");
	try {
		writeFileSync(
			join(fakeAgent, "settings.json"),
			JSON.stringify({
				defaultThinkingLevel: "medium",
				packages: ["npm:fake-user-pkg-that-must-be-stripped"],
				piBolt: { packages: ["npm:fake-bolt-pkg"], packagesOverlay: true },
			}) + "\n",
		);
		// Scripted fake pi that hangs until signaled so we can prove SIGTERM cascades cleanly.
		writeFileSync(slowPi, "setInterval(() => {}, 60000);\n");
		const child = spawn(
			process.execPath,
			[
				"--import",
				"jiti/register",
				join(REPO, "research", "evaluate.ts"),
				"--candidate",
				REPO,
				"--champion",
				REPO,
				"--worker",
				"mock/worker",
				"--improver",
				"mock/improver",
				"--pi",
				`${process.execPath} ${slowPi}`,
				"--tier",
				"core",
				"--replicates",
				"1",
				"--runs-per-task",
				"1",
				"--empty-champion",
				"--skip-hash-check",
				"--source-agent-dir",
				fakeAgent,
				"--ledger",
				ledger,
			],
			{ cwd: REPO, env: { ...process.env, AUTOHARNESS_ALLOW_UNSANDBOXED: "1" }, stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		child.stdout.on("data", (d: Buffer) => {
			out += d.toString("utf8");
		});
		// Wait until Stage 1 starts produce_worker, then send SIGTERM.
		const t0 = Date.now();
		while (!out.includes("[produce] candidate replicate 1/1") && Date.now() - t0 < 10_000) {
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.match(out, /\[produce\] candidate replicate 1\/1/);
		await new Promise((r) => setTimeout(r, 400));
		child.kill("SIGTERM");
		const exitCode = await new Promise<number | null>((resolveExit) => {
			const timer = setTimeout(() => resolveExit(-999), 8000);
			child.once("exit", (code) => {
				clearTimeout(timer);
				resolveExit(code);
			});
		});
		assert.notEqual(exitCode, -999, "evaluate.ts must exit promptly on SIGTERM and terminate its produce_worker tree");
	} finally {
		rmrf(ledger);
		rmrf(fakeAgent);
	}
});

test("read-only frozen task workspace (chmod a-w): copied scratch workspace stays writable and removable", async () => {
	const { chmodSync } = await import("node:fs");
	const { loadFolderTasks } = await import("../src/tasks.ts");
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-ro-task-"));
	const taskDir = join(root, "ro-task");
	const wsDir = join(taskDir, "workspace");
	const scratchDst = join(root, "scratch-ws");
	try {
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(join(taskDir, "task.md"), "Fix app.py\n");
		writeFileSync(join(wsDir, "app.py"), "x = 1\n");
		// Simulate chmod -R a-w on a frozen evaluator worktree
		chmodSync(join(wsDir, "app.py"), 0o444);
		chmodSync(wsDir, 0o555);
		chmodSync(taskDir, 0o555);

		const [task] = loadFolderTasks([taskDir]);
		await task.prepareWorkspace(scratchDst);
		writeFileSync(join(scratchDst, "app.py"), "x = 2\n");
		assert.equal(readFileSync(join(scratchDst, "app.py"), "utf8"), "x = 2\n");
		rmrf(scratchDst);
		assert.equal(existsSync(scratchDst), false);
	} finally {
		rmrf(root);
	}
});

test("evaluator checkpoint resume: skips completed produce replicates and valid cells, rejects mismatched runs", async () => {
	const { readdirSync, rmSync } = await import("node:fs");
	const ledger = mkdtempSync(join(tmpdir(), "pi-autoharness-cp-ledger-"));
	const fakeAgent = mkdtempSync(join(tmpdir(), "pi-autoharness-cp-agent-"));
	const ckpt = mkdtempSync(join(tmpdir(), "pi-autoharness-cp-dir-"));
	try {
		writeFileSync(join(fakeAgent, "settings.json"), '{"packages":[]}\n');
		const baseArgs = [
			"--import",
			"jiti/register",
			join(REPO, "research", "evaluate.ts"),
			"--candidate",
			REPO,
			"--champion",
			REPO,
			"--worker",
			"mock/worker",
			"--improver",
			"mock/improver",
			"--pi",
			`${process.execPath} ${FAKE_PI}`,
			"--tier",
			"core",
			"--replicates",
			"1",
			"--runs-per-task",
			"1",
			"--empty-champion",
			"--skip-hash-check",
			"--outage-backoff-sec",
			"0",
			"--checkpoint-dir",
			ckpt,
			"--source-agent-dir",
			fakeAgent,
			"--ledger",
			ledger,
		];
		// 1. First run populates produce + cell checkpoints.
		const r1 = await runProc(process.execPath, baseArgs, { cwd: REPO, env: { ...process.env, AUTOHARNESS_ALLOW_UNSANDBOXED: "1" }, timeoutMs: 120_000 });
		assert.equal(r1.code, 0, `first checkpointed run failed:\n${r1.stdout}\n${r1.stderr}`);
		assert.ok(existsSync(join(ckpt, "produce", "candidate_rep_1.json")), "candidate produce checkpoint saved");
		const cellFiles = readdirSync(join(ckpt, "cells")).filter((f) => f.endsWith(".json"));
		assert.ok(cellFiles.length >= 2, `expected saved cell checkpoints, got ${cellFiles.length}`);

		// 2. Delete one cell to simulate interruption near the end, then resume.
		rmSync(join(ckpt, "cells", cellFiles[0]));
		const r2 = await runProc(process.execPath, baseArgs, { cwd: REPO, env: { ...process.env, AUTOHARNESS_ALLOW_UNSANDBOXED: "1" }, timeoutMs: 120_000 });
		assert.equal(r2.code, 0, `resumed run failed:\n${r2.stdout}\n${r2.stderr}`);
		assert.match(r2.stdout, /\[produce\] resumed candidate replicate 1\/1 from checkpoint/);
		assert.match(r2.stdout, new RegExp(`\\[score\\] resumed ${cellFiles.length - 1}/${cellFiles.length} valid cells from checkpoint`));
		assert.match(r2.stdout, /\[score\] starting 1 cells/);
		assert.match(r2.stdout, /status:\s+ok/);

		// 3. Mismatched tier against an existing checkpoint dir must fail fast.
		const badArgs = baseArgs.map((a) => (a === "core" ? "screen" : a));
		const r3 = await runProc(process.execPath, badArgs, { cwd: REPO, env: { ...process.env, AUTOHARNESS_ALLOW_UNSANDBOXED: "1" }, timeoutMs: 30_000 });
		assert.notEqual(r3.code, 0, "mismatched checkpoint metadata must be rejected");
		assert.match(r3.stderr, /checkpoint mismatch/);
	} finally {
		rmrf(ledger);
		rmrf(fakeAgent);
		rmrf(ckpt);
	}
});
