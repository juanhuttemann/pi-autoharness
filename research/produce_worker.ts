#!/usr/bin/env node
// Produce worker: executes a candidate/champion worktree's OWN /learn pipeline
// (trainTask over TRAIN with task.check stripped, then consolidate) in an isolated
// subprocess so candidate code never loads inside the frozen scoring process.
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createJiti } from "jiti";

const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
};

const repoDir = resolve(opt("--repo") ?? "");
const outFile = resolve(opt("--out") ?? "");
const scratchDir = resolve(opt("--scratch") ?? "");
const worker = opt("--worker") ?? "";
const improver = opt("--improver") ?? worker;
const piCmd = (opt("--pi") ?? "pi").split(" ").filter(Boolean);
const concurrency = Math.max(1, Number(opt("--concurrency") ?? "4"));
const trainPaths = JSON.parse(opt("--train-json") ?? "[]") as string[];
const hiddenPaths = JSON.parse(opt("--hidden-json") ?? "[]") as string[];
const roBindPaths = JSON.parse(opt("--robind-json") ?? "[]") as string[];
const budget = JSON.parse(opt("--budget-json") ?? "{}") as {
	workerMaxTurns?: number;
	workerMaxOutputTokens?: number;
	workerTimeoutSec?: number;
	editorTimeoutSec?: number;
	learnMaxTokens?: number;
	consolidateReserveTokens?: number;
};
const sourceAgentDir = opt("--source-agent-dir") ?? "";

if (!repoDir || !outFile || !scratchDir || !worker || !trainPaths.length) {
	console.error("produce_worker: missing required arguments");
	process.exit(2);
}

// Create a strictly private Pi config dir (never touching live ~/.pi/agent).
const agentDir = join(scratchDir, "agent");
const stateDir = join(agentDir, "pi-autotune");
const workDir = join(scratchDir, "work");
const cacheDir = join(scratchDir, "cache");
for (const d of [agentDir, stateDir, workDir, cacheDir]) mkdirSync(d, { recursive: true });

if (sourceAgentDir && existsSync(sourceAgentDir)) {
	const modelsSrc = join(sourceAgentDir, "models.json");
	if (existsSync(modelsSrc)) cpSync(modelsSrc, join(agentDir, "models.json"));
	const auth = join(sourceAgentDir, "auth.json");
	if (existsSync(auth)) symlinkSync(auth, join(agentDir, "auth.json"));
	// Seed a clean settings.json (no personal packages / piBolt overlays) so workers and
	// editors never stall running `npm install` or load unrelated user extensions.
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
} else {
	writeFileSync(join(agentDir, "settings.json"), '{"enableInstallTelemetry":false,"packages":[]}\n');
}

process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_AGENT_DIR = agentDir;
process.env.XDG_CACHE_HOME = cacheDir;

const jiti = createJiti(join(repoDir, "src", "engine.ts"));
const { DEFAULTS } = (await jiti.import("./config.ts")) as typeof import("../src/config.ts");
const { BudgetExhaustedError, Job } = (await jiti.import("./engine.ts")) as typeof import("../src/engine.ts");
const { Limiter } = (await jiti.import("./proxy.ts")) as typeof import("../src/proxy.ts");
const { loadFolderTasks } = (await jiti.import("./tasks.ts")) as typeof import("../src/tasks.ts");
const { treesEqual } = (await jiti.import("./tree.ts")) as typeof import("../src/tree.ts");

// Load TRAIN tasks and STRIP task.check so no score or grades/ file ever exists during /learn.
const trainTasks = loadFolderTasks(trainPaths).map((t) => ({ ...t, check: undefined }));

const workerProv = worker.split("/")[0];
const improverProv = improver.split("/")[0];
const reserveTokens = budget.consolidateReserveTokens ?? 0;
const trainBudgetTokens =
	budget.learnMaxTokens && reserveTokens > 0 && budget.learnMaxTokens > reserveTokens
		? budget.learnMaxTokens - reserveTokens
		: budget.learnMaxTokens;
