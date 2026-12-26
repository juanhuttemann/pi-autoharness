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
	const dir = mkdtempSync(join(tmpdir(), "pi-autotune-manifest-"));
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
	const ledger = mkdtempSync(join(tmpdir(), "pi-autotune-eval-ledger-"));
	const fakeAgent = mkdtempSync(join(tmpdir(), "pi-autotune-eval-agent-"));
	const overlaysOut = mkdtempSync(join(tmpdir(), "pi-autotune-eval-ov-"));
	try {
		writeFileSync(join(fakeAgent, "settings.json"), "{}\n");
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
			{ cwd: REPO, timeoutMs: 120_000 },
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
