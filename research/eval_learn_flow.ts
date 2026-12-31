#!/usr/bin/env node
// Benchmarks the actual user-facing pi-autotune flow:
//   Phase 1 (/learn): Job.trainTask() with default settings (task.check stripped) builds an
//     Experience Library from training tasks.
//   Phase 2 (live use): Single-pass Pi runs with the real extension (`-e ./src/index.ts`,
//     zero extra LLM calls, automatic before_agent_start retrieveForPrompt() injection)
//     compared against bare Pi across:
//       - recurring tasks (fresh workspaces in the same repo/domain; /learn had no grader access)
//       - held-out sister-domain tasks (unseen during /learn)
//       - unrelated control tasks (verifying zero false-positive injection)
//
// Usage:
//   node --import jiti/register research/eval_learn_flow.ts \
//     --worker openrouter/deepseek/deepseek-v4.1-flash-1214 \
//     --out-dir /var/tmp/pi-autotune-learn-flow
import { spawn } from "node:child_process";
import {
	chmodSync,
	cpSync,
	createWriteStream,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { routeModels } from "../src/agentdir.ts";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { Job } from "../src/engine.ts";
import { parseEvents } from "../src/events.ts";
import { Library } from "../src/library.ts";
import { CHILD_ENV, piCommand } from "../src/pi.ts";
import { Limiter } from "../src/proxy.ts";
import { retrieveForPrompt } from "../src/retrieve.ts";
import { sandboxArgs, sandboxProblem } from "../src/sandbox.ts";
import { loadFolderTasks, type Score, type Task } from "../src/tasks.ts";
import { killTree, mkdirp, readJson, rmrf, Semaphore, writeText } from "../src/util.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (name: string, dflt?: string): string | undefined => {
	const i = argv.indexOf(name);
	return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name: string) => argv.includes(name);

const DEFAULT_TRAIN = [
	"review/bench/b37-rfc9110-9111-http-cache-engine",
	"review/bench/b28-event-sourcing-migration",
	"review/bench/b38-live-osv-spdx-supplychain-solver",
	"review/bench/b39-distributed-wal-kv-recovery",
];
const DEFAULT_SISTER = [
	"review/bench/b30-rfc-conformance-audit",
	"review/bench/b32-live-pkg-supplychain-audit",
	"review/bench/b24-ledger-audit",
	"review/bench/b35-live-rfc-iana-drift-investigation",
];
const DEFAULT_CONTROL = [
	"review/bench/b12-semver",
	"review/bench/b14-roman",
	"review/bench/b26-premise-trap",
	"review/bench/b29-go-dag-scheduler",
];

const parseDirList = (argName: string, fallback: string[]) => {
	const raw = opt(argName);
	if (raw === "none" || raw === "") return [];
	return (raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : fallback).map((p) => resolve(REPO_ROOT, p));
};

const worker = opt("--worker") ?? "";
const improver = opt("--improver") ?? worker;
const outDir = resolve(opt("--out-dir") ?? "/var/tmp/pi-autotune-learn-flow");
const trainDirs = parseDirList("--train-dirs", DEFAULT_TRAIN);
const recurringDirs = parseDirList("--recurring-dirs", DEFAULT_TRAIN);
const sisterDirs = parseDirList("--sister-dirs", DEFAULT_SISTER);
const controlDirs = parseDirList("--control-dirs", DEFAULT_CONTROL);
const recurringReps = Math.max(0, Number(opt("--recurring-reps", "3")));
const sisterReps = Math.max(0, Number(opt("--sister-reps", "2")));
const controlReps = Math.max(0, Number(opt("--control-reps", "1")));
const k = Math.max(1, Number(opt("--k", "1")));
const probes = Math.max(1, Number(opt("--probes", "1")));
const concurrency = Math.max(1, Number(opt("--concurrency", "4")));
const maxTurns = Math.max(1, Number(opt("--max-turns", "35")));
const maxOutputTokens = Math.max(1000, Number(opt("--max-output-tokens", "40000")));
const workerTimeoutSec = Math.max(60, Number(opt("--worker-timeout", "900")));
const editorTimeoutSec = Math.max(60, Number(opt("--editor-timeout", "900")));
const skipTrain = flag("--skip-train");
const seedLibraryDir = opt("--seed-library") ? resolve(opt("--seed-library")!) : "";
const sourceAgentDir = opt("--source-agent-dir") ?? (process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent"));

const piCmdStr =
	opt("--pi") ??
	process.env.PI_CMD ??
	(existsSync(join(REPO_ROOT, "node_modules", ".bin", "pi"))
		? realpathSync(join(REPO_ROOT, "node_modules", ".bin", "pi"))
		: "pi");
const piCmd = piCmdStr.split(" ").filter(Boolean);

if (!worker || !worker.includes("/")) {
	console.error("eval_learn_flow: --worker provider/model is required");
	process.exit(2);
}

function atomicWriteJson(path: string, data: unknown): void {
	mkdirp(dirname(path));
	const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
	renameSync(tmp, path);
}

function scoreFrac(g: Score | null): number {
	return g && g.total > 0 ? g.passed / g.total : 0;
}

function splitModel(model: string): [string, string] {
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1) throw new Error(`invalid model id "${model}"`);
	return [model.slice(0, slash), model.slice(slash + 1).split(":")[0]];
}