const config = {
	...DEFAULTS,
	worker,
	improver,
	concurrency: { [workerProv]: concurrency, [improverProv]: concurrency },
	workerTimeoutSec: budget.workerTimeoutSec ?? DEFAULTS.workerTimeoutSec,
	editorTimeoutSec: budget.editorTimeoutSec ?? DEFAULTS.editorTimeoutSec,
	workerMaxTurns: budget.workerMaxTurns,
	workerMaxOutputTokens: budget.workerMaxOutputTokens,
	learnMaxTokens: trainBudgetTokens,
	piCommand: piCmd,
};

const limiter = new Limiter((prov) => config.concurrency[prov] ?? 1);
await limiter.start();

// Abort cleanly if signaled OR if parent evaluate.ts dies abruptly (prevents orphaned workers burning GPU/tokens).
const initialPpid = process.ppid;
const stopCtrl = new AbortController();
const triggerStop = () => {
	if (!stopCtrl.signal.aborted) stopCtrl.abort();
};
process.on("SIGINT", triggerStop);
process.on("SIGTERM", triggerStop);
const ppidWatch = setInterval(() => {
	if (initialPpid <= 1) return;
	if (process.ppid !== initialPpid) {
		triggerStop();
		return;
	}
	try {
		process.kill(initialPpid, 0);
	} catch {
		triggerStop();
	}
}, 2000);
ppidWatch.unref();

const logs: string[] = [];
const job = new Job("produce", {
	paths: { agentDir, state: stateDir, work: workDir },
	config,
	worker,
	improver,
	limiter,
	routes: [],
	owned: {},
	hiddenPaths: [...hiddenPaths, repoDir],
	roBindPaths,
	log: (line) => logs.push(line),
	signal: stopCtrl.signal,
});

interface FunnelStats {
	tasksRun: number;
	tasksSkipped: number;
	adoptedChanged: number;
	libraryAdded: number;
	editorFallbacks: number;
	budgetHit: boolean;
}

const funnel: FunnelStats = {
	tasksRun: 0,
	tasksSkipped: 0,
	adoptedChanged: 0,
	libraryAdded: 0,
	editorFallbacks: 0,
	budgetHit: false,
};

let overlay: Record<string, string> = {};
let errorMsg: string | undefined;

try {
	await job.init();
	for (const task of trainTasks) {
		try {
			const s = await job.trainTask(task);
			funnel.tasksRun++;
			if (s.skipped) funnel.tasksSkipped++;
			if (s.adoptedChanged) funnel.adoptedChanged++;
			if (s.library) funnel.libraryAdded++;
			for (const note of Object.values(s.notes)) {
				if (note.startsWith("FALLBACK")) funnel.editorFallbacks++;
			}
		} catch (e) {
			if (e instanceof BudgetExhaustedError || (e as Error)?.name === "BudgetExhaustedError") {
				funnel.budgetHit = true;
				break;
			}
			funnel.tasksSkipped++;
			logs.push(`task ${task.id} error: ${(e as Error).message}`);
		}
	}
	// Restore full learnMaxTokens (releasing consolidateReserveTokens) so consolidate()
	// can always run on lessons already learned instead of discarding them on budgetHit.
	if (budget.learnMaxTokens) {
		config.learnMaxTokens = Math.max(budget.learnMaxTokens, job.totalTokens + Math.max(reserveTokens, 500_000));
	}
	try {
		const cons = await job.consolidate();
		overlay = cons.tree;
		if (cons.fellBack) funnel.editorFallbacks++;
	} catch (e) {
		if (e instanceof BudgetExhaustedError || (e as Error)?.name === "BudgetExhaustedError") {
			funnel.budgetHit = true;
			overlay = {};
		} else {
			throw e;
		}
	}
} catch (e) {
	errorMsg = (e as Error).message ?? String(e);
} finally {
	clearInterval(ppidWatch);
	process.off("SIGINT", triggerStop);
	process.off("SIGTERM", triggerStop);
	await limiter.stop();
}

const out = {
	ok: !errorMsg,
	error: errorMsg,
	overlay,
	keepBase: treesEqual(overlay, {}),
	learnTokens: job.totalTokens,
	workerTokens: job.workerTokens,
	editorTokens: job.editorTokens,
	spendUsd: job.workerCost + job.editorCost,
	funnel,
	logs: logs.slice(-80),
};
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(out, null, 2)}\n`);
if (!out.ok) process.exit(1);
