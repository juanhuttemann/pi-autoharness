#!/usr/bin/env node
// True Harness² benchmark runner (arXiv:2610.14224v1 §2.2, §2.3, Table 1, Figure 7):
// Evaluates per-task test-time Harness² (with growing Experience Library, task.check strictly
// stripped during solve) against base execution e0, plus optional leave-one-out fast `/adapt`
// (Figure 7) using the resulting library.
//
// Usage:
//   node --import jiti/register research/eval_harness2.ts \
//     --worker <provider/model> --improver <provider/model> \
//     --out-dir <dir> [--k 1] [--mode parallel|sequential] [--probes 1] \
//     [--max-turns 35] [--max-output-tokens 40000] [--concurrency 4] \
//     [--split dev|core] [--tasks b13-cron,b17-template] [--with-adapt]
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { isUsableRun, Job, type RunMeta } from "../src/engine.ts";
import { Limiter } from "../src/proxy.ts";
import { loadFolderTasks, type Score } from "../src/tasks.ts";
import { mkdirp, readJson } from "../src/util.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (name: string, dflt?: string): string | undefined => {
	const i = argv.indexOf(name);
	return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name: string) => argv.includes(name);

const worker = opt("--worker") ?? "";
const improver = opt("--improver") ?? worker;
const outDir = resolve(opt("--out-dir") ?? "/var/tmp/pi-autotune-harness2-poc");
const split = (opt("--split", "dev") ?? "dev") as "dev" | "core" | "train";
const taskDirsOpt = opt("--task-dirs")?.split(",").map((s) => s.trim()).filter(Boolean);
const taskFilter = opt("--tasks")?.split(",").map((s) => s.trim()).filter(Boolean);
const k = Math.max(1, Number(opt("--k", "1")));
const mode = (opt("--mode", "parallel") ?? "parallel") as "parallel" | "sequential";
const probes = Math.max(1, Number(opt("--probes", "1")));
const concurrency = Math.max(1, Number(opt("--concurrency", "4")));
const maxTurns = Math.max(1, Number(opt("--max-turns", "35")));
const maxOutputTokens = Math.max(1000, Number(opt("--max-output-tokens", "40000")));
const workerTimeoutSec = Math.max(60, Number(opt("--worker-timeout", "1200")));
const editorTimeoutSec = Math.max(60, Number(opt("--editor-timeout", "900")));
const outageBackoffSec = Math.max(0, Number(opt("--outage-backoff-sec", "60")));
const withAdapt = flag("--with-adapt");
const adaptOnly = flag("--adapt-only");
const bestOfN = Math.max(0, Number(opt("--best-of-n", "0")));
const seedLibraryDir = opt("--seed-library") ? resolve(opt("--seed-library")!) : "";
const noLibrary = flag("--no-library");
const enableExtensions = flag("--enable-extensions");
const adaptiveBudget = flag("--adaptive");
const adaptiveMaxK = Math.max(1, Number(opt("--adaptive-max-k", String(DEFAULTS.adaptiveMaxK ?? 2))));
const adaptiveMaxProbes = Math.max(1, Number(opt("--adaptive-max-probes", String(DEFAULTS.adaptiveMaxProbes ?? 1))));
const adaptiveFastExitMaxTurns = Math.max(1, Number(opt("--adaptive-fast-exit-turns", String(DEFAULTS.adaptiveFastExitMaxTurns ?? 5))));
const finalSelectAtK1Raw = opt("--final-select-k1", DEFAULTS.finalSelectAtK1 ?? "novel") ?? "novel";
if (!["off", "novel", "always"].includes(finalSelectAtK1Raw)) {
	console.error("eval_harness2: --final-select-k1 must be off, novel, or always");
	process.exit(2);
}
const finalSelectAtK1 = finalSelectAtK1Raw as "off" | "novel" | "always";
const sourceAgentDir = opt("--source-agent-dir") ?? (process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent"));

const piCmdStr =
	opt("--pi") ??
	process.env.PI_CMD ??
	(existsSync(join(REPO_ROOT, "node_modules", ".bin", "pi"))
		? realpathSync(join(REPO_ROOT, "node_modules", ".bin", "pi"))
		: "pi");
const piCmd = piCmdStr.split(" ").filter(Boolean);

if (!worker || !worker.includes("/")) {
	console.error("eval_harness2: --worker provider/model is required");
	process.exit(2);
}

function atomicWriteJson(path: string, data: unknown): void {
	mkdirp(dirname(path));
	const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
	renameSync(tmp, path);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	return new Promise((res) => {
		const t = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			res();
		}, ms);
		const onAbort = () => {
			clearTimeout(t);
			res();
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function scoreFrac(g: Score | null): number {
	return g && g.total > 0 ? g.passed / g.total : 0;
}

interface TaskRow {
	taskId: string;
	refScore: Score | null;
	refFrac: number;
	refTurns: number;
	refToolCalls: number;
	refToolErrors: number;
	refOutputTokens: number;
	refTokens: number;
	refBudgetExceeded: string | null;
	refSecs: number;
	h2Score: Score | null;
	h2Frac: number;
	h2Turns: number;
	h2ToolCalls: number;
	h2ToolErrors: number;
	h2OutputTokens: number;
	h2Tokens: number;
	h2BudgetExceeded: string | null;
	h2Secs: number;
	keepBase: boolean;
	k1SelectorRan?: boolean;
	adaptiveAction?: "fast_exit" | "standard" | "escalate";
	adaptiveK?: number;
	adaptiveReasons?: string[];
	extensionFires?: number;
	libraryAdded: boolean;
	libraryUsed: string[];
	adoptedFiles: string[];
	totalTaskTokens: number;
	elapsedSec: number;
}

interface AdaptRow {
	taskId: string;
	refScore?: Score | null;
	refFrac?: number;
	refTurns?: number;
	adaptScore: Score | null;
	adaptFrac: number;
	adaptTurns: number;
	adaptToolCalls: number;
	adaptToolErrors: number;
	adaptOutputTokens: number;
	adaptTokens: number;
	adaptBudgetExceeded: string | null;
	keepBase: boolean;
	adaptedFiles: string[];
	totalTaskTokens: number;
	elapsedSec: number;
}

const splits = readJson<{ train: string[]; dev: string[]; core: string[] }>(join(REPO_ROOT, "research", "splits.json"), {
	train: [],
	dev: [],
	core: [],
});
let taskPaths = taskDirsOpt?.length
	? taskDirsOpt.map((p) => resolve(REPO_ROOT, p))
	: splits[split].map((p) => join(REPO_ROOT, p));
let fullTasks = loadFolderTasks(taskPaths);
if (taskFilter?.length) {
	fullTasks = fullTasks.filter((t) => taskFilter.includes(t.id));
}
if (!fullTasks.length) {
	console.error("eval_harness2: no matching tasks");
	process.exit(2);
}

// Isolated private Pi config dir (never touches ~/.pi/agent).
const agentDir = join(outDir, "agent");
const stateDir = join(agentDir, "pi-autotune");
const workDir = join(outDir, "work");
const cpDir = join(outDir, "checkpoints");
for (const d of [agentDir, stateDir, workDir, cpDir]) mkdirSync(d, { recursive: true });
if (seedLibraryDir && existsSync(seedLibraryDir) && !existsSync(join(stateDir, "library"))) {
	cpSync(seedLibraryDir, join(stateDir, "library"), { recursive: true });
}

if (!existsSync(join(agentDir, "models.json")) && existsSync(join(sourceAgentDir, "models.json"))) {
	cpSync(join(sourceAgentDir, "models.json"), join(agentDir, "models.json"));
}
if (!existsSync(join(agentDir, "models-store.json")) && existsSync(join(sourceAgentDir, "models-store.json"))) {
	cpSync(join(sourceAgentDir, "models-store.json"), join(agentDir, "models-store.json"));
}
if (!existsSync(join(agentDir, "auth.json")) && existsSync(join(sourceAgentDir, "auth.json"))) {
	cpSync(join(sourceAgentDir, "auth.json"), join(agentDir, "auth.json"));
	try {
		chmodSync(join(agentDir, "auth.json"), 0o600);
	} catch {
		/* ignore */
	}
}
if (!existsSync(join(agentDir, "settings.json"))) {
	let srcSettings: Record<string, unknown> = {};
	try {
		const sp = join(sourceAgentDir, "settings.json");
		if (existsSync(sp)) srcSettings = JSON.parse(readFileSync(sp, "utf8")) as Record<string, unknown>;
	} catch {
		/* ignore */
	}
	const cleanSettings: Record<string, unknown> = {
		enableInstallTelemetry: false,
		remoteControl: { enabled: false },
		packages: [],
	};
	if (typeof srcSettings.defaultThinkingLevel === "string") {
		cleanSettings.defaultThinkingLevel = srcSettings.defaultThinkingLevel;
	}
	writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(cleanSettings, null, 2)}\n`);
}

process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_AGENT_DIR = agentDir;
// Keep XDG_CACHE_HOME under /tmp so sandboxed graders (e.g. Go's GOCACHE under safeGrade)
// inherit a writable cache path instead of a read-only outDir path.
process.env.XDG_CACHE_HOME = "/tmp/pi-autotune-h2-cache";
mkdirp(process.env.XDG_CACHE_HOME);

const workerProv = worker.split("/")[0];
const improverProv = improver.split("/")[0];
const config = {
	...DEFAULTS,
	worker,
	improver,
	concurrency: { [workerProv]: concurrency, [improverProv]: concurrency },
	workerTimeoutSec,
	editorTimeoutSec,
	workerMaxTurns: maxTurns,
	workerMaxOutputTokens: maxOutputTokens,
	recursionK: k,
	recursionMode: mode,
	probes,
	enableExtensions,
	finalSelectAtK1,
	adaptiveBudget,
	adaptiveMaxK,
	adaptiveMaxProbes,
	adaptiveFastExitMaxTurns,
	piCommand: piCmd,
};

const stopCtrl = new AbortController();
process.on("SIGINT", () => stopCtrl.abort());
process.on("SIGTERM", () => stopCtrl.abort());

const limiter = new Limiter((prov) => config.concurrency[prov] ?? 1);
await limiter.start();

const pathsObj: Paths = { agentDir, state: stateDir, work: workDir };
const job = new Job("h2-poc", {
	paths: pathsObj,
	config,
	worker,
	improver,
	limiter,
	routes: [],
	owned: {},
	hiddenPaths: [REPO_ROOT, cpDir],
	roBindPaths: [join(REPO_ROOT, "node_modules"), piCmd[0]],
	log: (line) => console.log(`[h2] ${line}`),
	signal: stopCtrl.signal,
});

const h2Rows: TaskRow[] = [];
const adaptRows: AdaptRow[] = [];

try {
	await job.init();
	console.log(
		`=== True Harness² Benchmark (${split}, ${fullTasks.length} tasks, ${bestOfN > 0 ? `bestOfN=${bestOfN}` : `k=${k}, mode=${mode}, probes=${probes}, k1sel=${finalSelectAtK1}, ext=${enableExtensions}, adaptive=${adaptiveBudget}${adaptiveBudget ? `(maxK=${adaptiveMaxK},fastExit<=${adaptiveFastExitMaxTurns}t)` : ""}, lib=${!noLibrary}`}, maxTurns=${maxTurns}, maxOut=${maxOutputTokens}) ===`,
	);

	for (const [idx, fullTask] of fullTasks.entries()) {
		if (adaptOnly) break;
		if (stopCtrl.signal.aborted) break;
		const cpPath = join(cpDir, `${bestOfN > 0 ? `bon${bestOfN}` : "h2"}_${fullTask.id}.json`);
		if (existsSync(cpPath)) {
			const cached = readJson<TaskRow | null>(cpPath, null);
			if (cached) {
				h2Rows.push(cached);
				console.log(
					`[${idx + 1}/${fullTasks.length}] ${fullTask.id} (resumed): base=${(cached.refFrac * 100).toFixed(1)}% (${cached.refTurns}t) -> ${bestOfN > 0 ? `bon${bestOfN}` : "h2"}=${(cached.h2Frac * 100).toFixed(1)}% (${cached.h2Turns}t) diff=${((cached.h2Frac - cached.refFrac) * 100).toFixed(1)} pts keepBase=${cached.keepBase}`,
				);
				continue;
			}
		}

		// Strip task.check BEFORE handing to solveTask/bestOfN so zero grader signal can ever leak!
		const blindTask = { ...fullTask, check: undefined };
		const t0 = Date.now();
		if (bestOfN > 0) {
			const bon = await job.bestOfN(blindTask, bestOfN);
			if (stopCtrl.signal.aborted) break;
			const refWs = job.runWorkspaceDir(blindTask, bon.refLabel);
			const refScore = fullTask.check && existsSync(refWs) ? await fullTask.check(refWs).catch(() => null) : null;
			const bonScore =
				fullTask.check && existsSync(bon.finalWorkspaceDir)
					? bon.finalLabel === bon.refLabel
						? refScore
						: await fullTask.check(bon.finalWorkspaceDir).catch(() => null)
					: null;
			const row: TaskRow = {
				taskId: fullTask.id,
				refScore,
				refFrac: scoreFrac(refScore),
				refTurns: bon.refMeta.turns ?? 0,
				refToolCalls: bon.refMeta.toolCalls,
				refToolErrors: bon.refMeta.toolErrors,
				refOutputTokens: bon.refMeta.outputTokens,
				refTokens: bon.refMeta.totalTokens ?? 0,
				refBudgetExceeded: bon.refMeta.budgetExceeded ?? null,
				refSecs: bon.refMeta.secs,
				h2Score: bonScore,
				h2Frac: scoreFrac(bonScore),
				h2Turns: bon.finalMeta.turns ?? 0,
				h2ToolCalls: bon.finalMeta.toolCalls,
				h2ToolErrors: bon.finalMeta.toolErrors,
				h2OutputTokens: bon.finalMeta.outputTokens,
				h2Tokens: bon.finalMeta.totalTokens ?? 0,
				h2BudgetExceeded: bon.finalMeta.budgetExceeded ?? null,
				h2Secs: bon.finalMeta.secs,
				keepBase: bon.finalLabel === bon.refLabel,
				libraryAdded: false,
				libraryUsed: [],
				adoptedFiles: [],
				totalTaskTokens: bon.totalTokens,
				elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
			};
			atomicWriteJson(cpPath, row);
			h2Rows.push(row);
			const diffPts = (row.h2Frac - row.refFrac) * 100;
			console.log(
				`[${idx + 1}/${fullTasks.length}] ${row.taskId} BON-${bestOfN} DONE in ${row.elapsedSec}s: base=${(row.refFrac * 100).toFixed(1)}% (${row.refTurns}t) -> bon=${(row.h2Frac * 100).toFixed(1)}% (${row.h2Turns}t) diff=${diffPts >= 0 ? "+" : ""}${diffPts.toFixed(1)} pts`,
			);
			continue;
		}
		let solved!: Awaited<ReturnType<typeof job.solveTask>>;
		let attempt = 0;
		while (true) {
			if (stopCtrl.signal.aborted) break;
			const armPrefix = attempt === 0 ? "" : `retry${attempt}_`;
			solved = await job.solveTask(blindTask, {
				library: noLibrary ? null : undefined,
				write: !noLibrary,
				arm: armPrefix,
			});
			const usable = !solved.summary.skipped && isUsableRun(solved.refMeta) && isUsableRun(solved.finalMeta);
			if (usable || attempt >= 2) break;
			attempt++;
			const waitSec = outageBackoffSec * attempt;
			console.log(`[h2] ${fullTask.id} unusable run (${solved.summary.skipped ?? "model error"}); backing off ${waitSec}s before retry ${attempt}/2`);
			await sleepAbortable(waitSec * 1000, stopCtrl.signal);
		}
		if (stopCtrl.signal.aborted) break;

		// Grade BOTH ref1 (base e0) and final (Harness² e') AFTER solveTask completes using frozen safe grader!
		const refWs = job.runWorkspaceDir(blindTask, solved.refLabel);
		const refScore = fullTask.check && existsSync(refWs) ? await fullTask.check(refWs).catch(() => null) : null;
		const h2Score =
			fullTask.check && existsSync(solved.finalWorkspaceDir)
				? solved.finalLabel === solved.refLabel
					? refScore
					: await fullTask.check(solved.finalWorkspaceDir).catch(() => null)
				: null;

		const refMeta: RunMeta = solved.refMeta;
		const finMeta: RunMeta = solved.finalMeta;
		const row: TaskRow = {
			taskId: fullTask.id,
			refScore,
			refFrac: scoreFrac(refScore),
			refTurns: refMeta.turns ?? 0,
			refToolCalls: refMeta.toolCalls,
			refToolErrors: refMeta.toolErrors,
			refOutputTokens: refMeta.outputTokens,
			refTokens: refMeta.totalTokens ?? 0,
			refBudgetExceeded: refMeta.budgetExceeded ?? null,
			refSecs: refMeta.secs,
			h2Score,
			h2Frac: scoreFrac(h2Score),
			h2Turns: finMeta.turns ?? 0,
			h2ToolCalls: finMeta.toolCalls,
			h2ToolErrors: finMeta.toolErrors,
			h2OutputTokens: finMeta.outputTokens,
			h2Tokens: finMeta.totalTokens ?? 0,
			h2BudgetExceeded: finMeta.budgetExceeded ?? null,
			h2Secs: finMeta.secs,
			keepBase: solved.keepBase,
			k1SelectorRan: Boolean(solved.summary.notes.select_k1),
			...(solved.summary.adaptive
				? {
						adaptiveAction: solved.summary.adaptive.action,
						adaptiveK: solved.summary.adaptive.effectiveK,
						adaptiveReasons: solved.summary.adaptive.reasons,
					}
				: {}),
			extensionFires: Object.entries(finMeta.tools).reduce(
				(acc, [tool, n]) =>
					acc + (["read", "bash", "powershell", "edit", "write", "grep", "find", "ls", "codemode", "tool_search"].includes(tool) ? 0 : n),
				0,
			),
			libraryAdded: solved.summary.library,
			libraryUsed: solved.summary.used.map((u) => u.entry),
			adoptedFiles: Object.keys(solved.adopted).sort(),
			totalTaskTokens: solved.totalTokens,
			elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
		};
		atomicWriteJson(cpPath, row);
		h2Rows.push(row);
		const diffPts = (row.h2Frac - row.refFrac) * 100;
		console.log(
			`[${idx + 1}/${fullTasks.length}] ${row.taskId} DONE in ${row.elapsedSec}s: base=${(row.refFrac * 100).toFixed(1)}% (${row.refTurns}t, err=${row.refToolErrors}${row.refBudgetExceeded ? `, ${row.refBudgetExceeded}` : ""}) -> h2=${(row.h2Frac * 100).toFixed(1)}% (${row.h2Turns}t, err=${row.h2ToolErrors}${row.h2BudgetExceeded ? `, ${row.h2BudgetExceeded}` : ""}) diff=${diffPts >= 0 ? "+" : ""}${diffPts.toFixed(1)} pts | keepBase=${row.keepBase} libAdded=${row.libraryAdded} files=${JSON.stringify(row.adoptedFiles)}`,
		);
	}

	if ((withAdapt || adaptOnly) && !stopCtrl.signal.aborted && !noLibrary) {
		console.log(`\n=== Fast Figure 7 Leave-One-Out /adapt (${fullTasks.length} tasks) ===`);
		for (const [idx, fullTask] of fullTasks.entries()) {
			if (stopCtrl.signal.aborted) break;
			const cpPath = join(cpDir, `adapt_${fullTask.id}.json`);
			if (existsSync(cpPath)) {
				const cached = readJson<AdaptRow | null>(cpPath, null);
				if (cached) {
					adaptRows.push(cached);
					console.log(`[adapt ${idx + 1}/${fullTasks.length}] ${fullTask.id} (resumed): ${(cached.adaptFrac * 100).toFixed(1)}% (${cached.adaptTurns}t, keepBase=${cached.keepBase})`);
					continue;
				}
			}
			const blindTask = { ...fullTask, check: undefined };
			const t0 = Date.now();
			let refScore: Score | null | undefined;
			let refFrac: number | undefined;
			let refTurns: number | undefined;
			if (adaptOnly) {
				const refMeta = await job.execute(blindTask, {}, "adapt_base_ref1", { keepWorkspace: true });
				const refWs = job.runWorkspaceDir(blindTask, "adapt_base_ref1");
				refScore = fullTask.check && existsSync(refWs) ? await fullTask.check(refWs).catch(() => null) : null;
				refFrac = scoreFrac(refScore);
				refTurns = refMeta.turns ?? 0;
			}
			const res = await job.adaptTask(blindTask);
			const adaptScore = fullTask.check && existsSync(res.finalWorkspaceDir) ? await fullTask.check(res.finalWorkspaceDir).catch(() => null) : null;
			const aRow: AdaptRow = {
				taskId: fullTask.id,
				...(adaptOnly ? { refScore, refFrac, refTurns } : {}),
				adaptScore,
				adaptFrac: scoreFrac(adaptScore),
				adaptTurns: res.finalMeta.turns ?? 0,
				adaptToolCalls: res.finalMeta.toolCalls,
				adaptToolErrors: res.finalMeta.toolErrors,
				adaptOutputTokens: res.finalMeta.outputTokens,
				adaptTokens: res.finalMeta.totalTokens ?? 0,
				adaptBudgetExceeded: res.finalMeta.budgetExceeded ?? null,
				keepBase: res.keepBase,
				adaptedFiles: Object.keys(res.adapted).sort(),
				totalTaskTokens: res.totalTokens,
				elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
			};
			atomicWriteJson(cpPath, aRow);
			adaptRows.push(aRow);
			const baseStr = adaptOnly ? `base=${((refFrac ?? 0) * 100).toFixed(1)}% (${refTurns}t) -> ` : "";
			console.log(
				`[adapt ${idx + 1}/${fullTasks.length}] ${aRow.taskId} DONE in ${aRow.elapsedSec}s: ${baseStr}adapt=${(aRow.adaptFrac * 100).toFixed(1)}% (${aRow.adaptTurns}t, keepBase=${aRow.keepBase}, files=${JSON.stringify(aRow.adaptedFiles)})`,
			);
		}
	}
} finally {
	await limiter.stop();
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const adaptBaseMean = adaptOnly && adaptRows.length ? avg(adaptRows.map((r) => r.refFrac ?? 0)) : null;
const summary = {
	worker,
	improver,
	split,
	k,
	mode,
	probes,
	finalSelectAtK1,
	enableExtensions,
	adaptiveBudget,
	adaptiveMaxK,
	adaptiveMaxProbes,
	adaptiveFastExitMaxTurns,
	adaptOnly,
	seedLibraryDir: seedLibraryDir || null,
	maxTurns,
	maxOutputTokens,
	noLibrary,
	tasksCompleted: adaptOnly ? adaptRows.length : h2Rows.length,
	baseMean: adaptOnly ? (adaptBaseMean ?? 0) : avg(h2Rows.map((r) => r.refFrac)),
	h2Mean: adaptOnly ? avg(adaptRows.map((r) => r.adaptFrac)) : avg(h2Rows.map((r) => r.h2Frac)),
	delta: adaptOnly
		? avg(adaptRows.map((r) => r.adaptFrac)) - (adaptBaseMean ?? 0)
		: avg(h2Rows.map((r) => r.h2Frac)) - avg(h2Rows.map((r) => r.refFrac)),
	baseMeanTurns: adaptOnly ? avg(adaptRows.map((r) => r.refTurns ?? 0)) : avg(h2Rows.map((r) => r.refTurns)),
	h2MeanTurns: adaptOnly ? avg(adaptRows.map((r) => r.adaptTurns)) : avg(h2Rows.map((r) => r.h2Turns)),
	baseBudgetHits: h2Rows.filter((r) => !!r.refBudgetExceeded).length,
	h2BudgetHits: h2Rows.filter((r) => !!r.h2BudgetExceeded).length,
	keepBaseRate: adaptOnly ? avg(adaptRows.map((r) => (r.keepBase ? 1 : 0))) : avg(h2Rows.map((r) => (r.keepBase ? 1 : 0))),
	totalTokensM: (adaptOnly ? adaptRows : h2Rows).reduce((a, r) => a + r.totalTaskTokens, 0) / 1e6,
	adaptMean: adaptRows.length ? avg(adaptRows.map((r) => r.adaptFrac)) : null,
	h2Rows,
	adaptRows,
};
atomicWriteJson(join(outDir, "summary.json"), summary);

console.log("\n============================================================");
console.log(`TRUE HARNESS² SUMMARY (${h2Rows.length}/${fullTasks.length} tasks)`);
console.log(`Base (e0) mean:       ${(summary.baseMean * 100).toFixed(2)}% (mean turns: ${summary.baseMeanTurns.toFixed(1)}, budgetHits: ${summary.baseBudgetHits}/${h2Rows.length})`);
console.log(`Harness² (e') mean:   ${(summary.h2Mean * 100).toFixed(2)}% (mean turns: ${summary.h2MeanTurns.toFixed(1)}, budgetHits: ${summary.h2BudgetHits}/${h2Rows.length})`);
console.log(`Delta (H2 - Base):    ${summary.delta >= 0 ? "+" : ""}${(summary.delta * 100).toFixed(2)} pts`);
console.log(`Keep-base rate:       ${(summary.keepBaseRate * 100).toFixed(0)}%`);
console.log(`Total tokens:         ${summary.totalTokensM.toFixed(2)}M`);
if (summary.adaptMean !== null) {
	console.log(`Fast /adapt (LOO):    ${(summary.adaptMean * 100).toFixed(2)}% (delta vs base: ${((summary.adaptMean - summary.baseMean) * 100 >= 0 ? "+" : "")}${((summary.adaptMean - summary.baseMean) * 100).toFixed(2)} pts)`);
}
console.log("============================================================");