type EvalGroup = "recurring" | "sister" | "control";

interface TrainRow {
	taskId: string;
	adoptedChanged: boolean;
	libraryAdded: boolean;
	components: string[];
	used: string[];
	skipped: string | null;
	tokens: number;
	costUsd: number;
	elapsedSec: number;
}

interface EvalRow {
	group: EvalGroup;
	taskId: string;
	rep: number;
	arm: "bare" | "library";
	score: Score | null;
	frac: number;
	rc: number | "timeout" | null;
	turns: number;
	toolCalls: number;
	toolErrors: number;
	skillReads: number;
	totalTokens: number;
	outputTokens: number;
	costUsd: number;
	budgetExceeded: string | null;
	elapsedSec: number;
	matchedEntries: string[];
	matchedSkills: string[];
	injectedChars: number;
	liveSectionInjected: boolean;
	liveSkillsLoaded: string[];
}

const trainTasks = trainDirs.length ? loadFolderTasks(trainDirs) : [];
const recurringTasks = recurringDirs.length && recurringReps > 0 ? loadFolderTasks(recurringDirs) : [];
const sisterTasks = sisterDirs.length && sisterReps > 0 ? loadFolderTasks(sisterDirs) : [];
const controlTasks = controlDirs.length && controlReps > 0 ? loadFolderTasks(controlDirs) : [];

// Isolated agent/state/work directories (never touches ~/.pi/agent).
const agentDir = join(outDir, "agent");
const stateDir = join(agentDir, "pi-autotune");
const workDir = join(outDir, "work");
const cpDir = join(outDir, "checkpoints");
for (const d of [agentDir, stateDir, workDir, cpDir]) mkdirSync(d, { recursive: true });

if (seedLibraryDir && existsSync(seedLibraryDir) && !existsSync(join(stateDir, "library"))) {
	cpSync(seedLibraryDir, join(stateDir, "library"), { recursive: true });
}

for (const file of ["models.json", "models-store.json", "auth.json"]) {
	if (!existsSync(join(agentDir, file)) && existsSync(join(sourceAgentDir, file))) {
		cpSync(join(sourceAgentDir, file), join(agentDir, file));
		if (file === "auth.json") {
			try {
				chmodSync(join(agentDir, file), 0o600);
			} catch {
				/* ignore */
			}
		}
	}
}
if (!existsSync(join(agentDir, "settings.json"))) {
	writeFileSync(
		join(agentDir, "settings.json"),
		`${JSON.stringify({ enableInstallTelemetry: false, remoteControl: { enabled: false }, packages: [] }, null, 2)}\n`,
	);
}

process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_AGENT_DIR = agentDir;
process.env.XDG_CACHE_HOME = "/tmp/pi-autotune-learn-flow-cache";
mkdirp(process.env.XDG_CACHE_HOME);

const sbxProb = await sandboxProblem();
if (sbxProb) {
	console.error(`eval_learn_flow: bubblewrap sandbox required (${sbxProb})`);
	process.exit(1);
}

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
	probes,
	piCommand: piCmd,
};

const stopCtrl = new AbortController();
process.on("SIGINT", () => stopCtrl.abort());
process.on("SIGTERM", () => stopCtrl.abort());

const limiter = new Limiter((prov) => config.concurrency[prov] ?? 1);
await limiter.start();

const roBinds = [
	join(REPO_ROOT, "src"),
	join(REPO_ROOT, "prompts"),
	join(REPO_ROOT, "node_modules"),
	join(REPO_ROOT, "package.json"),
	piCmd[0],
].filter((p) => existsSync(p));

