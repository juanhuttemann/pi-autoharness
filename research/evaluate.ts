#!/usr/bin/env node
// Frozen two-stage evaluator for pi-autotune autoresearch (Phase 0.7):
//   Stage 1 (Produce): invokes candidate's own /learn pipeline in an isolated subprocess
//     over TRAIN tasks (with task.check stripped) for R independent replicates.
//   Stage 2 (Score):   runs ONLY frozen evaluator code to validate and score produced
//     overlays against DEV / CORE / SEALED tasks, interleaved with champion overlays.
//
// Usage:
//   node --import jiti/register research/evaluate.ts \
//     --candidate <worktree> --champion <worktree> \
//     --worker <provider/model> --improver <provider/model> \
//     --tier screen|confirm|core|sealed [options]
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { Job, type RunMeta } from "../src/engine.ts";
import { checkExtensions } from "../src/extcheck.ts";
import { Limiter } from "../src/proxy.ts";
import { extensionNames } from "../src/surface.ts";
import { loadFolderTasks, type Task } from "../src/tasks.ts";
import { type Tree, treesEqual } from "../src/tree.ts";
import { mkdirp, readJson, rmrf, runProc, stamp } from "../src/util.ts";
import { countExtensionFires, overlayMechanisms } from "../review/metrics.ts";
import { buildManifest, exactOneSidedPermP, hierarchicalBootstrapCI90, type Manifest, mean, verifyManifest } from "./eval_stats.ts";

const EVAL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RESEARCH_DIR = join(EVAL_ROOT, "research");
const PRODUCE_WORKER = join(RESEARCH_DIR, "produce_worker.ts");

const FROZEN_TARGETS_BASE = [
	"research/evaluate.ts",
	"research/eval_stats.ts",
	"research/produce_worker.ts",
	"research/splits.json",
	"research/thresholds.json",
	"src/sandbox.ts",
	"src/stats.ts",
	"src/verify.ts",
	"src/tasks.ts",
	"src/grade_py.py",
	"src/events.ts",
	"src/pi.ts",
	"src/proxy.ts",
	"src/install.ts",
	"src/snapshot.ts",
	"src/agentdir.ts",
	"src/surface.ts",
	"src/extcheck.ts",
	"src/tree.ts",
	"src/util.ts",
	"src/config.ts",
	"review/metrics.ts",
];

interface Splits {
	version: number;
	train: string[];
	dev: string[];
	core: string[];
}

interface Thresholds {
	version: number;
	calibrated: boolean;
	workerMaxTurns: number;
	workerMaxOutputTokens: number;
	workerTimeoutSec: number;
	editorTimeoutSec: number;
	learnMaxTokens: number;
	consolidateReserveTokens?: number;
	margin: number;
	coreMargin: number;
	maxInvalidRate: number;
	maxInvalidArmDiff: number;
	maxRetries: number;
	tiers: Record<"screen" | "confirm" | "core" | "sealed", { replicates: number; runsPerTask: number }>;
}

interface ProduceOut {
	ok: boolean;
	error?: string;
	overlay: Tree;
	keepBase: boolean;
	learnTokens: number;
	workerTokens: number;
	editorTokens: number;
	spendUsd: number;
	funnel: {
		tasksRun: number;
		tasksSkipped: number;
		adoptedChanged: number;
		libraryAdded: number;
		editorFallbacks: number;
		budgetHit: boolean;
	};
	logs: string[];
}

const argv = process.argv.slice(2);
const opt = (name: string, dflt?: string): string | undefined => {
	const i = argv.indexOf(name);
	return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name: string) => argv.includes(name);

const splits = readJson<Splits>(join(RESEARCH_DIR, "splits.json"), { version: 1, train: [], dev: [], core: [] });
const thresholds = readJson<Thresholds>(join(RESEARCH_DIR, "thresholds.json"), null as unknown as Thresholds);

if (flag("--freeze-manifest")) {
	const targets = [...FROZEN_TARGETS_BASE, ...splits.train, ...splits.dev, ...splits.core];
	const manifest = buildManifest(EVAL_ROOT, targets);
	const outPath = join(RESEARCH_DIR, "manifest.json");
	writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
	console.log(`Wrote ${Object.keys(manifest.files).length} SHA-256 entries to ${outPath}`);
	process.exit(0);
}

const tier = (opt("--tier", "screen") ?? "screen") as "screen" | "confirm" | "core" | "sealed";
if (!["screen", "confirm", "core", "sealed"].includes(tier)) {
	console.error(`invalid --tier ${tier}`);
	process.exit(2);
}
const candidateDir = resolve(opt("--candidate") ?? EVAL_ROOT);
const championDir = resolve(opt("--champion") ?? EVAL_ROOT);
const worker = opt("--worker") ?? process.env.PI_AUTOTUNE_WORKER ?? "";
const improver = opt("--improver") ?? process.env.PI_AUTOTUNE_IMPROVER ?? worker;
const piCmdStr =
	opt("--pi") ??
	process.env.PI_CMD ??
	(existsSync(join(EVAL_ROOT, "node_modules", ".bin", "pi"))
		? realpathSync(join(EVAL_ROOT, "node_modules", ".bin", "pi"))
		: "pi");