/**
 * Run a single Pi task directly in RPC mode inside bubblewrap.
 * When `arm === "library"`, loads the real `-e ./src/index.ts` extension WITHOUT AUTOTUNE_CHILD,
 * so Pi runs the actual before_agent_start -> retrieveForPrompt() -> applyPromptInjection() hook.
 */
async function runSinglePass(
	task: Task,
	group: EvalGroup,
	rep: number,
	arm: "bare" | "library",
	libraryDir: string,
): Promise<EvalRow> {
	const runId = `${group}.${task.id}.r${rep}.${arm}`;
	const wd = join(workDir, "eval_scratch", `${group}_${task.id}_r${rep}_${arm}`);
	rmrf(wd);
	const wsRoot = join(wd, "workspace");
	const cwd = await task.prepareWorkspace(wsRoot);
	const probeAgent = join(wd, "agent");
	mkdirp(probeAgent);

	for (const file of ["models.json", "models-store.json"]) {
		if (existsSync(join(agentDir, file))) cpSync(join(agentDir, file), join(probeAgent, file));
	}
	if (existsSync(join(agentDir, "auth.json"))) {
		cpSync(join(agentDir, "auth.json"), join(probeAgent, "auth.json"));
		try {
			chmodSync(join(probeAgent, "auth.json"), 0o600);
		} catch {
			/* ignore */
		}
	}
	writeFileSync(
		join(probeAgent, "settings.json"),
		`${JSON.stringify({ enableInstallTelemetry: false, remoteControl: { enabled: false }, packages: [] }, null, 2)}\n`,
	);

	let matchedEntries: string[] = [];
	let matchedSkills: string[] = [];
	let injectedChars = 0;

	if (arm === "library") {
		const probeState = join(probeAgent, "pi-autotune");
		mkdirp(probeState);
		if (existsSync(libraryDir)) cpSync(libraryDir, join(probeState, "library"), { recursive: true });
		writeFileSync(join(probeState, "config.json"), `${JSON.stringify({ autoRetrieve: true }, null, 2)}\n`);

		const lib = new Library(join(probeState, "library"));
		const inj = retrieveForPrompt(lib, task.prompt, cwd);
		matchedEntries = inj.entries;
		matchedSkills = inj.skills.map((s) => s.name);
		injectedChars = inj.sectionText.length;
	}

	routeModels(probeAgent, runId, limiter, []);

	const env: NodeJS.ProcessEnv = {};
	for (const [key, val] of Object.entries(process.env)) {
		if (!key.startsWith("PI_") && key !== CHILD_ENV) env[key] = val;
	}
	env.PI_CODING_AGENT_DIR = probeAgent;
	env.PI_SKIP_VERSION_CHECK = "1";
	if (arm === "bare") env[CHILD_ENV] = "1";

	const [cmd, ...pre] = piCommand(piCmd);
	const [provider, id] = splitModel(worker);
	const args = [
		...pre,
		"--mode",
		"rpc",
		"--no-session",
		...(arm === "library" ? ["-e", join(REPO_ROOT, "src", "index.ts")] : ["-ne"]),
		"--provider",
		provider,
		"--model",
		id,
	];

	const hidden = [
		REPO_ROOT,
		cpDir,
		join(homedir(), ".pi", "agent"),
		join(homedir(), ".cache", "pi-autotune"),
		...(task.hiddenPaths ?? []),
	];
	const authPath = join(agentDir, "auth.json");
	const [c, a] = sandboxArgs(cmd, args, {
		writable: [wd, authPath],
		hidden,
		roBind: roBinds,
		network: true,
	});

	const logDir = join(outDir, "eval_logs");
	mkdirp(logDir);
	const eventsPath = join(logDir, `${group}_${task.id}_r${rep}_${arm}.jsonl`);
	const out = createWriteStream(eventsPath);
	const t0 = Date.now();

	let liveTurns = 0;
	let liveOutTokens = 0;
	let budgetExceeded: string | null = null;

	const procRes = await new Promise<{ code: number | null; timedOut: boolean; stderr: string }>((resolveProc) => {
		const child = spawn(c, a, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
		child.stdin.on("error", () => {});
		let buf = Buffer.alloc(0);
		let stderr = "";
		let timedOut = false;
		let finished = false;
		let shuttingDown = false;
		let cleanShutdown = false;
		let shutdownTimer: ReturnType<typeof setTimeout> | undefined;

		const send = (obj: Record<string, unknown>) => {
			if (finished || child.stdin.destroyed || !child.stdin.writable) return;
			try {
				child.stdin.write(`${JSON.stringify(obj)}\n`);
			} catch {
				/* ignore */
			}
		};
		const hardKill = () => {
			if (!child.pid) return;
			killTree(child.pid);
			try {
				child.kill("SIGKILL");
			} catch {
				/* ignore */
			}
		};
		const beginShutdown = (clean = false) => {
			if (shuttingDown || finished) return;
			shuttingDown = true;
			cleanShutdown = clean;
			try {
				child.stdin.end();
			} catch {
				/* ignore */
			}
			shutdownTimer = setTimeout(hardKill, 5_000);
			shutdownTimer.unref?.();
		};

		const timer = setTimeout(() => {
			timedOut = true;
			hardKill();
		}, workerTimeoutSec * 1000);
		const onAbort = () => hardKill();
		stopCtrl.signal.addEventListener("abort", onAbort, { once: true });

		let turnIdx = 0;
		const turns = task.turns?.length ? task.turns : [task.prompt];
		const sendNextTurn = () => {
			if (turnIdx >= turns.length) {
				beginShutdown(true);
				return;
			}
			const message = turns[turnIdx++];
			send({ id: `turn-${turnIdx}`, type: "prompt", message });
		};

		const handleRecord = (line: string) => {
			out.write(`${line}\n`);
			let ev: { type?: string; message?: { role?: string; usage?: { output?: number } } };
			try {
				ev = JSON.parse(line);
			} catch {
				return;
			}
			if (ev.type === "message_end" && ev.message?.role === "assistant") {
				liveTurns++;
				liveOutTokens += ev.message.usage?.output ?? 0;
				if (!budgetExceeded && liveTurns >= maxTurns) {
					budgetExceeded = `maxTurns (${liveTurns}/${maxTurns})`;
					send({ id: "abort-budget", type: "abort" });
					beginShutdown(true);
				} else if (!budgetExceeded && liveOutTokens >= maxOutputTokens) {
					budgetExceeded = `maxOutputTokens (${liveOutTokens}/${maxOutputTokens})`;
					send({ id: "abort-budget", type: "abort" });
					beginShutdown(true);
				}
			}
			if (ev.type === "agent_settled") {
				if (budgetExceeded) beginShutdown(true);
				else sendNextTurn();
			}
		};

		child.stdout.on("data", (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			let nl = buf.indexOf(0x0a);
			while (nl !== -1) {
				const raw = buf.subarray(0, nl);
				buf = buf.subarray(nl + 1);
				const s = raw.toString("utf8").replace(/\r$/, "");
				if (s) handleRecord(s);
				nl = buf.indexOf(0x0a);
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
			if (stderr.length > 8192) stderr = stderr.slice(-8192);
		});
		child.on("close", (code) => {
			finished = true;
			clearTimeout(timer);
			if (shutdownTimer) clearTimeout(shutdownTimer);
			stopCtrl.signal.removeEventListener("abort", onAbort);
			if (buf.length) {
				const tail = buf.toString("utf8").replace(/\r$/, "");
				if (tail) handleRecord(tail);
			}
			resolveProc({ code: cleanShutdown && code === null ? 0 : code, timedOut, stderr });
		});

		sendNextTurn();
	});

	await new Promise<void>((res) => out.end(res));
	const elapsedSec = Math.round((Date.now() - t0) / 100) / 10;
	writeText(eventsPath.replace(/\.jsonl$/, ".stderr"), procRes.stderr);

	const stats = parseEvents(readFileSync(eventsPath, "utf8"));
	const rc = procRes.timedOut ? "timeout" : procRes.code;
	const score = task.check ? await task.check(wsRoot).catch(() => null) : null;
	rmrf(wd);

	return {
		group,
		taskId: task.id,
		rep,
		arm,
		score,
		frac: scoreFrac(score),
		rc,
		turns: stats.turns,
		toolCalls: stats.toolCalls,
		toolErrors: stats.toolErrors,
		skillReads: stats.skillReads,
		totalTokens: stats.totalTokens,
		outputTokens: stats.outputTokens,
		costUsd: stats.cost,
		budgetExceeded,
		elapsedSec,
		matchedEntries,
		matchedSkills,
		injectedChars,
		liveSectionInjected: stats.system.sections.includes("pi-autotune-library"),
		liveSkillsLoaded: stats.system.skills,
	};
}

const trainRows: TrainRow[] = [];
const evalRows: EvalRow[] = [];

try {
	const pathsObj: Paths = { agentDir, state: stateDir, work: workDir };
	const job = new Job("learn-flow", {
		paths: pathsObj,
		config,
		worker,
		improver,
		limiter,
		routes: [],
		owned: {},
		hiddenPaths: [REPO_ROOT, cpDir],
		roBindPaths: roBinds,
		log: (line) => console.log(`[learn] ${line}`),
		signal: stopCtrl.signal,
	});
	await job.init();

	if (!skipTrain) {
		console.log(`=== Phase 1: Actual /learn (${trainTasks.length} tasks, k=${k}, probes=${probes}, model=${worker}) ===`);
		for (const [idx, fullTask] of trainTasks.entries()) {
			if (stopCtrl.signal.aborted) break;
			const cpPath = join(cpDir, `train_${fullTask.id}.json`);
			if (existsSync(cpPath)) {
				const cached = readJson<TrainRow | null>(cpPath, null);
				if (cached) {
					trainRows.push(cached);
					console.log(`[learn ${idx + 1}/${trainTasks.length}] ${cached.taskId} (resumed): lib=${cached.libraryAdded} changed=${cached.adoptedChanged} files=${JSON.stringify(cached.components)}`);
					continue;
				}
			}
			const blindTask = { ...fullTask, check: undefined };
			const t0 = Date.now();
			const tokBefore = job.totalTokens;
			const costBefore = job.workerCost + job.editorCost;
			const summary = await job.trainTask(blindTask, { library: job.lib, write: true });
			const row: TrainRow = {
				taskId: fullTask.id,
				adoptedChanged: summary.adoptedChanged,
				libraryAdded: summary.library,
				components: summary.library ? Object.keys(job.lib.harness(fullTask.id)).sort() : [],
				used: summary.used.map((u) => u.entry),
				skipped: summary.skipped ?? null,
				tokens: job.totalTokens - tokBefore,
				costUsd: Math.round((job.workerCost + job.editorCost - costBefore) * 10000) / 10000,
				elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
			};
			atomicWriteJson(cpPath, row);
			trainRows.push(row);
			console.log(
				`[learn ${idx + 1}/${trainTasks.length}] ${row.taskId} DONE in ${row.elapsedSec}s: libAdded=${row.libraryAdded} changed=${row.adoptedChanged} files=${JSON.stringify(row.components)} tokens=${(row.tokens / 1e6).toFixed(2)}M ($${row.costUsd.toFixed(4)})`,
			);
		}
	}

	const libraryDir = join(stateDir, "library");
	const trainedLib = new Library(libraryDir);
	console.log(`\nTrained Experience Library entries (${trainedLib.entries().length}): ${trainedLib.entries().join(", ") || "(none)"}`);

	if (!trainedLib.entries().length) {
		console.log("Skipping Phase 2: /learn produced 0 library entries (all training runs kept base).");
	} else {
		const evalJobs: Array<{ task: Task; group: EvalGroup; rep: number; arm: "bare" | "library" }> = [];
		const addGroup = (tasks: Task[], group: EvalGroup, nReps: number) => {
			for (let r = 1; r <= nReps; r++) {
				for (const t of tasks) {
					const order: Array<"bare" | "library"> = r % 2 === 1 ? ["bare", "library"] : ["library", "bare"];
					for (const arm of order) evalJobs.push({ task: t, group, rep: r, arm });
				}
			}
		};
		addGroup(recurringTasks, "recurring", recurringReps);
		addGroup(sisterTasks, "sister", sisterReps);
		addGroup(controlTasks, "control", controlReps);

		console.log(
			`\n=== Phase 2: Live Single-Pass Retrieval (${recurringTasks.length} recurring × ${recurringReps}, ${sisterTasks.length} sister × ${sisterReps}, ${controlTasks.length} control × ${controlReps}) ===`,
		);

		const evalSem = new Semaphore(concurrency);
		const evalResults = await Promise.all(
			evalJobs.map((item, idx) =>
				evalSem.with(async () => {
					if (stopCtrl.signal.aborted) return null;
					const cpPath = join(cpDir, `eval_${item.group}_${item.task.id}_r${item.rep}_${item.arm}.json`);
					if (existsSync(cpPath)) {
						const cached = readJson<EvalRow | null>(cpPath, null);
						if (cached) {
							console.log(
								`[eval ${idx + 1}/${evalJobs.length}] ${cached.group}/${cached.taskId} r${cached.rep} ${cached.arm} (resumed): ${(cached.frac * 100).toFixed(1)}% (${cached.turns}t, err=${cached.toolErrors}, matched=${JSON.stringify(cached.matchedEntries)}, liveSec=${cached.liveSectionInjected})`,
							);
							return cached;
						}
					}
					const row = await runSinglePass(item.task, item.group, item.rep, item.arm, libraryDir);
					atomicWriteJson(cpPath, row);
					console.log(
						`[eval ${idx + 1}/${evalJobs.length}] ${row.group}/${row.taskId} r${row.rep} ${row.arm} DONE in ${row.elapsedSec}s: ${(row.frac * 100).toFixed(1)}% (${row.score?.passed ?? 0}/${row.score?.total ?? 0}, ${row.turns}t, err=${row.toolErrors}, skillsRead=${row.skillReads}, matched=${JSON.stringify(row.matchedEntries)}, liveSec=${row.liveSectionInjected}, $${row.costUsd.toFixed(4)})`,
					);
					return row;
				}),
			),
		);
		for (const r of evalResults) if (r) evalRows.push(r);
	}

	const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
	const groupStats = (g: EvalGroup) => {
		const bare = evalRows.filter((r) => r.group === g && r.arm === "bare");
		const lib = evalRows.filter((r) => r.group === g && r.arm === "library");
		return {
			runsPerArm: bare.length,
			bareMean: avg(bare.map((r) => r.frac)),
			libMean: avg(lib.map((r) => r.frac)),
			bareTurns: avg(bare.map((r) => r.turns)),
			libTurns: avg(lib.map((r) => r.turns)),
			bareErrors: bare.reduce((a, r) => a + r.toolErrors, 0),
			libErrors: lib.reduce((a, r) => a + r.toolErrors, 0),
			bareBudgetHits: bare.filter((r) => !!r.budgetExceeded).length,
			libBudgetHits: lib.filter((r) => !!r.budgetExceeded).length,
			matchedRuns: lib.filter((r) => r.matchedEntries.length > 0).length,
			liveSectionRuns: lib.filter((r) => r.liveSectionInjected).length,
		};
	};

	const summary = {
		model: worker,
		improver,
		k,
		probes,
		maxTurns,
		maxOutputTokens,
		trainedEntries: trainedLib.entries(),
		trainRows,
		evalRows,
		groups: {
			recurring: groupStats("recurring"),
			sister: groupStats("sister"),
			control: groupStats("control"),
		},
		totals: {
			trainTokensM: trainRows.reduce((a, r) => a + r.tokens, 0) / 1e6,
			trainCostUsd: Math.round(trainRows.reduce((a, r) => a + r.costUsd, 0) * 10000) / 10000,
			evalCostUsd: Math.round(evalRows.reduce((a, r) => a + r.costUsd, 0) * 10000) / 10000,
		},
	};
	atomicWriteJson(join(outDir, "summary.json"), summary);

	console.log("\n============================================================");
	console.log(`ACTUAL /learn + AUTO-RETRIEVE SUMMARY (${worker})`);
	console.log(`Trained entries (${summary.trainedEntries.length}): [${summary.trainedEntries.join(", ")}] ($${summary.totals.trainCostUsd.toFixed(4)})`);
	for (const g of ["recurring", "sister", "control"] as const) {
		const s = summary.groups[g];
		if (!s.runsPerArm) continue;
		console.log(
			`  ${g.padEnd(10)} (${s.runsPerArm} runs/arm): bare ${(s.bareMean * 100).toFixed(1)}% (${s.bareTurns.toFixed(1)}t, ${s.bareErrors} err, ${s.bareBudgetHits} cap) -> library ${(s.libMean * 100).toFixed(1)}% (${s.libTurns.toFixed(1)}t, ${s.libErrors} err, ${s.libBudgetHits} cap) | injected=${s.matchedRuns}/${s.runsPerArm} (liveSec=${s.liveSectionRuns}/${s.runsPerArm})`,
		);
	}
	console.log(`Total eval spend: $${summary.totals.evalCostUsd.toFixed(4)} | Summary: ${join(outDir, "summary.json")}`);
	console.log("============================================================");
} finally {
	await limiter.stop();
}