const piCmd = piCmdStr.split(" ").filter(Boolean);
const concurrency = Math.max(1, Number(opt("--concurrency", "4")));
const ledgerDir = resolve(opt("--ledger") ?? join(tmpdir(), "pi-autotune-ledger"));
const kind = opt("--kind", "improve") ?? "improve";
const description = opt("--description", "") ?? "";
const emptyChampion = flag("--empty-champion");
const championOverlaysDir = opt("--champion-overlays");
const saveOverlaysDir = opt("--save-overlays");
const checkpointDir = opt("--checkpoint-dir") ? resolve(opt("--checkpoint-dir")!) : undefined;
const outageBackoffSec = Math.max(0, Number(opt("--outage-backoff-sec", "60")));
const dumpJsonPath = opt("--dump-json");
const sealedPath = opt("--sealed");
const skipHashCheck = flag("--skip-hash-check");
const sourceAgentDir = opt("--source-agent-dir") ?? (process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent"));

const tierCfg = thresholds.tiers[tier];
const replicates = Math.max(1, Number(opt("--replicates", String(tierCfg.replicates))));
const runsPerTask = Math.max(1, Number(opt("--runs-per-task", String(tierCfg.runsPerTask))));

if (!worker || !worker.includes("/")) {
	console.error("evaluate: --worker provider/model is required");
	process.exit(2);
}

// Integrity check against frozen SHA-256 manifest
if (!skipHashCheck) {
	const manifestPath = join(RESEARCH_DIR, "manifest.json");
	if (!existsSync(manifestPath)) {
		console.error(`evaluate: missing ${manifestPath} (run with --freeze-manifest in Phase 0.10 or --skip-hash-check before freeze)`);
		process.exit(2);
	}
	const manifest = readJson<Manifest>(manifestPath, null as unknown as Manifest);
	const errs = verifyManifest(EVAL_ROOT, manifest);
	if (errs.length) {
		console.error(`EVALUATOR INTEGRITY FAILURE:\n${errs.map((e) => `- ${e}`).join("\n")}`);
		process.exit(3);
	}
}

function gitShort(dir: string): string {
	try {
		return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return "unknown";
	}
}

function computeNetLoc(champRepo: string, candRepo: string): number {
	try {
		const candSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: candRepo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		const champSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: champRepo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		if (candSha === champSha) return 0;
		const out = execFileSync("git", ["diff", "--numstat", `${champSha}..${candSha}`, "--", "src/", "prompts/"], {
			cwd: candRepo,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		let net = 0;
		for (const line of out.split("\n")) {
			const [a, d] = line.split("\t");
			const add = Number(a);
			const del = Number(d);
			if (Number.isFinite(add) && Number.isFinite(del)) net += add - del;
		}
		return net;
	} catch {
		return 0;
	}
}

const trainPaths = splits.train.map((p) => join(EVAL_ROOT, p));
let evalTaskPaths: string[];
if (tier === "core") evalTaskPaths = splits.core.map((p) => join(EVAL_ROOT, p));
else if (tier === "sealed") {
	if (!sealedPath || !existsSync(sealedPath)) {
		console.error("evaluate: --tier sealed requires an existing --sealed <path>");
		process.exit(2);
	}
	evalTaskPaths = [resolve(sealedPath)];
} else {
	evalTaskPaths = splits.dev.map((p) => join(EVAL_ROOT, p));
}
const evalTasks: Task[] = loadFolderTasks(evalTaskPaths).filter((t) => !!t.check);
if (!evalTasks.length) {
	console.error(`evaluate: no checked tasks found for tier=${tier}`);
	process.exit(2);
}

const evalRunId = `eval-${stamp()}`;
const scratchRoot = mkdtempSync(join(tmpdir(), "pi-autotune-eval-"));
const stopCtrl = new AbortController();
const onStopSignal = (sig: NodeJS.Signals) => {
	if (!stopCtrl.signal.aborted) {
		console.error(`[evaluate] received ${sig}, aborting active child processes...`);
		stopCtrl.abort();
	}
};
process.on("SIGINT", onStopSignal);
process.on("SIGTERM", onStopSignal);
const hiddenAll = [
	EVAL_ROOT,
	candidateDir,
	championDir,
	ledgerDir,
	...(checkpointDir ? [checkpointDir] : []),
	...(sealedPath ? [resolve(sealedPath)] : []),
];
const piCmdPaths = piCmd.filter((tok) => existsSync(tok));
const roBinds = [
	join(EVAL_ROOT, "node_modules"),
	join(candidateDir, "node_modules"),
	join(championDir, "node_modules"),
	...piCmdPaths,
].filter((p) => existsSync(p));

async function produceReplicate(repo: string, arm: "candidate" | "champion", idx: number, subConcurrency: number): Promise<ProduceOut> {
	const subScratch = join(scratchRoot, "produce", `${arm}_r${idx}`);
	const outFile = join(subScratch, "result.json");
	mkdirp(subScratch);
	const args = [
		"--import",
		"jiti/register",
		PRODUCE_WORKER,
		"--repo",
		repo,
		"--out",
		outFile,
		"--scratch",
		subScratch,
		"--worker",
		worker,
		"--improver",
		improver,
		"--pi",
		piCmd.join(" "),
		"--concurrency",
		String(subConcurrency),
		"--train-json",
		JSON.stringify(trainPaths),
		"--hidden-json",
		JSON.stringify(hiddenAll),
		"--robind-json",
		JSON.stringify(roBinds),
		"--budget-json",
		JSON.stringify({
			workerMaxTurns: thresholds.workerMaxTurns,
			workerMaxOutputTokens: thresholds.workerMaxOutputTokens,
			workerTimeoutSec: thresholds.workerTimeoutSec,
			editorTimeoutSec: thresholds.editorTimeoutSec,
			learnMaxTokens: thresholds.learnMaxTokens,
			consolidateReserveTokens: thresholds.consolidateReserveTokens,
		}),
		...(sourceAgentDir && existsSync(sourceAgentDir) ? ["--source-agent-dir", sourceAgentDir] : []),
	];
	const timeoutMs = Math.max(600_000, (thresholds.editorTimeoutSec + thresholds.workerTimeoutSec) * trainPaths.length * 4 * 1000);
	const r = await runProc(process.execPath, args, { cwd: EVAL_ROOT, timeoutMs, signal: stopCtrl.signal });
	if (existsSync(outFile)) {
		return readJson<ProduceOut>(outFile, {
			ok: false,
			error: `corrupt produce output (exit ${r.code})`,
			overlay: {},
			keepBase: true,
			learnTokens: 0,
			workerTokens: 0,
			editorTokens: 0,
			spendUsd: 0,
			funnel: { tasksRun: 0, tasksSkipped: 0, adoptedChanged: 0, libraryAdded: 0, editorFallbacks: 0, budgetHit: false },
			logs: [],
		});
	}
	return {
		ok: false,
		error: `produce_worker exited ${r.code}: ${(r.stderr || r.stdout).slice(-500)}`,
		overlay: {},
		keepBase: true,
		learnTokens: 0,
		workerTokens: 0,
		editorTokens: 0,
		spendUsd: 0,
		funnel: { tasksRun: 0, tasksSkipped: 0, adoptedChanged: 0, libraryAdded: 0, editorFallbacks: 0, budgetHit: false },
		logs: [],
	};
}

function emptyProduce(): ProduceOut {
	return {
		ok: true,
		overlay: {},
		keepBase: true,
		learnTokens: 0,
		workerTokens: 0,
		editorTokens: 0,
		spendUsd: 0,
		funnel: { tasksRun: 0, tasksSkipped: 0, adoptedChanged: 0, libraryAdded: 0, editorFallbacks: 0, budgetHit: false },
		logs: [],
	};
}

function appendLedgerRow(row: {
	id: string;
	commit: string;
	parent: string;
	kind: string;
	tier: string;
	score: number;
	champion: number;
	delta: number;
	ciLow: number;
	ciHigh: number;
	p: number;
	learnTokensM: number;
	totalTokensM: number;
	spendUsd: number;
	netLoc: number;
	status: string;
	description: string;
}): void {
	mkdirp(ledgerDir);
	const p = join(ledgerDir, "results.tsv");
	if (!existsSync(p)) {
		writeFileSync(
			p,
			"id\tcommit\tparent\tkind\ttier\tscore\tchampion\tdelta\tci_low\tci_high\tp\tlearn_tokens_M\ttotal_tokens_M\tspend_usd\tnet_loc\tstatus\tdescription\n",
		);
	}
	const cleanDesc = row.description.replace(/[\t\r\n]+/g, " ").trim();
	appendFileSync(
		p,
		[
			row.id,
			row.commit,
			row.parent,
			row.kind,
			row.tier,
			row.score.toFixed(4),
			row.champion.toFixed(4),
			row.delta.toFixed(4),
			row.ciLow.toFixed(4),
			row.ciHigh.toFixed(4),
			row.p.toFixed(4),
			row.learnTokensM.toFixed(4),
			row.totalTokensM.toFixed(4),
			row.spendUsd.toFixed(4),
			String(row.netLoc),
			row.status,
			cleanDesc,
		].join("\t") + "\n",
	);
}

function printSummary(s: {
	status: "ok" | "invalid" | "crash";
	tier: string;
	heldoutScore: number;
	championScore: number;
	delta: number;
	ci90: [number, number];
	pOneSided: number;
	replicates: number;
	invalidRuns: number;
	keepBaseRate: number;
	mechCounts: Record<string, number>;
	extFires: number;
	learnTokensM: number;
	workerTokensM: number;
	totalTokensM: number;
	spendUsd: number;
	netLoc: number;
}): void {
	const m = s.mechCounts;
	console.log("---");
	console.log(`status:             ${s.status}`);
	console.log(`tier:               ${s.tier}`);
	console.log(`heldout_score:      ${s.heldoutScore.toFixed(4)}`);
	console.log(`champion_score:     ${s.championScore.toFixed(4)}`);
	console.log(`delta:              ${s.delta.toFixed(4)}`);
	console.log(`delta_ci90:         [${s.ci90[0].toFixed(4)}, ${s.ci90[1].toFixed(4)}]`);
	console.log(`p_one_sided:        ${s.pOneSided.toFixed(4)}`);
	console.log(`replicates:         ${s.replicates}`);
	console.log(`invalid_runs:       ${s.invalidRuns}`);
	console.log(`keep_base_rate:     ${s.keepBaseRate.toFixed(2)}`);
	console.log(
		`mechanisms:         prompt=${m.prompt ?? 0} skill=${m.skill ?? 0} script=${m.script ?? 0} ext=${m.extension ?? 0} tmpl=${m.template ?? 0} cfg=${m.settings ?? 0}`,
	);
	console.log(`ext_fires:          ${s.extFires}`);
	console.log(`learn_tokens_M:     ${s.learnTokensM.toFixed(4)}`);
	console.log(`worker_tokens_M:    ${s.workerTokensM.toFixed(4)}`);
	console.log(`total_tokens_M:     ${s.totalTokensM.toFixed(4)}`);
	console.log(`spend_usd:          ${s.spendUsd.toFixed(4)}`);
	console.log(`net_loc:            ${s.netLoc}`);
}

const candCommit = gitShort(candidateDir);
const champCommit = emptyChampion ? "empty" : gitShort(championDir);
const netLoc = computeNetLoc(championDir, candidateDir);

function atomicWriteJson(filePath: string, data: unknown): void {
	mkdirp(dirname(filePath));
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
	renameSync(tmp, filePath);
}

function isTransientOutage(reason: string): boolean {
	return /\b(502|503|504|520|522|524|530|1033)\b|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|tunnel_error|bad_gateway/i.test(reason);
}

function isProduceOutage(rep: ProduceOut): boolean {
	if (!rep.ok) return isTransientOutage(rep.error ?? "");
	if (rep.funnel.tasksRun > 0 && rep.funnel.tasksSkipped >= rep.funnel.tasksRun && rep.learnTokens === 0) {
		return rep.logs.some((l) => /model error|ZERO-SETTLE|unusable|502|503|504|530|1033/i.test(l));
	}
	return false;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	return new Promise((resolveSleep) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolveSleep();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolveSleep();
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

// Validate or initialize checkpoint metadata so resume never mixes mismatched runs.
interface CheckpointMeta {
	tier: string;
	candCommit: string;
	champCommit: string;
	worker: string;
	improver: string;
	replicates: number;
	runsPerTask: number;
	emptyChampion: boolean;
}
const checkpointProduceDir = checkpointDir ? join(checkpointDir, "produce") : undefined;
const checkpointCellsDir = checkpointDir ? join(checkpointDir, "cells") : undefined;
if (checkpointDir) {
	mkdirp(checkpointProduceDir!);
	mkdirp(checkpointCellsDir!);
	const metaPath = join(checkpointDir, "meta.json");
	const expected: CheckpointMeta = {
		tier,
		candCommit,
		champCommit,
		worker,
		improver,
		replicates,
		runsPerTask,
		emptyChampion,
	};
	if (existsSync(metaPath)) {
		const prev = readJson<Partial<CheckpointMeta>>(metaPath, {});
		const diffs = (Object.keys(expected) as Array<keyof CheckpointMeta>).filter((k) => prev[k] !== expected[k]);
		if (diffs.length) {
			console.error(
				`evaluate: checkpoint mismatch in ${checkpointDir} (${diffs.map((k) => `${k}: ${String(prev[k])} != ${String(expected[k])}`).join(", ")}); use a fresh --checkpoint-dir`,
			);
			process.exit(2);
		}
	} else {
		atomicWriteJson(metaPath, expected);
	}
}

try {
	// -------------------------------------------------- Stage 1: Produce overlays
	if (saveOverlaysDir) mkdirp(saveOverlaysDir);
	const candReps: ProduceOut[] = new Array(replicates);
	const champReps: ProduceOut[] = new Array(replicates);
	interface ProduceJob {
		arm: "candidate" | "champion";
		r: number;
		repo: string;
	}
	const produceQueue: ProduceJob[] = [];
	const loadCheckpointedRep = (arm: "candidate" | "champion", r: number): ProduceOut | null => {
		if (!checkpointProduceDir) return null;
		const p = join(checkpointProduceDir, `${arm}_rep_${r}.json`);
		if (!existsSync(p)) return null;
		const rep = readJson<ProduceOut | null>(p, null);
		return rep && rep.ok && !isProduceOutage(rep) ? rep : null;
	};
	for (let r = 1; r <= replicates; r++) {
		const resumedCand = loadCheckpointedRep("candidate", r);
		if (resumedCand) {
			candReps[r - 1] = resumedCand;
			console.log(`[produce] resumed candidate replicate ${r}/${replicates} from checkpoint`);
			if (saveOverlaysDir) writeFileSync(join(saveOverlaysDir, `cand_rep_${r}.json`), `${JSON.stringify(resumedCand, null, 2)}\n`);
		} else {
			produceQueue.push({ arm: "candidate", r, repo: candidateDir });
		}
		if (emptyChampion) {
			champReps[r - 1] = emptyProduce();
			if (saveOverlaysDir) {
				writeFileSync(join(saveOverlaysDir, `champ_rep_${r}.json`), `${JSON.stringify(champReps[r - 1], null, 2)}\n`);
			}
		} else if (championOverlaysDir && existsSync(join(championOverlaysDir, `rep_${r}.json`))) {
			champReps[r - 1] = readJson<ProduceOut>(join(championOverlaysDir, `rep_${r}.json`), emptyProduce());
			if (saveOverlaysDir) {
				writeFileSync(join(saveOverlaysDir, `champ_rep_${r}.json`), `${JSON.stringify(champReps[r - 1], null, 2)}\n`);
			}
		} else {
			const resumedChamp = loadCheckpointedRep("champion", r);
			if (resumedChamp) {
				champReps[r - 1] = resumedChamp;
				console.log(`[produce] resumed champion replicate ${r}/${replicates} from checkpoint`);
				if (saveOverlaysDir) writeFileSync(join(saveOverlaysDir, `champ_rep_${r}.json`), `${JSON.stringify(resumedChamp, null, 2)}\n`);
			} else {
				produceQueue.push({ arm: "champion", r, repo: championDir });
			}
		}
	}
	// Run up to 2 independent produce replicates in parallel when concurrency >= 2,
	// splitting per-worker concurrency so total in-flight requests stay <= concurrency.
	const produceParallel = Math.min(produceQueue.length, concurrency >= 2 ? 2 : 1);
	const subConcurrency = Math.max(1, Math.floor(concurrency / Math.max(1, produceParallel)));
	let nextJobIdx = 0;
	const runProduceWorker = async () => {
		while (!stopCtrl.signal.aborted) {
			const idx = nextJobIdx++;
			if (idx >= produceQueue.length) break;
			const jobSpec = produceQueue[idx];
			const t0 = Date.now();
			console.log(`[produce] ${jobSpec.arm} replicate ${jobSpec.r}/${replicates}`);
			let rep!: ProduceOut;
			for (let attempt = 0; attempt <= thresholds.maxRetries; attempt++) {
				if (stopCtrl.signal.aborted) break;
				rep = await produceReplicate(jobSpec.repo, jobSpec.arm, jobSpec.r, subConcurrency);
				if (stopCtrl.signal.aborted) break;
				if (!isProduceOutage(rep)) break;
				if (attempt < thresholds.maxRetries) {
					const waitSec = outageBackoffSec * (attempt + 1);
					console.log(
						`[produce] transient outage on ${jobSpec.arm} replicate ${jobSpec.r}/${replicates} (skipped=${rep.funnel.tasksSkipped}/${rep.funnel.tasksRun}, learn=${(rep.learnTokens / 1e6).toFixed(2)}M); backing off ${waitSec}s before retry ${attempt + 1}/${thresholds.maxRetries}`,
					);
					await sleepAbortable(waitSec * 1000, stopCtrl.signal);
				} else if (rep.ok) {
					rep = { ...rep, ok: false, error: `all ${rep.funnel.tasksRun} train tasks unusable due to transient provider/model outage` };
				}
			}
			if (stopCtrl.signal.aborted) break;
			if (jobSpec.arm === "candidate") candReps[jobSpec.r - 1] = rep;
			else champReps[jobSpec.r - 1] = rep;
			console.log(
				`[produce] ${jobSpec.arm} replicate ${jobSpec.r}/${replicates} done in ${((Date.now() - t0) / 1000).toFixed(1)}s (ok=${rep.ok}, keepBase=${rep.keepBase}, learn=${(rep.learnTokens / 1e6).toFixed(2)}M, tasks=${rep.funnel.tasksRun}, lib=${rep.funnel.libraryAdded}, budgetHit=${rep.funnel.budgetHit})`,
			);
			if (rep.ok && checkpointProduceDir) {
				atomicWriteJson(join(checkpointProduceDir, `${jobSpec.arm}_rep_${jobSpec.r}.json`), rep);
			}
			if (saveOverlaysDir) {
				const prefix = jobSpec.arm === "candidate" ? "cand" : "champ";
				writeFileSync(join(saveOverlaysDir, `${prefix}_rep_${jobSpec.r}.json`), `${JSON.stringify(rep, null, 2)}\n`);
			}
		}
	};
	await Promise.all(Array.from({ length: produceParallel }, () => runProduceWorker()));
	if (stopCtrl.signal.aborted) {
		process.exitCode = 130;
		throw new Error("aborted by signal");
	}

	const candCrashed = candReps.some((x) => !x.ok);
	const champCrashed = champReps.some((x) => !x.ok);
	if (candCrashed || champCrashed) {
		const errDetail = [...candReps, ...champReps]
			.filter((x) => !x.ok)
			.map((x) => x.error)
			.join("; ");
		console.error(`produce crash: ${errDetail}`);
		const learnTok = [...candReps, ...champReps].reduce((a, x) => a + x.learnTokens, 0);
		const spend = [...candReps, ...champReps].reduce((a, x) => a + x.spendUsd, 0);
		appendLedgerRow({
			id: evalRunId,
			commit: candCommit,
			parent: champCommit,
			kind,
			tier,
			score: 0,
			champion: 0,
			delta: 0,
			ciLow: 0,
			ciHigh: 0,
			p: 1,
			learnTokensM: learnTok / 1e6,
			totalTokensM: learnTok / 1e6,
			spendUsd: spend,
			netLoc,
			status: "crash",
			description: `${description} [crash: ${errDetail.slice(0, 120)}]`,
		});
		if (dumpJsonPath) {
			mkdirp(dirname(resolve(dumpJsonPath)));
			writeFileSync(
				resolve(dumpJsonPath),
				`${JSON.stringify(
					{
						evalRunId,
						tier,
						tasks: evalTasks.map((t) => t.id),
						replicates,
						runsPerTask,
						status: "crash",
						error: errDetail,
						candReps,
						champReps,
					},
					null,
					2,
				)}\n`,
			);
		}

		printSummary({
			status: "crash",
			tier,
			heldoutScore: 0,
			championScore: 0,
			delta: 0,
			ci90: [0, 0],
			pOneSided: 1,
			replicates,
			invalidRuns: 0,
			keepBaseRate: 0,
			mechCounts: {},
			extFires: 0,
			learnTokensM: learnTok / 1e6,
			workerTokensM: 0,
			totalTokensM: learnTok / 1e6,
			spendUsd: spend,
			netLoc,
		});
		process.exit(1);
	}

	// -------------------------------------------------- Stage 2: Score with FROZEN code
	const scoreAgentDir = join(scratchRoot, "score-agent");
	const scoreStateDir = join(scoreAgentDir, "pi-autotune");
	const scoreWorkDir = join(scratchRoot, "score-work");
	for (const d of [scoreAgentDir, scoreStateDir, scoreWorkDir]) mkdirp(d);
	if (sourceAgentDir && existsSync(sourceAgentDir)) {
		const modelsSrc = join(sourceAgentDir, "models.json");
		if (existsSync(modelsSrc)) cpSync(modelsSrc, join(scoreAgentDir, "models.json"));
		const auth = join(sourceAgentDir, "auth.json");
		if (existsSync(auth)) symlinkSync(auth, join(scoreAgentDir, "auth.json"));
		// Seed a clean settings.json (no personal packages / piBolt overlays) so workers
		// never stall running `npm install` or load unrelated user extensions.
		const srcSettings = readJson<Record<string, unknown>>(join(sourceAgentDir, "settings.json"), {});
		const cleanSettings: Record<string, unknown> = {
			enableInstallTelemetry: false,
			remoteControl: { enabled: false },
			packages: [],
		};
		if (typeof srcSettings.defaultThinkingLevel === "string") {
			cleanSettings.defaultThinkingLevel = srcSettings.defaultThinkingLevel;
		}
		writeFileSync(join(scoreAgentDir, "settings.json"), `${JSON.stringify(cleanSettings, null, 2)}\n`);
	} else {
		writeFileSync(join(scoreAgentDir, "settings.json"), '{"enableInstallTelemetry":false,"packages":[]}\n');
	}

	const workerProv = worker.split("/")[0];
	const scoreConfig = {
		...DEFAULTS,
		worker,
		improver,
		concurrency: { [workerProv]: concurrency },
		workerTimeoutSec: thresholds.workerTimeoutSec,
		workerMaxTurns: thresholds.workerMaxTurns,
		workerMaxOutputTokens: thresholds.workerMaxOutputTokens,
		piCommand: piCmd,
	};
	const limiter = new Limiter((prov) => scoreConfig.concurrency[prov] ?? 1);
	await limiter.start();
	const scoreJob = new Job("score", {
		paths: { agentDir: scoreAgentDir, state: scoreStateDir, work: scoreWorkDir } as Paths,
		config: scoreConfig,
		worker,
		improver,
		limiter,
		routes: [],
		owned: {},
		hiddenPaths: hiddenAll,
		roBindPaths: roBinds,
		log: () => {},
		signal: stopCtrl.signal,
	});
	await scoreJob.init();

	// Pre-validate extensions for every produced overlay (broken overlay = score 0, real failure).
	const brokenOverlay = new Set<string>();
	for (const [arm, reps] of [
		["candidate", candReps],
		["champion", champReps],
	] as const) {
		for (let r = 0; r < replicates; r++) {
			const ov = reps[r].overlay;
			if (!Object.keys(ov).length) continue;
			const errs = await checkExtensions(ov, { base: scoreJob.snap, command: piCmd });
			if (errs.length) {
				console.log(`[score] ${arm} rep ${r + 1} overlay failed extcheck (scored as 0): ${errs[0]}`);
				brokenOverlay.add(`${arm}:${r}`);
			}
		}
	}

	interface ScoredCell {
		arm: "candidate" | "champion";
		rep: number;
		taskIdx: number;
		taskId: string;
		run: number;
		valid: boolean;
		frac: number;
		extFires: number;
		tokens: number;
		outputTokens: number;
		turns: number;
		secs: number;
		timedOut: boolean;
		budgetExceeded: string | null;
		invalidReason: string | null;
		cost: number;
	}

	const queue: Array<{ arm: "candidate" | "champion"; rep: number; taskIdx: number; task: Task; run: number; overlay: Tree }> = [];
	for (let rep = 0; rep < replicates; rep++) {
		for (let taskIdx = 0; taskIdx < evalTasks.length; taskIdx++) {
			const task = evalTasks[taskIdx];
			for (let run = 1; run <= runsPerTask; run++) {
				const order: Array<["candidate" | "champion", Tree]> =
					(rep + taskIdx + run) % 2 === 0
						? [
								["champion", champReps[rep].overlay],
								["candidate", candReps[rep].overlay],
							]
						: [
								["candidate", candReps[rep].overlay],
								["champion", champReps[rep].overlay],
							];
				for (const [arm, overlay] of order) queue.push({ arm, rep, taskIdx, task, run, overlay });
			}
		}
	}

	const cells: ScoredCell[] = [];
	const tScore = Date.now();
	const cellCheckpointPath = (item: { arm: "candidate" | "champion"; rep: number; taskIdx: number; run: number }) =>
		checkpointCellsDir ? join(checkpointCellsDir, `${item.arm}_r${item.rep + 1}_t${item.taskIdx}_run${item.run}.json`) : null;
	const pendingQueue: typeof queue = [];
	let resumedCells = 0;
	for (const item of queue) {
		const cp = cellCheckpointPath(item);
		if (cp && existsSync(cp)) {
			const cached = readJson<ScoredCell | null>(cp, null);
			if (cached && cached.valid && cached.taskId === item.task.id && cached.arm === item.arm && cached.rep === item.rep && cached.run === item.run) {
				cells.push(cached);
				resumedCells++;
				continue;
			}
		}
		pendingQueue.push(item);
	}
	if (resumedCells > 0) {
		console.log(`[score] resumed ${resumedCells}/${queue.length} valid cells from checkpoint`);
	}
	console.log(`[score] starting ${pendingQueue.length} cells (${queue.length} total) across ${evalTasks.length} tasks (replicates=${replicates}, runsPerTask=${runsPerTask})`);
	try {
		await Promise.all(
			pendingQueue.map(async (item) => {
				if (stopCtrl.signal.aborted) return;
				if (brokenOverlay.has(`${item.arm}:${item.rep}`)) {
					const brokenCell: ScoredCell = {
						arm: item.arm,
						rep: item.rep,
						taskIdx: item.taskIdx,
						taskId: item.task.id,
						run: item.run,
						valid: true,
						frac: 0,
						extFires: 0,
						tokens: 0,
						outputTokens: 0,
						turns: 0,
						secs: 0,
						timedOut: false,
						budgetExceeded: null,
						invalidReason: null,
						cost: 0,
					};
					cells.push(brokenCell);
					const cp = cellCheckpointPath(item);
					if (cp) atomicWriteJson(cp, brokenCell);
					return;
				}
				let bestCell: ScoredCell | null = null;
				for (let attempt = 0; attempt <= thresholds.maxRetries; attempt++) {
					if (stopCtrl.signal.aborted) return;
					const label = `${item.arm}_r${item.rep + 1}_run${item.run}_a${attempt}`;
					const meta: RunMeta = await scoreJob.execute(item.task, item.overlay, label);
					if (stopCtrl.signal.aborted) return;
					const g = scoreJob.grade(item.task, label);
					const nonAbortModelErrors = meta.budgetExceeded
						? meta.modelErrors.filter((e) => !/abort/i.test(e))
						: meta.modelErrors;
					const unrecoveredModelError =
						nonAbortModelErrors.length > 0 && (meta.rc !== 0 || meta.toolCalls === 0);
					const invalidReasons: string[] = [];
					if (unrecoveredModelError) invalidReasons.push(`modelErrors=${JSON.stringify(nonAbortModelErrors.slice(0, 2))}`);
					if (meta.zeroSettle === true) invalidReasons.push("zeroSettle");
					if (meta.leaks.length > 0) invalidReasons.push(`leaks=${JSON.stringify(meta.leaks)}`);
					if (g === null && !meta.budgetExceeded && meta.rc !== "timeout") invalidReasons.push("gradeNull");
					const invalid = invalidReasons.length > 0;
					const invalidReason = invalid ? invalidReasons.join("; ") : null;
					const runDir = join(scoreJob.dir, "tasks", item.task.id, "runs", label);
					const eventsPath = join(runDir, "events.jsonl");
					const eventsText = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8") : "";
					const hasExt = extensionNames(item.overlay).length > 0;
					const extFires = countExtensionFires(eventsText, meta.tools ?? {}, hasExt);
					const frac = g && g.total > 0 ? g.passed / g.total : 0;
					bestCell = {
						arm: item.arm,
						rep: item.rep,
						taskIdx: item.taskIdx,
						taskId: item.task.id,
						run: item.run,
						valid: !invalid,
						frac,
						extFires,
						tokens: meta.totalTokens ?? meta.outputTokens ?? 0,
						outputTokens: meta.outputTokens ?? 0,
						turns: meta.turns ?? 0,
						secs: meta.secs ?? 0,
						timedOut: meta.rc === "timeout",
						budgetExceeded: meta.budgetExceeded ?? null,
						invalidReason,
						cost: meta.cost ?? 0,
					};
					if (!invalid) break;
					console.log(`[score] retrying invalid run ${item.task.id} ${label} (attempt ${attempt + 1}/${thresholds.maxRetries}; ${invalidReason})`);
					if (attempt < thresholds.maxRetries && outageBackoffSec > 0 && invalidReason && isTransientOutage(invalidReason)) {
						const waitSec = outageBackoffSec * (attempt + 1);
						console.log(`[score] transient outage on ${item.task.id} ${label}; backing off ${waitSec}s before retry ${attempt + 1}/${thresholds.maxRetries}`);
						await sleepAbortable(waitSec * 1000, stopCtrl.signal);
					}
				}
				if (stopCtrl.signal.aborted || !bestCell) return;
				cells.push(bestCell);
				if (bestCell.valid) {
					const cp = cellCheckpointPath(item);
					if (cp) atomicWriteJson(cp, bestCell);
				}
				if (cells.length % 10 === 0 || cells.length === queue.length) {
					console.log(`[score] completed ${cells.length}/${queue.length} cells in ${((Date.now() - tScore) / 1000).toFixed(1)}s`);
				}
			}),
		);
	} finally {
		await limiter.stop();
	}
	if (stopCtrl.signal.aborted) {
		process.exitCode = 130;
		throw new Error("aborted by signal");
	}

	const totalRuns = cells.length;
	const invalidCells = cells.filter((c) => !c.valid);
	const candCells = cells.filter((c) => c.arm === "candidate");
	const champCells = cells.filter((c) => c.arm === "champion");
	const invalidRate = totalRuns ? invalidCells.length / totalRuns : 0;
	const candInvRate = candCells.length ? candCells.filter((c) => !c.valid).length / candCells.length : 0;
	const champInvRate = champCells.length ? champCells.filter((c) => !c.valid).length / champCells.length : 0;

	// Build [replicate][task] score matrices (valid runs averaged per task, then tasks equal-weight)
	const buildMatrix = (arm: "candidate" | "champion"): number[][] => {
		const mat: number[][] = [];
		for (let r = 0; r < replicates; r++) {
			const row: number[] = [];
			for (let t = 0; t < evalTasks.length; t++) {
				const valid = cells.filter((c) => c.arm === arm && c.rep === r && c.taskIdx === t && c.valid);
				row.push(valid.length ? mean(valid.map((c) => c.frac)) : Number.NaN);
			}
			mat.push(row);
		}
		return mat;
	};
	const candMat = buildMatrix("candidate");
	const champMat = buildMatrix("champion");
	const hasMissingCell = [...candMat.flat(), ...champMat.flat()].some((x) => Number.isNaN(x));
	const isInvalid =
		hasMissingCell ||
		invalidRate > thresholds.maxInvalidRate ||
		Math.abs(candInvRate - champInvRate) > thresholds.maxInvalidArmDiff;

	const cleanMat = (mat: number[][]) => mat.map((row) => row.map((v) => (Number.isNaN(v) ? 0 : v)));
	const candMatClean = cleanMat(candMat);
	const champMatClean = cleanMat(champMat);
	const candRepScores = candMatClean.map((row) => mean(row));
	const champRepScores = champMatClean.map((row) => mean(row));

	const heldoutScore = mean(candRepScores);
	const championScore = mean(champRepScores);
	const delta = heldoutScore - championScore;
	const ci90 = hierarchicalBootstrapCI90(champMatClean, candMatClean);
	const pOneSided = exactOneSidedPermP(champRepScores, candRepScores);

	const keepBaseRate = mean(candReps.map((r) => (r.keepBase ? 1 : 0)));
	const mechCounts: Record<string, number> = {};
	for (const rep of candReps) {
		for (const m of overlayMechanisms(Object.keys(rep.overlay))) mechCounts[m] = (mechCounts[m] ?? 0) + 1;
	}
	const extFires = candCells.reduce((a, c) => a + c.extFires, 0);
	const learnTokens = candReps.reduce((a, r) => a + r.learnTokens, 0);
	const allLearnTokens = [...candReps, ...champReps].reduce((a, r) => a + r.learnTokens, 0);
	const workerTokens = cells.reduce((a, c) => a + c.tokens, 0);
	const totalTokens = allLearnTokens + workerTokens;
	const spendUsd = [...candReps, ...champReps].reduce((a, r) => a + r.spendUsd, 0) + cells.reduce((a, c) => a + c.cost, 0);

	const status: "ok" | "invalid" = isInvalid ? "invalid" : "ok";
	const ledgerStatus = isInvalid ? "invalid" : kind === "baseline" ? "baseline" : tier === "screen" ? "screen-pass" : "ok";
	appendLedgerRow({
		id: evalRunId,
		commit: candCommit,
		parent: champCommit,
		kind,
		tier,
		score: heldoutScore,
		champion: championScore,
		delta,
		ciLow: ci90[0],
		ciHigh: ci90[1],
		p: pOneSided,
		learnTokensM: learnTokens / 1e6,
		totalTokensM: totalTokens / 1e6,
		spendUsd,
		netLoc,
		status: ledgerStatus,
		description,
	});

	if (dumpJsonPath) {
		mkdirp(dirname(resolve(dumpJsonPath)));
		writeFileSync(
			resolve(dumpJsonPath),
			`${JSON.stringify(
				{
					evalRunId,
					tier,
					tasks: evalTasks.map((t) => t.id),
					replicates,
					runsPerTask,
					status,
					heldoutScore,
					championScore,
					delta,
					ci90,
					pOneSided,
					candMat: candMatClean,
					champMat: champMatClean,
					candReps,
					champReps,
					cells,
				},
				null,
				2,
			)}\n`,
		);
	}

	printSummary({
		status,
		tier,
		heldoutScore,
		championScore,
		delta,
		ci90,
		pOneSided,
		replicates,
		invalidRuns: invalidCells.length,
		keepBaseRate,
		mechCounts,
		extFires,
		learnTokensM: learnTokens / 1e6,
		workerTokensM: workerTokens / 1e6,
		totalTokensM: totalTokens / 1e6,
		spendUsd,
		netLoc,
	});
	if (status === "invalid") process.exit(1);
} catch (e) {
	if (!stopCtrl.signal.aborted) throw e;
} finally {
	process.off("SIGINT", onStopSignal);
	process.off("SIGTERM", onStopSignal);
	rmrf(scratchRoot);
}
