import { appendFileSync, cpSync, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { type AdaptiveDecision, decideAdaptiveBudget, DEFAULT_ADAPTIVE_POLICY, isDeliverableEmpty } from "./adaptive.ts";
import { configHash, makeEditorAgent, makeProbeAgent, type Route, routeModels, snapshot } from "./agentdir.ts";
import type { Config, Paths } from "./config.ts";
import { checkExtensions, extensionErrorsIn, type PiReference, REFERENCE_DOCS } from "./extcheck.ts";
import { buildRolloutDigest, formatRolloutForEditor, leakHits } from "./events.ts";
import { Library, parseReflectEdits, provenance, type ReflectEditRow, retiredReason } from "./library.ts";
import { hasStopSentinel } from "./lock.ts";
import { piCommand, type PiResult, runPi } from "./pi.ts";
import type { Limiter } from "./proxy.ts";
import { renderDeliverable } from "./render.ts";
import {
	discoverAgentsAndRules,
	discoverMcpServers,
	discoverOmpToolCatalog,
	discoverPiMcpTools,
	discoverSkillCatalog,
	editorFlagsFor,
	isOmpCommand,
	PI_EDITOR_FLAGS,
	PI_SELECTOR_FLAGS,
	type SkillSummary,
	type ToolSummary,
} from "./runtime.ts";
import { sandboxName, sandboxProblem, sandboxSupportsBindMounts } from "./sandbox.ts";
import { autotriggerSkills, checkScripts, extensionNames, extensionOf, findGraderVerdictMarkers, promptNames, scanGraderGaming, skillNames, validate } from "./surface.ts";
import type { Score, Task } from "./tasks.ts";
import { readTree, type Tree, treeDiff, treeDiversity, treeHash, treesEqual, writeTree } from "./tree.ts";
import { mkdirp, readJson, rmrf, Semaphore, sha256, writeJson, writeText } from "./util.ts";

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts");
const prompt = (name: string) => readFileSync(join(PROMPTS, `${name}.md`), "utf8");

const EDITOR_FLAGS = PI_EDITOR_FLAGS;
/** Harness-blind deliverable selectors are strictly read-only: no bash, write, or edit tools. */
export const SELECTOR_FLAGS = PI_SELECTOR_FLAGS;

export interface RunMeta {
	label: string;
	task: string;
	model: string;
	rc: PiResult["rc"];
	secs: number;
	queueSecs: number;
	requests: number;
	cost: number;
	toolCalls: number;
	toolErrors: number;
	tools: Record<string, number>;
	firstInputTokens: number | null;
	inputTokens?: number;
	cacheReadTokens?: number;
	outputTokens: number;
	totalTokens?: number;
	turns?: number;
	budgetExceeded?: string;
	userPromptsSent?: number;
	userPromptsTotal?: number;
	modelErrors: string[];
	system: PiResult["system"];
	skillReads: number;
	skillScriptRuns: number;
	touched: string[];
	leaks: string[];
	/** Hooks that threw, or extensions that did not load, during the run. */
	extensionErrors?: string[];
	/** Whether writes outside the run folder were discarded. */
	sandboxed?: boolean;
	/**
	 * The run settled with zero tool calls (provider-glitch shape: thought, then stopped without
	 * acting). Not a real 0% score; bench means exclude it and count it as a settle glitch.
	 */
	zeroSettle?: boolean;
	final: string;
}

export interface AdoptionRecord {
	chosenId: string;
	chosenLabel: string;
	idMap: Record<string, string>;
}

export interface EditResult {
	tree: Tree;
	notes: string;
	cost: number;
	validator: string[][];
	fellBack: boolean;
}

export interface UsedEntry {
	entry: string;
	cited: boolean;
	containment: number;
	kept: boolean;
}

export interface TaskSummary {
	task: string;
	title: string;
	adoptedChanged: boolean;
	adopted: Tree;
	notes: Record<string, string>;
	/** A new library entry was written. */
	library: boolean;
	/** Share of the adopted harness's new lines found in each library entry. */
	provenance: Record<string, number>;
	used: UsedEntry[];
	revised: string[];
	retired: string[];
	skipped?: string;
	/** Adaptive recursion budget decision when `config.adaptiveBudget` is enabled (Paper App. F/G). */
	adaptive?: AdaptiveDecision;
}

export interface TrainOpts {
	/** The library editors read; null = the paper's w/o-library ablation. */
	library: Library | null;
	/** Reflect and update the library afterwards. False freezes it (held-out measurement). */
	write: boolean;
	/** Label prefix that keeps an ablation arm's runs and edits apart. */
	arm?: string;
	/**
	 * True Harness² per-task mode (arXiv:2610.14224v1 §2.2 / App. H): uses `editor_task.md`,
	 * allows verified workspace facts in the task-local harness (grader leak guard stays active),
	 * and retains finished workspaces so `solveTask()` can return the winning deliverable.
	 */
	taskScoped?: boolean;
	/** Retain each executed run's final workspace at `runs/<label>/workspace_out`. */
	keepWorkspace?: boolean;
}

export interface SolveResult {
	summary: TaskSummary;
	finalLabel: string;
	finalWorkspaceDir: string;
	refLabel: string;
	refMeta: RunMeta;
	finalMeta: RunMeta;
	adopted: Tree;
	keepBase: boolean;
	totalTokens: number;
}

export interface AdaptResult {
	adapted: Tree;
	notes: string;
	finalLabel: string;
	finalWorkspaceDir: string;
	finalMeta: RunMeta;
	keepBase: boolean;
	totalTokens: number;
}

export function isUsableRun(r: RunMeta): boolean {
	return r.rc !== "timeout" && r.rc !== null && !r.modelErrors.length && !r.leaks.length && r.toolCalls > 0 && !r.zeroSettle;
}

/** True when a run timed out AFTER doing real tool work (e.g. hung test/deadlock) with no provider errors or leaks. */
export function isBehavioralTimeout(r: RunMeta): boolean {
	return r.rc === "timeout" && r.toolCalls > 0 && !r.modelErrors.length && !r.leaks.length && !r.zeroSettle;
}

/** Retry transient glitches (provider errors, zero-settle, startup hangs), never a behavioral timeout after real work. */
export function shouldRetryRun(r: RunMeta): boolean {
	return !isUsableRun(r) && !isBehavioralTimeout(r);
}

export interface RunSummaryEntry {
	label: string;
	meta: RunMeta;
	diffLines: number;
}

export function formatPoolSummary(
	refs: RunSummaryEntry[],
	candidates: Array<{ id: string; runs: RunSummaryEntry[]; addedSkills?: string[] }>,
): string {
	const fmtRow = (name: string, e: RunSummaryEntry) => {
		const m = e.meta;
		const bashCalls = (m.tools?.bash ?? 0) + (m.tools?.powershell ?? 0);
		return `| ${name} | ${m.rc} | ${m.turns ?? "-"} | ${m.toolCalls} | ${m.toolErrors} | ${m.outputTokens} | ${m.totalTokens ?? "-"} | ${m.budgetExceeded ?? "no"} | ${m.skillReads} | ${e.diffLines} | ${bashCalls} |`;
	};
	const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
	const fmtDelta = (base: number, cur: number) => {
		const d = cur - base;
		return `${Math.round(base)} -> ${Math.round(cur)} (${d >= 0 ? "+" : ""}${Math.round(d)})`;
	};
	const lines = [
		"# Mechanical comparison (reference vs candidate probes)",
		"",
		"| run | rc | turns | toolCalls | toolErrors | outputTokens | totalTokens | budgetExceeded | skillReads | diffLines | bashCalls |",
		"|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|",
	];
	for (const r of refs) lines.push(fmtRow(r.label, r));
	for (const c of candidates) {
		for (const [idx, r] of c.runs.entries()) {
			const name = c.runs.length === 1 ? `${c.id} (probe)` : `${c.id} (probe ${idx + 1})`;
			lines.push(fmtRow(name, r));
		}
	}
	if (refs.length && candidates.length) {
		const refTurns = avg(refs.map((r) => r.meta.turns ?? 0));
		const refCalls = avg(refs.map((r) => r.meta.toolCalls));
		const refErrs = avg(refs.map((r) => r.meta.toolErrors));
		const refOut = avg(refs.map((r) => r.meta.outputTokens));
		const refBudget = refs.filter((r) => !!r.meta.budgetExceeded).length;
		lines.push("", "## Delta vs reference mean");
		for (const c of candidates) {
			if (!c.runs.length) continue;
			const cTurns = avg(c.runs.map((r) => r.meta.turns ?? 0));
			const cCalls = avg(c.runs.map((r) => r.meta.toolCalls));
			const cErrs = avg(c.runs.map((r) => r.meta.toolErrors));
			const cOut = avg(c.runs.map((r) => r.meta.outputTokens));
			const cBudget = c.runs.filter((r) => !!r.meta.budgetExceeded).length;
			const unreadNote =
				c.addedSkills?.length && c.runs.every((r) => r.meta.skillReads === 0)
					? `; WARNING: added skill(s) [${c.addedSkills.join(", ")}] had skillReads=0 in all probes (never opened — do not carry forward unchanged)`
					: "";
			const undelivered = c.runs.filter(
				(r) =>
					r.meta.userPromptsTotal &&
					r.meta.userPromptsTotal > 1 &&
					(r.meta.userPromptsSent ?? r.meta.userPromptsTotal) < r.meta.userPromptsTotal,
			);
			const promptNote = undelivered.length
				? `; WARNING: multi-turn session delivered only ${undelivered.map((r) => `${r.meta.userPromptsSent}/${r.meta.userPromptsTotal}`).join(",")} user prompts before stopping (do not blame worker for ignoring undelivered later turns)`
				: "";
			lines.push(
				`- ${c.id}: turns ${fmtDelta(refTurns, cTurns)}, toolCalls ${fmtDelta(refCalls, cCalls)}, toolErrors ${fmtDelta(refErrs, cErrs)}, outputTokens ${fmtDelta(refOut, cOut)}, budgetExceeded ${refBudget}/${refs.length} -> ${cBudget}/${c.runs.length}${unreadNote}${promptNote}`,
			);
		}
	}
	return `${lines.join("\n")}\n`;
}

/** A library entry counts as reused when at least this share of a candidate came from it. */
export const REUSE_MIN = 0.2;

/** The editors that propose changes, each with its own scope and prompt (prompts/propose_*.md). */
export const SCOPES = ["inv", "dom"] as const;
/** Per-editor turn and token bounds so a single editor session cannot exhaust the whole replicate budget. */
export const EDITOR_MAX_TURNS = 18;
/** Mechanism editors also inspect Pi extension docs/examples and write both .ts and .check.json. */
export const MECH_EDITOR_MAX_TURNS = 24;
export const REFLECT_MAX_TURNS = 30;
export const EDITOR_MAX_TOKENS = 1_000_000;
export const REFLECT_MAX_TOKENS = 2_000_000;
/** Tries an editor gets to satisfy the validator (initial try + up to 2 surgical fix passes; extensions get 4). */
const TRIES = 3;
const TRIES_WITH_EXTENSIONS = 4;
/** Raw tool-call markup leaked into text/thinking (Harmony, XML, or Gemma 4 `<tool_call|>` / `<|"|>` parser glitches). */
export const RAW_TOOL_LEAK = /<tool_call>|<tool_call\|>|<function=|<\|channel\|>|<\|call\||<\|call:|<\|"\|>|<\/assistant\s+to=/i;

/** The steps of one /learn, in order, for progress display. */
export const STAGES = ["reference", "propose", "probe", "compose", "check", "reflect", "merge", "verify"] as const;
export type Stage = (typeof STAGES)[number];

export interface JobDeps {
	paths: Paths;
	config: Config;
	worker: string;
	improver: string;
	limiter: Limiter;
	routes: Route[];
	/** What was applied before: the part of the harness this job may replace. */
	owned: Tree;
	/** Docs and examples of the running pi, shown to the editors. */
	piReference?: PiReference;
	/** Extra paths to mask from reading inside worker and editor sandboxes (repo, evaluator, ledger). */
	hiddenPaths?: string[];
	/** Explicit read-only binds re-exposed after masking `hiddenPaths` (e.g. node_modules). */
	roBindPaths?: string[];
	log: (line: string) => void;
	/** Progress: which step is running, with a short human detail. */
	stage?: (stage: Stage, detail: string) => void;
	signal: AbortSignal;
}

export class BudgetExhaustedError extends Error {
	readonly kind: "tokens" | "usd" | "time";
	constructor(used: number, limit: number, kind: "tokens" | "usd" | "time" = "tokens") {
		const msg =
			kind === "usd"
				? `learn USD budget exhausted ($${used.toFixed(4)}/$${limit.toFixed(2)})`
				: kind === "time"
					? `learn wall-clock budget exhausted (${used.toFixed(1)}m/${limit}m)`
					: `learn token budget exhausted (${used}/${limit})`;
		super(msg);
		this.name = "BudgetExhaustedError";
		this.kind = kind;
	}
}

export class SandboxRequiredError extends Error {
	readonly reason: string;
	constructor(reason: string) {
		super(
			`Refusing to run unsandboxed (${reason}). Replayed prompts can write to real files outside the scratch copy. Install bubblewrap (Linux) or run on macOS (sandbox-exec), or opt in explicitly with --allow-unsandboxed or "allowUnsandboxed": true in config.json.`,
		);
		this.name = "SandboxRequiredError";
		this.reason = reason;
	}
}

export interface BestOfNResult {
	finalLabel: string;
	finalWorkspaceDir: string;
	refLabel: string;
	refMeta: RunMeta;
	finalMeta: RunMeta;
	chosenId: string;
	notes: string;
	totalTokens: number;
}

export class Job {
	readonly dir: string;
	readonly snap: string;
	private runSlots = new Map<string, Semaphore>();
	private forbidden = new Set<string>();
	editorCost = 0;
	workerCost = 0;
	editorTokens = 0;
	workerTokens = 0;
	/** Resolved sandbox state after init(). */
	sandboxed = false;
	/** Human-readable description of sandbox mode (e.g. "bubblewrap" or why unsandboxed). */
	sandboxStatus = "pending";
	private sandboxResolved = false;
	private readonly startedAt = Date.now();
	private readonly deadlineAbort = new AbortController();
	private deadlineTimer?: ReturnType<typeof setTimeout>;
	private timeExpired = false;
	private readonly onParentAbort: () => void;

	get totalTokens(): number {
		return this.workerTokens + this.editorTokens;
	}

	get totalCost(): number {
		return this.workerCost + this.editorCost;
	}

	get jobSignal(): AbortSignal {
		return this.deadlineAbort.signal;
	}

	readonly id: string;
	readonly d: JobDeps;
	constructor(id: string, d: JobDeps) {
		this.id = id;
		this.d = d;
		this.dir = join(d.paths.work, id);
		this.snap = join(this.dir, "_snapshot");
		this.lib = new Library(join(d.paths.state, "library"));
		this.onParentAbort = () => this.deadlineAbort.abort();
		if (d.signal.aborted) this.deadlineAbort.abort();
		else d.signal.addEventListener("abort", this.onParentAbort, { once: true });
		const maxMin = d.config.learnMaxMinutes;
		if (maxMin && maxMin > 0) {
			this.deadlineTimer = setTimeout(() => {
				this.timeExpired = true;
				this.d.log(`wall-clock cap reached (${maxMin}m); aborting in-flight runs`);
				this.deadlineAbort.abort();
			}, maxMin * 60_000);
			this.deadlineTimer.unref?.();
		}
	}

	/** Release timers and parent abort listeners when the job finishes. */
	dispose(): void {
		if (this.deadlineTimer) {
			clearTimeout(this.deadlineTimer);
			this.deadlineTimer = undefined;
		}
		this.d.signal.removeEventListener("abort", this.onParentAbort);
	}

	/**
	 * Skill names that must never collide: what this job's overlay already has, what the user's
	 * pi has now, and what earlier jobs saw. Re-read at init and after each reference run, so a
	 * skill created while a job runs is still caught.
	 */
	private existingSkills = new Set<string>();
	private existingExtensions = new Set<string>();
	private existingPrompts = new Set<string>();
	private installedTools: ToolSummary[] = [];
	private installedSkills: SkillSummary[] = [];
	private installedMcpServers: string[] = [];
	private installedAgentsAndRules: { agents: string[]; rules: string[] } = { agents: [], rules: [] };

	private async refreshSkills(): Promise<void> {
		for (const name of skillNames(this.d.owned)) this.existingSkills.add(name);
		// The live config, not just the job's snapshot: the user can add a skill while a job runs.
		for (const d of [join(this.d.paths.agentDir, "skills"), join(this.snap, "skills"), join(homedir(), ".agents", "skills")])
			if (existsSync(d)) for (const n of readdirSync(d)) this.existingSkills.add(n);
		const mine = new Set(Object.keys(this.d.owned).map(extensionOf));
		for (const d of [join(this.d.paths.agentDir, "extensions"), join(this.snap, "extensions")])
			if (existsSync(d))
				for (const f of readdirSync(d)) {
					const n = f.replace(/\.(ts|js)$/, "");
					if (!mine.has(n) && !f.endsWith(".check.json")) this.existingExtensions.add(n);
				}
		const myPrompts = new Set(promptNames(this.d.owned));
		for (const d of [join(this.d.paths.agentDir, "prompts"), join(this.snap, "prompts")])
			if (existsSync(d))
				for (const f of readdirSync(d)) {
					if (!f.endsWith(".md")) continue;
					const n = f.slice(0, -3);
					if (!myPrompts.has(n)) this.existingPrompts.add(n);
				}
	}

	/** The persistent experience library R (shared by every /learn). */
	readonly lib: Library;

	async init(): Promise<void> {
		await this.resolveSandbox();
		mkdirp(this.dir);
		await snapshot(this.d.paths.agentDir, this.snap, this.d.owned);
		await this.refreshSkills();
		const ownedSkills = new Set(skillNames(this.d.owned));
		this.installedSkills = discoverSkillCatalog(
			[join(this.d.paths.agentDir, "skills"), join(this.snap, "skills"), join(homedir(), ".agents", "skills")],
			ownedSkills,
		);
		this.installedMcpServers = discoverMcpServers(this.snap);
		this.installedAgentsAndRules = discoverAgentsAndRules(this.snap);
		const cmd = piCommand(this.d.config.piCommand);
		if (isOmpCommand(cmd)) {
			this.installedTools = await discoverOmpToolCatalog(cmd, this.snap, this.dir, this.d.worker);
		} else if (this.installedMcpServers.length > 0) {
			this.installedTools = await discoverPiMcpTools(cmd, this.snap, this.dir);
		}
		// Names from earlier jobs' training tasks stay forbidden in anything installed.
		for (const e of this.lib.entries()) for (const n of this.lib.names(e)) this.forbidden.add(n);
	}

	/**
	 * Determine whether this job runs inside bubblewrap. Refuses to silently fall back to
	 * unsandboxed execution unless explicitly opted in via `sandbox: false`,
	 * `allowUnsandboxed: true`, or `AUTOHARNESS_ALLOW_UNSANDBOXED=1` (legacy: `AUTOTUNE_ALLOW_UNSANDBOXED=1`).
	 */
	private async resolveSandbox(): Promise<boolean> {
		if (this.sandboxResolved) return this.sandboxed;
		if (this.d.config.sandbox === false) {
			this.sandboxed = false;
			this.sandboxStatus = "unsandboxed (disabled in config)";
			this.sandboxResolved = true;
			return false;
		}
		const prob = await sandboxProblem();
		if (!prob) {
			this.sandboxed = true;
			this.sandboxStatus = sandboxName();
			this.sandboxResolved = true;
			return true;
		}
		const optIn =
			this.d.config.allowUnsandboxed === true ||
			process.env.AUTOHARNESS_ALLOW_UNSANDBOXED === "1" ||
			process.env.AUTOTUNE_ALLOW_UNSANDBOXED === "1";
		if (!optIn) throw new SandboxRequiredError(prob);
		this.sandboxed = false;
		this.sandboxStatus = `unsandboxed (opted in; ${prob})`;
		this.sandboxResolved = true;
		return false;
	}

	ledger(row: Record<string, unknown>): void {
		mkdirp(this.d.paths.state);
		appendFileSync(join(this.d.paths.state, "ledger.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), job: this.id, ...row })}\n`);
	}

	private slot(model: string): Semaphore {
		// Run-level gating is intentional and separate from the proxy's per-request cap: a run
		// makes many requests, and one shared request queue (the proxy) would let one long run
		// starve the others. Both limits come from config.concurrency; see the concurrency docs.
		const prov = model.split("/")[0];
		let s = this.runSlots.get(prov);
		if (!s) {
			s = new Semaphore(Math.max(1, this.d.config.concurrency[prov] ?? 1));
			this.runSlots.set(prov, s);
		}
		return s;
	}

	private route(runId: string) {
		return (dir: string) => routeModels(dir, runId, this.d.limiter, this.d.routes);
	}

	private checkAbort(): void {
		if (this.timeExpired) {
			const maxMin = this.d.config.learnMaxMinutes ?? 0;
			throw new BudgetExhaustedError((Date.now() - this.startedAt) / 60_000, maxMin, "time");
		}
		if (this.d.signal.aborted || hasStopSentinel(this.d.paths.state)) throw new Error("stopped");
	}

	private checkBudget(): void {
		const maxMin = this.d.config.learnMaxMinutes;
		if (maxMin && maxMin > 0) {
			const elapsedMin = (Date.now() - this.startedAt) / 60_000;
			if (this.timeExpired || elapsedMin >= maxMin) throw new BudgetExhaustedError(elapsedMin, maxMin, "time");
		}
		const maxUsd = this.d.config.learnMaxUsd;
		if (maxUsd && maxUsd > 0 && this.totalCost >= maxUsd) throw new BudgetExhaustedError(this.totalCost, maxUsd, "usd");
		const limit = this.d.config.learnMaxTokens;
		if (limit && this.totalTokens >= limit) throw new BudgetExhaustedError(this.totalTokens, limit, "tokens");
	}

	private remainingTokens(): number | undefined {
		const limit = this.d.config.learnMaxTokens;
		if (!limit) return undefined;
		return Math.max(1, limit - this.totalTokens);
	}

	private editorTurnCap(): number {
		const k = Math.max(1, this.d.config.recursionK ?? 1);
		return this.d.config.editorMaxTurns ?? Math.min(30, EDITOR_MAX_TURNS + 4 * (k - 1));
	}

	private reflectTurnCap(reusedCount = 0): number {
		if (this.d.config.reflectMaxTurns !== undefined) return this.d.config.reflectMaxTurns;
		const planned = Math.min(45, REFLECT_MAX_TURNS + 2 * Math.max(0, reusedCount - 2));
		return Math.max(planned, this.editorTurnCap());
	}

	private reflectTokenCap(reusedCount = 0): number {
		const planned = this.d.config.reflectMaxTokens ?? Math.min(4_000_000, REFLECT_MAX_TOKENS + 300_000 * Math.max(0, reusedCount - 2));
		const rem = this.remainingTokens();
		return rem !== undefined ? Math.min(rem, planned) : planned;
	}

	private editorTokenCap(): number {
		const cap = this.d.config.editorMaxTokens ?? EDITOR_MAX_TOKENS;
		const rem = this.remainingTokens();
		return rem !== undefined ? Math.min(rem, cap) : cap;
	}

	/** Paths masked inside bwrap so workers/editors cannot read graders, sibling jobs, ledger, or past sessions. */
	private sandboxHidden(extra?: string[]): string[] {
		const home = homedir();
		const base = [
			this.d.paths.work,
			this.d.paths.state,
			join(this.d.paths.agentDir, "sessions"),
			join(home, ".pi", "agent", "sessions"),
			join(home, ".pi", "agent", "pi-autoharness"),
			join(home, ".pi", "agent", "pi-autotune"),
			join(home, ".cache", "pi-autoharness"),
			join(home, ".cache", "pi-autotune"),
			...(this.d.hiddenPaths ?? []),
		];
		const safeReal = (p: string): string | null => {
			try {
				return existsSync(p) ? realpathSync(p) : null;
			} catch {
				return null;
			}
		};
		// Never let a task's extra hidden path (e.g. a session's snap.root) mask $HOME, work,
		// agentDir, or the running pi/node binaries.
		const protectedPaths = [
			home,
			this.d.paths.work,
			this.d.paths.agentDir,
			process.execPath,
			...piCommand(this.d.config.piCommand).filter((tok) => isAbsolute(tok)),
		]
			.map(safeReal)
			.filter((p): p is string => p !== null);
		const safeExtra = (extra ?? []).filter((h) => {
			const rh = safeReal(h);
			if (!rh) return true;
			return !protectedPaths.some((p) => p === rh || p.startsWith(`${rh}/`));
		});
		return [...base, ...safeExtra];
	}

	// ------------------------------------------------------------ worker runs

	/** Run a task with the user's real pi + overlay. Idempotent by label within a job. */
	async execute(task: Task, overlay: Tree, label: string, opts?: { keepWorkspace?: boolean }): Promise<RunMeta> {
		const rd = join(this.dir, "tasks", task.id, "runs", label);
		const metaPath = join(rd, "meta.json");
		if (existsSync(metaPath) && (!opts?.keepWorkspace || existsSync(join(rd, "workspace_out")))) {
			return readJson<RunMeta>(metaPath, null as unknown as RunMeta);
		}
		this.checkAbort();
		this.checkBudget();
		return this.slot(this.d.worker).with(async () => {
			this.checkAbort();
			this.checkBudget();
			const wd = join(this.dir, "scratch", task.id, label);
			rmrf(wd);
			const wsRoot = join(wd, "workspace");
			const cwd = await task.prepareWorkspace(wsRoot);
			const runId = `${task.id}.${label}`;
			const ompMode = isOmpCommand(piCommand(this.d.config.piCommand));
			await makeProbeAgent(this.snap, join(wd, "agent"), this.d.paths.agentDir, overlay, this.route(runId), { ompMode });
			this.d.log(`[${task.id}] ${label}: running`);
			mkdirp(rd);
			// Every arm runs the same way, so a contrast never comes from the sandbox.
			const sandboxed = await this.resolveSandbox();
			const auth = join(this.d.paths.agentDir, "auth.json");
			const sub = relative(wsRoot, cwd);
			let mountRoot: string | undefined;
			let mountCwd: string | undefined;
			if (sandboxed && sandboxSupportsBindMounts() && task.workspaceMount && existsSync(task.workspaceMount)) {
				const cand = realpathSync(task.workspaceMount);
				const safeToMask = this.sandboxHidden([cand]).some((h) => existsSync(h) && realpathSync(h) === cand);
				const wdReal = realpathSync(wd);
				const agentReal = realpathSync(this.d.paths.agentDir);
				const overlapsRuntime =
					wdReal === cand || wdReal.startsWith(`${cand}/`) || agentReal === cand || agentReal.startsWith(`${cand}/`);
				if (safeToMask && !overlapsRuntime) {
					mountRoot = cand;
					mountCwd = sub ? join(cand, sub) : cand;
				}
			}
			const r = await runPi({
				agentDir: join(wd, "agent"),
				// auth.json stays writable: a refreshed login token that was discarded would log the user out.
				...(sandboxed
					? {
							sandbox: {
								writable: [wd, auth],
								hidden: this.sandboxHidden(task.hiddenPaths),
								roBind: this.d.roBindPaths,
								...(mountRoot ? { bindMounts: [[wsRoot, mountRoot]], chdir: mountCwd } : {}),
								network: true,
							},
						}
					: {}),
				cwd,
				prompt: task.prompt,
				turns: task.turns,
				forkSession: task.forkSession,
				model: this.d.worker,
				eventsPath: join(rd, "events.jsonl"),
				timeoutSec: this.d.config.workerTimeoutSec,
				maxTurns: this.d.config.workerMaxTurns,
				maxOutputTokens: this.d.config.workerMaxOutputTokens,
				maxTotalTokens: this.remainingTokens(),
				signal: this.jobSignal,
				command: this.d.config.piCommand,
			});
			const q = this.d.limiter.stats(runId);
			const extensionErrors = extensionErrorsIn(r.stderrTail, overlay);
			writeText(join(rd, "trajectory.md"), [r.trajectory, ...extensionErrors.map((e) => `[HARNESS ERROR] ${e}`)].join("\n\n"));
			writeText(join(rd, "deliverable.diff"), await task.deliverable(wsRoot));
			writeJson(join(rd, "harness.json"), overlay);
			const touched = r.touchedPaths
				.map((p) => {
					if (!isAbsolute(p)) return normalize(join(sub, p));
					if (p.startsWith(`${wsRoot}/`) || p === wsRoot) return relative(wsRoot, p);
					if (mountRoot && (p.startsWith(`${mountRoot}/`) || p === mountRoot)) return relative(mountRoot, p);
					return null;
				})
				.filter((p): p is string => !!p && !p.startsWith(".."));
			const meta: RunMeta = {
				label,
				task: task.id,
				model: this.d.worker,
				rc: r.rc,
				secs: r.secs,
				queueSecs: Math.round(q.queueMs / 100) / 10,
				requests: q.requests,
				cost: r.cost,
				toolCalls: r.toolCalls,
				toolErrors: r.toolErrors,
				tools: r.tools,
				firstInputTokens: r.firstInputTokens,
				inputTokens: r.inputTokens,
				cacheReadTokens: r.cacheReadTokens,
				outputTokens: r.outputTokens,
				totalTokens: r.totalTokens,
				turns: r.turns,
				...(r.budgetExceeded ? { budgetExceeded: r.budgetExceeded } : {}),
				...(r.userPromptsTotal !== undefined
					? { userPromptsSent: r.userPromptsSent, userPromptsTotal: r.userPromptsTotal }
					: {}),
				modelErrors: r.modelErrors,
				system: r.system,
				skillReads: r.skillReads,
				skillScriptRuns: r.skillScriptRuns,
				touched,
				leaks: leakHits(`${r.trajectory}\n${r.final}`, task.hiddenMarkers),
				extensionErrors,
				sandboxed,
				zeroSettle: r.zeroSettle,
				final: r.final,
			};
			// Retrospective grade (only for task folders with a check). Stored apart from
			// everything that is ever copied into a model's context.
			if (task.check) {
				const g: Score | null = await task.check(wsRoot).catch(() => null);
				writeJson(join(this.dir, "grades", task.id, `${label}.json`), g);
			}
			if (opts?.keepWorkspace) {
				const outWs = join(rd, "workspace_out");
				rmrf(outWs);
				cpSync(wsRoot, outWs, { recursive: true });
			}
			writeJson(metaPath, meta);
			this.workerCost += r.cost;
			this.workerTokens += r.totalTokens;
			rmrf(wd);
			this.ledger({ stage: "run", task: task.id, label, rc: r.rc, secs: r.secs, queueSecs: meta.queueSecs, cost: r.cost, totalTokens: r.totalTokens, turns: r.turns, ...(r.budgetExceeded ? { budgetExceeded: r.budgetExceeded } : {}) });
			this.d.log(`[${task.id}] ${label}: rc=${r.rc} ${r.secs}s, ${r.toolCalls} tool calls${meta.queueSecs > 1 ? `, ${meta.queueSecs}s queued` : ""}${r.zeroSettle ? " [ZERO-SETTLE GLITCH]" : ""}`);
			return meta;
		});
	}

	grade(task: Task, label: string): Score | null {
		return readJson<Score | null>(join(this.dir, "grades", task.id, `${label}.json`), null);
	}

	private view(task: Task, label: string) {
		const rd = join(this.dir, "tasks", task.id, "runs", label);
		return {
			trajectory: readFileSync(join(rd, "trajectory.md"), "utf8"),
			deliverable: readFileSync(join(rd, "deliverable.diff"), "utf8"),
		};
	}

	runWorkspaceDir(task: Task, label: string): string {
		return join(this.dir, "tasks", task.id, "runs", label, "workspace_out");
	}

	readRunMeta(task: Task, label: string): RunMeta {
		const rd = join(this.dir, "tasks", task.id, "runs", label);
		return readJson<RunMeta>(join(rd, "meta.json"), {
			label,
			task: task.id,
			model: this.d.worker,
			rc: null,
			secs: 0,
			queueSecs: 0,
			requests: 0,
			cost: 0,
			toolCalls: 0,
			toolErrors: 0,
			tools: {},
			firstInputTokens: null,
			outputTokens: 0,
			modelErrors: [],
			system: { sections: [], addendum: "", skills: [], chars: 0 },
			skillReads: 0,
			skillScriptRuns: 0,
			touched: [],
			leaks: [],
			final: "",
		});
	}

	private summaryEntry(task: Task, label: string): RunSummaryEntry {
		const rd = join(this.dir, "tasks", task.id, "runs", label);
		const meta = this.readRunMeta(task, label);
		const diff = existsSync(join(rd, "deliverable.diff")) ? readFileSync(join(rd, "deliverable.diff"), "utf8") : "";
		const diffLines = diff.trim() ? diff.trimEnd().split("\n").length : 0;
		return { label, meta, diffLines };
	}

	private writeRolloutDigest(task: Task, dstFile: string, label: string, rolloutRelPath: string): void {
		const v = this.view(task, label);
		const entry = this.summaryEntry(task, label);
		const digest = buildRolloutDigest({
			label,
			trajectory: v.trajectory,
			meta: entry.meta,
			diffLines: entry.diffLines,
			rolloutPath: rolloutRelPath,
			maxChars: this.d.config.digestMaxChars,
		});
		writeText(dstFile, digest.text);
	}

	private writePoolSummary(
		task: Task,
		ctx: string,
		refLabels: string[],
		candidates: Array<{ id: string; labels: string[]; addedSkills?: string[] }>,
	): void {
		const refs = refLabels.map((l) => this.summaryEntry(task, l));
		const cands = candidates.map((c) => ({
			id: c.id,
			runs: c.labels.map((l) => this.summaryEntry(task, l)),
			addedSkills: c.addedSkills,
		}));
		writeText(join(ctx, "SUMMARY.md"), formatPoolSummary(refs, cands));
	}

	// ------------------------------------------------------------ editors

	private installedContext(ctx: string): void {
		const settings = readJson<Record<string, unknown>>(join(this.snap, "settings.json"), {});
		const pk = (settings.packages as unknown[] | undefined) ?? [];
		const pkNames = pk.map((p) => (typeof p === "string" ? p : ((p as { source?: string }).source ?? JSON.stringify(p))));
		const localExts = [...this.existingExtensions].sort();
		const localPrompts = [...this.existingPrompts].sort();
		const cmd = piCommand(this.d.config.piCommand);
		const runtimeLabel = isOmpCommand(cmd) ? "Oh My Pi (`omp`)" : "Pi (`pi`)";
		const lines = [
			`# The rest of the user's ${runtimeLabel} configuration (read-only; your overlay is added on top)`,
			"",
			"Prefer leveraging these existing tools, MCP servers, skills, and extensions via `TOOL_GUIDANCE.md` or skill triggers before inventing duplicate scripts or extensions.",
			"",
			`- packages loaded: ${pkNames.join(", ") || "none"}`,
			`- local extensions already installed: ${localExts.join(", ") || "none"}`,
			`- configured MCP servers: ${this.installedMcpServers.join(", ") || "none"}`,
			`- existing prompt templates (slash commands): ${localPrompts.map((p) => `/${p}`).join(", ") || "none"}`,
			...(this.installedAgentsAndRules.agents.length ? [`- existing user subagents (\`agents/\`): ${this.installedAgentsAndRules.agents.join(", ")}`] : []),
			...(this.installedAgentsAndRules.rules.length ? [`- existing user rules (\`rules/\`): ${this.installedAgentsAndRules.rules.join(", ")}`] : []),
			`- defaultThinkingLevel: ${settings.defaultThinkingLevel ?? "default"}`,
			`- the user's own APPEND_SYSTEM.md: ${existsSync(join(this.snap, "APPEND_SYSTEM.md")) ? "yes, copied here as APPEND_SYSTEM.md" : "none"}`,
		];
		if (this.installedSkills.length) {
			lines.push("", "## Existing skills already available (do not collide with these names)");
			for (const s of this.installedSkills) {
				lines.push(s.description ? `- \`${s.name}\`: ${s.description}` : `- \`${s.name}\``);
			}
		} else {
			const otherSkills = [...this.existingSkills].filter((s) => !skillNames(this.d.owned).includes(s)).sort();
			lines.push(`- other skills already available: ${otherSkills.join(", ") || "none"}`);
		}
		if (this.installedTools.length) {
			lines.push("", "## Active built-in, extension, and MCP tools available to the worker");
			for (const t of this.installedTools) {
				lines.push(t.summary ? `- \`${t.name}\`: ${t.summary}` : `- \`${t.name}\``);
			}
			if (isOmpCommand(cmd)) {
				lines.push(
					"",
					"Note for Oh My Pi (`omp`) extensions: `omp` supports `tool_call`, `tool_result`, `before_agent_start`, `context`, `turn_end`, `agent_end`, and `pi.registerTool`, but does NOT emit upstream Pi's `agent_before_settle` event.",
				);
			}
		} else {
			lines.push("", "The tools the agent actually called are visible in the rollouts' `[WORKER_ACTION]` lines.");
		}
		writeText(join(ctx, "installed", "README.md"), `${lines.join("\n")}\n`);
		if (existsSync(join(this.snap, "APPEND_SYSTEM.md"))) cpSync(join(this.snap, "APPEND_SYSTEM.md"), join(ctx, "installed", "APPEND_SYSTEM.md"));
	}

	private assertNoLeak(root: string, markers: string[]): void {
		const walk = (d: string) => {
			for (const n of readdirSync(d)) {
				const p = join(d, n);
				if (statSync(p).isDirectory()) walk(p);
				else if (statSync(p).size < 5_000_000) {
					const rel = relative(root, p).replace(/\\/g, "/");
					const body = readFileSync(p, "utf8");
					const hits = leakHits(body, markers);
					if (hits.length) throw new Error(`LEAK: grader material ${JSON.stringify(hits)} in model context: ${p}`);
					// Scan non-source context artifacts (rollouts, deliverables, harness, library, record) for structured grader-verdict payloads.
					if (!rel.startsWith("context/source/") && !rel.startsWith("source/")) {
						const verdictHits = findGraderVerdictMarkers(rel, body);
						if (verdictHits.length) throw new Error(`LEAK: grader verdict marker ${JSON.stringify(verdictHits)} in model context: ${p}`);
					}
				}
			}
		};
		walk(root);
	}

	private validateTree(tree: Tree, opts?: { allowWorkspaceFacts?: boolean; base?: Tree }): string[] {
		// Skills this tool installed earlier are stripped before each install, so re-proposing
		// one is legitimate; only the user's own skills collide (job16 dropped overlay skills
		// it believed the user owned, leaving APPEND rules pointing at nothing).
		const ownedSkills = new Set(skillNames(this.d.owned));
		const ownedPrompts = new Set(promptNames(this.d.owned));
		return validate(tree, {
			forbidden: opts?.allowWorkspaceFacts ? new Set() : this.forbidden,
			existingSkills: this.existingSkills,
			ownedSkills,
			existingExtensions: this.existingExtensions,
			existingPrompts: this.existingPrompts,
			ownedPrompts,
			alwaysOnMax: this.d.config.alwaysOnMax,
			allowWorkspaceFacts: opts?.allowWorkspaceFacts,
			base: opts?.base,
		});
	}

	/** pi's own docs, examples, and SDK/memory patterns, for writing against the real API. */
	private piContext(ctx: string): void {
		cpSync(join(PROMPTS, "example"), join(ctx, "pi", "worked-example"), { recursive: true });
		if (existsSync(join(PROMPTS, "patterns"))) cpSync(join(PROMPTS, "patterns"), join(ctx, "pi", "patterns"), { recursive: true });
		const ref = this.d.piReference;
		if (!ref) return;
		for (const f of REFERENCE_DOCS) if (existsSync(join(ref.docs, f))) cpSync(join(ref.docs, f), join(ctx, "pi", "docs", f));
		const ex = join(ref.examples, "extensions");
		if (existsSync(ex)) for (const f of readdirSync(ex)) if (f.endsWith(".ts")) cpSync(join(ex, f), join(ctx, "pi", "examples", f));
	}

	/** One agentic editing session on the improver model; validator messages go back to it. */
	async editor(
		scopeDir: string,
		label: string,
		instructions: string,
		buildCtx: (ctx: string) => Promise<void>,
		start: Tree,
		markers: string[],
		checkNotes?: (notes: string, tree: Tree) => string[],
		opts?: {
			rollout?: string;
			loopGuard?: boolean;
			hiddenPaths?: string[];
			allowWorkspaceFacts?: boolean;
			commonPrompt?: "editor_common" | "editor_task" | "none";
			/** Harness-blind read-only selector mode (Harness² §2.2.2): no harness/, no installedContext, no validation. */
			blindSelector?: boolean;
			/** Optional turn-cap override (e.g. scaled for selectors comparing multiple candidates). */
			maxTurns?: number;
		},
	): Promise<EditResult> {
		const od = join(this.dir, scopeDir, "edits", label);
		const resPath = join(od, "result.json");
		if (existsSync(resPath)) return readJson<EditResult>(resPath, null as unknown as EditResult);
		this.checkAbort();
		this.checkBudget();
		return this.slot(this.d.improver).with(async () => {
			this.checkAbort();
			this.checkBudget();
			const wd = join(this.dir, "scratch", scopeDir, `edit-${label}`);
			rmrf(wd);
			const ws = join(wd, "ws");
			const ctx = join(ws, "context");
			await buildCtx(ctx);
			if (!opts?.blindSelector) {
				mkdirp(join(ctx, "harness"));
				writeTree(start, join(ctx, "harness"));
				// Discovery placeholders for on-demand levers (Paper App. D.1); ignored by readTree().
				if (opts?.commonPrompt !== "none") {
					writeText(join(ctx, "harness", "skills", ".placeholder"), "Create on-demand skills here as skills/<name>/SKILL.md (plus trigger in APPEND_SYSTEM.md).\n");
					writeText(join(ctx, "harness", "scripts", ".placeholder"), "Create standalone deterministic scripts here as scripts/<name>.py (with shebang).\n");
					writeText(join(ctx, "harness", "sub_agents", ".placeholder"), "Create delegated read-only subagents here as sub_agents/<name>/AGENT.md (frontmatter: mode: subagent, description: ...).\n");
				}
				this.installedContext(ctx);
				if (extensionNames(start).length > 0 || this.d.config.enableExtensions) this.piContext(ctx); // only when extensions are in scope
			}
			this.assertNoLeak(ws, markers);
			const runId = `${scopeDir}.${label}`.replace(/\//g, ".");
			const editorThinking = this.d.config.editorThinkingLevel;
			makeEditorAgent(join(wd, "agent"), this.d.paths.agentDir, this.d.improver, this.route(runId), editorThinking);
			const sandboxed = await this.resolveSandbox();
			const auth = join(this.d.paths.agentDir, "auth.json");
			const useLoopGuard = opts?.loopGuard ?? this.d.config.editorLoopGuard !== false;
			const turnCap = opts?.maxTurns ?? this.editorTurnCap();
			const loopGuardCfg = useLoopGuard
				? opts?.blindSelector
					? {}
					: {
							allowedWritePrefix: "context/harness/",
							commitNudge: {
								afterCalls: Math.max(11, turnCap - 4),
								afterMs: Math.max(45_000, Math.round(this.d.config.editorTimeoutSec * 250)),
							},
						}
				: false;
			const rawBase =
				opts?.commonPrompt === "none"
					? ""
					: prompt(opts?.commonPrompt ?? "editor_common").replaceAll("{alwaysOnMax}", String(this.d.config.alwaysOnMax)) + "\n";
			const basePrompt = this.d.config.enableExtensions
				? rawBase.replace(
						/^[^\n]*Do not write new `extensions\/` files[^\n]*(?:\n\s+[^\n]*\.check\.json[^\n]*)?/m,
						"- `extensions/<name>.ts` + `extensions/<name>.check.json`: Pi extensions are enabled (see `context/pi/` docs, worked-example, and patterns).",
					)
				: rawBase;
			const text = basePrompt + instructions.replaceAll("{alwaysOnMax}", String(this.d.config.alwaysOnMax));
			const wrapUpSteer = opts?.blindSelector
				? "You have only 2 turns left before FINAL TURN (no tools). Stop reading more files and output your final decision now, ending with a fenced ```choice block naming the winning candidate ID."
				: "You have only 2 tool turns left before FINAL TURN (no tools). Stop reading context files immediately, write your edits to context/harness/ now, and prepare your <notes>...</notes> block.";
			const finalTurnSteer = opts?.blindSelector
				? "FINAL TURN: do NOT call any tools. Reply directly in plain text with your fenced ```choice block naming the winning candidate ID now."
				: "FINAL TURN: do NOT call any tools. Reply directly in plain text with your <notes>...</notes> block summarizing what you wrote now.";
			const go = (p: string, n: number) =>
				runPi({
					agentDir: join(wd, "agent"),
					...(sandboxed ? { sandbox: { writable: [wd, auth], hidden: this.sandboxHidden(opts?.hiddenPaths), roBind: this.d.roBindPaths, network: true } } : {}),
					cwd: ws,
					prompt: p,
					model: this.d.improver,
					thinking: editorThinking,
					eventsPath: join(od, `events${n}.jsonl`),
					timeoutSec: this.d.config.editorTimeoutSec,
					maxTurns: turnCap,
					wrapUpSteer,
					finalTurnSteer,
					maxTotalTokens: this.editorTokenCap(),
					flags: editorFlagsFor(piCommand(this.d.config.piCommand), { blindSelector: opts?.blindSelector }),
					loopGuard: loopGuardCfg,
					signal: this.jobSignal,
					command: this.d.config.piCommand,
				});
			mkdirp(od);
			this.d.log(`editor ${label}: working`);
			let r = await go(text, 1);
			let cost = r.cost;
			let tokens = r.totalTokens;
			let notes = r.final;
			let traj = r.trajectory;
			const loopInterventions = [...(r.loopInterventions ?? [])];
			const readAndRepairTree = (): Tree => {
				if (opts?.blindSelector) return start;
				const next = readTree(join(ctx, "harness"));
				const triggered = autotriggerSkills(next, { alwaysOnMax: this.d.config.alwaysOnMax });
				if (triggered.length) {
					writeText(join(ctx, "harness", "APPEND_SYSTEM.md"), next["APPEND_SYSTEM.md"]);
					this.d.log(`editor ${label}: auto-triggered skill(s): ${triggered.join(", ")}`);
				}
				return next;
			};
			let tree = readAndRepairTree();
			const notesOf = (t: string) => (/<notes>([\s\S]*?)<\/notes>/.exec(t)?.[1] ?? t).trim();
			const check = async () => {
				const loopAbortedNow = loopInterventions.some((x) => x.startsWith("abort:"));
				if (
					r.toolCalls === 0 &&
					(opts?.blindSelector || treesEqual(tree, start)) &&
					!r.budgetExceeded &&
					r.rc !== "timeout" &&
					!loopAbortedNow
				) {
					return [
						opts?.blindSelector
							? "you made zero tool calls — read context/task.md and context/candidates/*.md before choosing a candidate"
							: "you made zero tool calls — inspect context/task.md, context/rollouts/, and context/deliverables/ before deciding whether to edit context/harness/ or reply KEEP_BASE",
					];
				}
				if (opts?.blindSelector) return checkNotes?.(notesOf(notes), tree) ?? [];
				if (
					treesEqual(tree, start) &&
					!r.budgetExceeded &&
					r.rc !== "timeout" &&
					!loopAbortedNow &&
					(!notes.trim() || RAW_TOOL_LEAK.test(r.trajectory.slice(-800)))
				) {
					return [
						"empty reply or malformed tool-call output — continue inspecting context/ and either edit context/harness/ or reply with a <notes>...</notes> block",
					];
				}
				const e = [
					...this.validateTree(tree, { allowWorkspaceFacts: opts?.allowWorkspaceFacts, base: start }),
					...(await checkScripts(tree)),
					...(checkNotes?.(notesOf(notes), tree) ?? []),
				];
				// Only a well-formed overlay is worth executing.
				return e.length ? e : checkExtensions(tree, { base: this.snap, command: this.d.config.piCommand, rollout: opts?.rollout });
			};
			let errs = await check();
			const attempts = [errs];
			while (errs.length && attempts.length < (extensionNames(tree).length ? TRIES_WITH_EXTENSIONS : TRIES)) {
				this.checkAbort();
				this.d.log(`editor ${label}: validator rejected ${errs.length} issue(s); try ${attempts.length + 1}`);
				const fix = opts?.blindSelector
					? `${text}\n\n## Your previous reply did not contain a valid selection\n${errs.map((e) => `- ${e}`).join("\n")}\nOutput your concise reasoning and final fenced \`\`\`choice block now without re-reading every file.`
					: `${text}\n\n## Your previous edit was REJECTED by the validator\n${errs.map((e) => `- ${e}`).join("\n")}\nYour edits are still in context/harness/. Fix EVERY listed issue across all files in context/harness/ (check with grep if replacing forbidden workspace names), then reply again with <notes>.`;
				r = await go(fix, attempts.length + 1);
				cost += r.cost;
				tokens += r.totalTokens;
				notes = r.final;
				traj += `\n\n[RETRY]\n${r.trajectory}`;
				if (r.loopInterventions?.length) loopInterventions.push(...r.loopInterventions);
				tree = readAndRepairTree();
				errs = await check();
				attempts.push(errs);
			}
			let fellBack = false;
			// Running out of time, hitting the repeat-call abort, or exhausting the editor's turn/token
			// budget before writing anything is NOT an intentional KEEP_BASE decision.
			const loopAborted = loopInterventions.some((x) => x.startsWith("abort:"));
			const budgetAborted = Boolean(r.budgetExceeded && treesEqual(tree, start) && !opts?.blindSelector);
			if (!errs.length && (r.rc === "timeout" || loopAborted || budgetAborted)) {
				const whyStop = loopAborted
					? `LOOP_ABORTED (${loopInterventions.join("; ")})`
					: r.rc === "timeout"
						? `TIMED OUT after ${this.d.config.editorTimeoutSec}s`
						: `BUDGET_EXHAUSTED (${r.budgetExceeded})`;
				this.d.log(`editor ${label}: ${whyStop}`);
				notes = `${whyStop}; ${treesEqual(tree, start) ? "nothing was written, which is not evidence that nothing is needed" : "this is the last state it wrote"}\n\n${notesOf(notes)}`;
				if (budgetAborted) fellBack = true;
			}
			if (errs.length) {
				this.d.log(`editor ${label}: rejected ${attempts.length} times; keeping its starting harness`);
				tree = start;
				// Extract the model's notes before prefixing: wrapping the raw reply and then
				// calling notesOf() would re-extract only the <notes> block and erase this marker.
				notes = `FALLBACK (validator: ${errs.join("; ")})\n\n${notesOf(notes)}`;
				fellBack = true;
			}
			const res: EditResult = { tree, notes: fellBack || r.rc === "timeout" || loopAborted ? notes : notesOf(notes), cost, validator: attempts, fellBack };
			writeText(join(od, "trajectory.md"), traj);
			writeJson(resPath, res);
			this.editorCost += cost;
			this.editorTokens += tokens;
			rmrf(wd);
			this.ledger({ stage: "edit", scope: scopeDir, label, cost, totalTokens: tokens, rejected: attempts.map((a) => a.length), fellBack, rc: r.rc, ...(r.budgetExceeded ? { budgetExceeded: r.budgetExceeded } : {}), ...(loopInterventions.length ? { loopInterventions } : {}) });
			this.d.log(`editor ${label}: done ($${cost.toFixed(4)})`);
			return res;
		});
	}

	private async baseContext(task: Task, ctx: string, refs: string[], lib: Library | null): Promise<void> {
		mkdirp(ctx);
		writeText(join(ctx, "task.md"), task.prompt);
		if (task.original) writeText(join(ctx, "rollouts", "original-session.md"), formatRolloutForEditor(task.original, "original-session"));
		await task.sourceForEditors(join(ctx, "source"));
		const digestRows: string[] = [];
		for (const lab of refs) {
			const v = this.view(task, lab);
			writeText(join(ctx, "rollouts", `${lab}.md`), formatRolloutForEditor(v.trajectory, lab));
			writeText(join(ctx, "deliverables", `${lab}.diff`), v.deliverable);
			this.writeRolloutDigest(task, join(ctx, "digests", `${lab}.md`), lab, `context/rollouts/${lab}.md`);
			const meta = this.summaryEntry(task, lab).meta;
			const stats = meta ? `rc=${meta.rc}, ${meta.secs}s, ${meta.toolCalls} calls, ${meta.toolErrors} err` : "see digest";
			digestRows.push(`- \`context/digests/${lab}.md\` (${stats}) — full transcript: \`context/rollouts/${lab}.md\``);
		}
		writeText(
			join(ctx, "digests", "INDEX.md"),
			`# Reference run digests\n\n${digestRows.length ? digestRows.join("\n") : "(none)"}\n`,
		);
		// A task never sees its own entry (from an earlier /learn of the same session).
		// When the library grows past `libraryMaxExport` or `libraryMaxChars`, mount only the
		// top-K task-relevant entries that fit whole while keeping the full catalog visible in INDEX.md.
		if (lib) {
			lib.exportTo(join(ctx, "library"), {
				exclude: [task.id],
				query: `${task.title}\n${task.prompt}`,
				maxEntries: this.d.config.libraryMaxExport ?? 8,
				maxChars: this.d.config.libraryMaxChars,
			});
		} else writeText(join(ctx, "library", "INDEX.md"), "# Library index\n\n(empty)\n");
	}

	// ------------------------------------------------------------ task-level recursion (k >= 1)

	private probeLabels(baseLabel: string, probes: number): string[] {
		return probes <= 1 ? [baseLabel] : Array.from({ length: probes }, (_, i) => `${baseLabel}_${i + 1}`);
	}

	private writePoolRollouts(task: Task, pd: string, labels: string[]): void {
		for (const [idx, lab] of labels.entries()) {
			const v = this.view(task, lab);
			const suf = idx === 0 ? "" : `_${idx + 1}`;
			writeText(join(pd, `rollout${suf}.md`), formatRolloutForEditor(v.trajectory, lab));
			writeText(join(pd, `deliverable${suf}.diff`), v.deliverable);
			this.writeRolloutDigest(task, join(pd, `digest${suf}.md`), lab, `rollout${suf}.md`);
		}
	}

	/**
	 * Harness-blind Final Selection (Harness² §2.2.2 & Appendix H):
	 * Compares anonymized rendered deliverables (always including the unmodified base output)
	 * against `context/task.md` and `context/source/`, with ZERO access to harnesses, harness
	 * diffs, trajectories, or telemetry.
	 */
	private async runFinalSelector(
		task: Task,
		scope: string,
		label: string,
		candidates: Array<{ harness: Tree; runLabel: string; notes: string; isBase: boolean }>,
		fallbackBase: Tree,
		fallbackRunLabel: string,
	): Promise<{ tree: Tree; probe: string; notes: string; chosenId: string; idMap: Record<string, string> }> {
		const preparedAll = await Promise.all(
			candidates.map(async (c) => {
				const v = this.view(task, c.runLabel);
				const meta = this.readRunMeta(task, c.runLabel);
				const finalMessage = (meta.final ?? "").trim();
				const hasDiff = !isDeliverableEmpty(v.deliverable);
				const sortKey = sha256(`${v.deliverable}\0${finalMessage}\0${treeHash(c.harness)}\0${c.runLabel}`);
				return { ...c, deliverable: v.deliverable, finalMessage, delivered: hasDiff || finalMessage.length > 0, sortKey };
			}),
		);
		const delivering = preparedAll.filter((c) => c.delivered);
		const prepared = delivering.length > 0 ? delivering : preparedAll;
		const ordered = prepared.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
		const anonMap: Record<string, (typeof ordered)[number]> = {};
		const idMap: Record<string, string> = {};
		const rendered = await Promise.all(
			ordered.map(async (entry, idx) => {
				const id = `candidate_${String.fromCharCode(65 + idx)}`;
				anonMap[id] = entry;
				idMap[id] = entry.runLabel;
				const content = await renderDeliverable({
					candidateId: id,
					deliverableDiff: entry.deliverable,
					workspaceDir: this.runWorkspaceDir(task, entry.runLabel),
					finalMessage: entry.finalMessage,
				});
				return { id, content };
			}),
		);
		if (rendered.length === 1) {
			const onlyId = rendered[0].id;
			const only = anonMap[onlyId];
			return {
				tree: only.harness,
				probe: only.runLabel,
				notes: `Only one delivering candidate (${only.runLabel}); selected without a selector session.${only.notes ? `\n\n${only.notes}` : ""}`.trim(),
				chosenId: onlyId,
				idMap,
			};
		}
		const selPrompt = prompt("select").replaceAll("{n}", String(rendered.length));
		const validIds = Object.keys(anonMap);
		const candidateMap = Object.fromEntries(Object.entries(anonMap).map(([id, v]) => [id, v.harness]));
		const sel = await this.editor(
			scope,
			label,
			selPrompt,
			async (ctx) => {
				mkdirp(ctx);
				writeText(join(ctx, "task.md"), task.prompt);
				await task.sourceForEditors(join(ctx, "source"));
				for (const { id, content } of rendered) {
					writeText(join(ctx, "candidates", `${id}.md`), content);
				}
			},
			fallbackBase,
			task.hiddenMarkers,
			(selNotes) => {
				if (!selNotes.trim()) return [`empty reply — output a fenced \`\`\`choice block naming one of: ${validIds.join(", ")}`];
				const p = parseSelection(selNotes, candidateMap, fallbackBase);
				if (p.chosen in anonMap) return [];
				if (/(?:```choice\s*\n\s*KEEP_BASE\b|^\s*KEEP_BASE\b)/im.test(selNotes)) return [];
				return [`no valid candidate ID parsed — end with a fenced \`\`\`choice block naming one of: ${validIds.join(", ")}`];
			},
			{
				hiddenPaths: task.hiddenPaths,
				commonPrompt: "none",
				blindSelector: true,
				maxTurns: Math.max(this.editorTurnCap(), 12 + 4 * rendered.length),
			},
		);
		const picked = parseSelection(sel.notes, candidateMap, fallbackBase);
		const hit = anonMap[picked.chosen];
		if (!hit) {
			this.d.log(`[${task.id}] ${label}: no valid choice parsed (notes=${sel.notes.length} chars); falling back to ${fallbackRunLabel}`);
			return { tree: fallbackBase, probe: fallbackRunLabel, notes: sel.notes, chosenId: "KEEP_BASE", idMap };
		}
		return {
			tree: hit.harness,
			probe: hit.runLabel,
			notes: `${sel.notes}${hit.notes ? `\n\n${hit.notes}` : ""}`.trim(),
			chosenId: picked.chosen,
			idMap,
		};
	}

	/** Write full prior sequential rounds (`context/history/round_<r>/`) for cross-round merging & rollback (App. H). */
	private writeSequentialHistory(
		task: Task,
		ctx: string,
		rounds: Array<{
			step: number;
			base: Tree;
			cands: Array<{ id: string; r: EditResult; probeLabels: string[] }>;
			checkpoint?: { label: string; harness: Tree; notes: string };
		}>,
	): void {
		for (const rd of rounds) {
			const rdir = join(ctx, "history", `round_${rd.step}`);
			for (const c of rd.cands) {
				const cd = join(rdir, "candidates", c.id);
				writeTree(c.r.tree, join(cd, "harness"));
				writeText(join(cd, "diff.patch"), treeDiff(rd.base, c.r.tree) || "(identical)");
				writeText(join(cd, "notes.md"), c.r.notes);
				this.writePoolRollouts(task, cd, c.probeLabels);
			}
			if (rd.checkpoint) {
				const cp = join(rdir, "checkpoint");
				const v = this.view(task, rd.checkpoint.label);
				writeTree(rd.checkpoint.harness, join(cp, "harness"));
				writeText(join(cp, "notes.md"), rd.checkpoint.notes);
				writeText(join(cp, "rollout.md"), formatRolloutForEditor(v.trajectory, rd.checkpoint.label));
				writeText(join(cp, "deliverable.diff"), v.deliverable);
			}
		}
	}

	/** Execute once and retry once on transient glitches (never re-run a behavioral timeout that already burned workerTimeoutSec). */
	private async executeWithRetry(
		task: Task,
		overlay: Tree,
		label: string,
		keepWorkspace: boolean,
	): Promise<{ label: string; meta: RunMeta }> {
		let meta = await this.execute(task, overlay, label, { keepWorkspace });
		let usedLabel = label;
		if (shouldRetryRun(meta)) {
			this.d.log(`[${task.id}] ${label} unusable (rc=${meta.rc}, errors=${meta.modelErrors.length}, calls=${meta.toolCalls}); retrying once`);
			usedLabel = `${label}_retry`;
			meta = await this.execute(task, overlay, usedLabel, { keepWorkspace });
		} else if (isBehavioralTimeout(meta)) {
			this.d.log(`[${task.id}] ${label} hit behavioral timeout (${meta.secs}s, ${meta.toolCalls} calls); skipping duplicate retry`);
		}
		return { label: usedLabel, meta };
	}

	/** Reference execution phase: standard multi-probe or adaptive ref1 + fast_exit/escalation (Paper App. F/G). */
	private async runReferencePhase(
		task: Task,
		opts: {
			arm: string;
			H: Tree;
			scope: string;
			keepWorkspace: boolean;
			baseK: number;
			baseProbes: number;
			baseMode: "parallel" | "sequential";
			adaptiveOn: boolean;
			st: (s: Stage, detail: string) => void;
		},
	): Promise<{
		refs: RunMeta[];
		usableRefLabels: string[];
		names: string[];
		k: number;
		probes: number;
		mode: "parallel" | "sequential";
		adaptiveDecision?: AdaptiveDecision;
		fastExit?: { label: string; decision: AdaptiveDecision };
	}> {
		const { arm, H, scope, keepWorkspace, baseK, baseProbes, baseMode, adaptiveOn, st } = opts;
		let k = baseK;
		let probes = baseProbes;
		let mode = baseMode;
		let adaptiveDecision: AdaptiveDecision | undefined;
		let resolvedRefs: Array<{ label: string; meta: RunMeta }>;

		if (adaptiveOn) {
			st("reference", "replaying the task with your pi as it is");
			const first = await this.executeWithRetry(task, H, `${arm}ref1`, keepWorkspace);
			resolvedRefs = [first];
			if (isUsableRun(first.meta)) {
				const firstDeliv = this.view(task, first.label).deliverable;
				adaptiveDecision = decideAdaptiveBudget(
					{
						meta: first.meta,
						deliverableEmpty: isDeliverableEmpty(firstDeliv),
						maxTurns: this.d.config.workerMaxTurns,
						maxOutputTokens: this.d.config.workerMaxOutputTokens,
					},
					{
						...DEFAULT_ADAPTIVE_POLICY,
						baseK,
						baseProbes,
						maxK: Math.max(baseK, this.d.config.adaptiveMaxK ?? DEFAULT_ADAPTIVE_POLICY.maxK),
						maxProbes: Math.max(baseProbes, this.d.config.adaptiveMaxProbes ?? DEFAULT_ADAPTIVE_POLICY.maxProbes),
						fastExitMaxTurns: this.d.config.adaptiveFastExitMaxTurns ?? DEFAULT_ADAPTIVE_POLICY.fastExitMaxTurns,
					},
					baseMode,
				);
				this.d.log(
					`[${task.id}] adaptive budget: ${adaptiveDecision.action} (k=${adaptiveDecision.effectiveK}, probes=${adaptiveDecision.effectiveProbes}, mode=${adaptiveDecision.effectiveMode}; ${adaptiveDecision.reasons.join("; ")})`,
				);
				this.ledger({
					stage: "adaptive",
					task: task.id,
					action: adaptiveDecision.action,
					baseK,
					effectiveK: adaptiveDecision.effectiveK,
					effectiveProbes: adaptiveDecision.effectiveProbes,
					effectiveMode: adaptiveDecision.effectiveMode,
					reasons: adaptiveDecision.reasons,
				});
				if (adaptiveDecision.action === "fast_exit") {
					for (const s of first.meta.system.skills) if (!skillNames(H).includes(s)) this.existingSkills.add(s);
					await this.refreshSkills();
					writeJson(join(this.dir, scope, "adopted.json"), H);
					writeJson(join(this.dir, scope, "final_label.json"), { finalLabel: first.label, refLabel: first.label });
					return {
						refs: [first.meta],
						usableRefLabels: [first.label],
						names: [],
						k,
						probes,
						mode,
						adaptiveDecision,
						fastExit: { label: first.label, decision: adaptiveDecision },
					};
				}
				k = adaptiveDecision.effectiveK;
				probes = adaptiveDecision.effectiveProbes;
				mode = adaptiveDecision.effectiveMode;
				const extraCount = Math.max(probes, k) - 1;
				if (extraCount > 0) {
					st("reference", `escalated: running ${extraCount} additional reference run${extraCount > 1 ? "s" : ""}`);
					const extraLabels = Array.from({ length: extraCount }, (_, i) => `${arm}ref${i + 2}`);
					const extraRefs = await Promise.all(extraLabels.map((lab) => this.executeWithRetry(task, H, lab, keepWorkspace)));
					resolvedRefs.push(...extraRefs);
				}
			}
		} else {
			// Harness² §2.2.2: k > 1 collects k base executions (or `probes`, whichever is larger).
			const baseCount = Math.max(probes, k);
			const rawRefLabels = Array.from({ length: baseCount }, (_, i) => `${arm}ref${i + 1}`);
			st("reference", baseCount > 1 ? `replaying the task ${baseCount}× with your pi as it is` : "replaying the task with your pi as it is");
			resolvedRefs = await Promise.all(rawRefLabels.map((lab) => this.executeWithRetry(task, H, lab, keepWorkspace)));
		}

		const refs = resolvedRefs.map((x) => x.meta);
		let usableRefLabels = resolvedRefs.filter((x) => isUsableRun(x.meta)).map((x) => x.label);
		if (!usableRefLabels.length) {
			const timeoutRefs = resolvedRefs.filter((x) => isBehavioralTimeout(x.meta)).map((x) => x.label);
			if (timeoutRefs.length) {
				this.d.log(`[${task.id}] reference timed out after real tool work (${timeoutRefs.join(", ")}); passing to editors to diagnose the hang`);
				usableRefLabels = timeoutRefs;
			}
		}
		for (const ref of refs) {
			for (const s of ref.system.skills) if (!skillNames(H).includes(s)) this.existingSkills.add(s);
		}
		await this.refreshSkills(); // a skill created in the user's pi while this job runs is caught too
		const names = await task.names([...new Set(refs.flatMap((r) => r.touched))]);
		for (const n of names) this.forbidden.add(n);
		return { refs, usableRefLabels, names, k, probes, mode, adaptiveDecision };
	}

	/** Probe unique parallel k > 1 compositions and run harness-blind Final Selection (Harness² §2.2.2). */
	private async selectParallelCompositions(
		task: Task,
		opts: {
			arm: string;
			scope: string;
			stepSuffix: string;
			curH: Tree;
			usableRefLabels: string[];
			usableCands: Array<{ id: string; r: EditResult; probe: string; probeLabels: string[]; base: Tree }>;
			composers: Array<{ label: string; res: EditResult }>;
			probes: number;
			keepWorkspace: boolean;
			notes: Record<string, string>;
			st: (s: Stage, detail: string) => void;
		},
	): Promise<{ next: Tree; probe: string | null; composeNotes: string; adoptionRecord?: AdoptionRecord }> {
		const { arm, scope, stepSuffix, curH, usableRefLabels, usableCands, composers, probes, keepWorkspace, notes, st } = opts;
		if (composers.length > 1) {
			const div = treeDiversity(Object.fromEntries(composers.map((c) => [c.label, c.res.tree])));
			this.d.log(`[${task.id}] parallel composition diversity: ${div.nDistinct}/${div.n} distinct, mean line Jaccard=${div.meanLineJaccard}`);
			this.ledger({ stage: "diversity", task: task.id, ...div });
		}
		const uniqueComps: Array<{ hash: string; tree: Tree; probeLabels: string[]; alreadyProbed: boolean; sourceNotes: string }> = [];
		for (const c of composers) {
			if (treesEqual(c.res.tree, curH)) continue;
			const h = treeHash(c.res.tree);
			if (uniqueComps.some((u) => u.hash === h)) continue;
			const reused = usableCands.find((x) => treesEqual(x.r.tree, c.res.tree));
			const pLabels = reused ? reused.probeLabels : this.probeLabels(`${arm}comp_${uniqueComps.length + 1}${stepSuffix}`, probes);
			uniqueComps.push({ hash: h, tree: c.res.tree, probeLabels: pLabels, alreadyProbed: !!reused, sourceNotes: c.res.notes });
		}
		if (!uniqueComps.length) {
			return { next: curH, probe: null, composeNotes: composers.map((c) => c.res.notes).join("\n\n") };
		}

		const compProbes = new Map<string, { label: string; meta: RunMeta }>();
		const toProbe = uniqueComps.flatMap((u) => u.probeLabels.map((lab) => ({ lab, tree: u.tree })));
		await Promise.all(
			toProbe.map(async ({ lab, tree }) => {
				if (compProbes.has(lab)) return;
				compProbes.set(lab, await this.executeWithRetry(task, tree, lab, keepWorkspace));
			}),
		);
		const usableComps = uniqueComps
			.map((u) => ({
				...u,
				probeLabels: u.probeLabels
					.map((l) => compProbes.get(l))
					.filter((x): x is { label: string; meta: RunMeta } => !!x && isUsableRun(x.meta))
					.map((x) => x.label),
			}))
			.filter((u) => u.probeLabels.length > 0);
		if (!usableComps.length) {
			return { next: curH, probe: null, composeNotes: "KEEP_BASE -> every composed probe was unusable after retry" };
		}

		const selectorPool = [
			{ harness: curH, runLabel: usableRefLabels[0], notes: "KEEP_BASE -> unmodified base harness selected", isBase: true },
			...usableComps.map((u) => ({ harness: u.tree, runLabel: u.probeLabels[0], notes: u.sourceNotes, isBase: false })),
		];
		st("compose", `anonymized selector choosing among ${selectorPool.length} deliverables (harness-blind)`);
		const selected = await this.runFinalSelector(task, scope, `select${stepSuffix}`, selectorPool, curH, usableRefLabels[0]);
		notes[`select${stepSuffix}`] = selected.notes;
		return {
			next: selected.tree,
			probe: selected.probe,
			composeNotes: selected.notes,
			adoptionRecord: { chosenId: selected.chosenId, chosenLabel: selected.probe, idMap: selected.idMap },
		};
	}

	/** One contrastive Propose → Probe → Compose step Φ (Harness² §2.2). */
	private async runProposeProbeComposeStep(
		task: Task,
		opts: {
			stepNo: number;
			curH: Tree;
			curRefs: string[];
			usableRefLabels: string[];
			arm: string;
			scope: string;
			lib: Library | null;
			k: number;
			probes: number;
			mode: "parallel" | "sequential";
			taskScoped: boolean;
			keepWorkspace: boolean;
			editorPromptMode: "editor_task" | "editor_common";
			seqRounds: Array<{
				step: number;
				base: Tree;
				cands: Array<{ id: string; r: EditResult; probeLabels: string[] }>;
				checkpoint?: { label: string; harness: Tree; notes: string };
			}>;
			notes: Record<string, string>;
			allEdits: EditResult[];
			allCands: Array<{ id: string; r: EditResult; probe: string; probeLabels: string[]; base: Tree }>;
			st: (s: Stage, detail: string) => void;
		},
	): Promise<{
		next: Tree;
		probe: string | null;
		composeNotes: string;
		cands: Array<{ id: string; r: EditResult; probe: string; probeLabels: string[]; base: Tree }>;
		adoptionRecord?: AdoptionRecord;
	}> {
		const { stepNo, curH, curRefs, usableRefLabels, arm, scope, lib, k, probes, mode, taskScoped, keepWorkspace, editorPromptMode, seqRounds, notes, allEdits, allCands, st } = opts;
		const isSeq = k > 1 && mode === "sequential";
		const stepSuffix = isSeq ? `_s${stepNo}` : "";
		const visible = (lib?.entries() ?? []).filter((x) => x !== task.id).length;
		st(
			"propose",
			`${isSeq ? `step ${stepNo}/${k}: ` : ""}editors study the run${visible ? ` and ${visible} library entr${visible === 1 ? "y" : "ies"}` : ""}`,
		);
		const activeScopes: readonly string[] = this.d.config.enableExtensions ? [...SCOPES, "mech"] : SCOPES;
		const candsPerScope = mode === "parallel" ? k : 1;
		const primaryRollout = this.view(task, curRefs[0]).trajectory;
		const proposeJobs = activeScopes.flatMap((s) =>
			Array.from({ length: candsPerScope }, (_, ci) => ({ s, idx: ci + 1, id: `${s}${ci + 1}${stepSuffix}` })),
		);
		const edits = await Promise.all(
			proposeJobs.map(({ s, idx, id }) => {
				const extraParts: string[] = [];
				if (candsPerScope > 1) {
					extraParts.push(
						`You are candidate ${idx} of ${candsPerScope} on this dimension, drawn independently from the same evidence. Do not hedge toward an average — commit to the single most defensible version of your dimension. A later stage compares and merges.`,
					);
				}
				if (isSeq && stepNo > 1) {
					extraParts.push(
						`This is sequential round ${stepNo} of ${k}. You are editing the checkpoint produced by round ${stepNo - 1} in \`context/harness/\`, NOT the original base harness, and \`context/history/\` holds every earlier round. In this stage \`KEEP_BASE\` means leave that CURRENT checkpoint unchanged; it never resets to the original base harness.`,
					);
				}
				const extra = extraParts.length ? `\n\n${extraParts.join("\n\n")}\n` : "";
				return this.editor(
					scope,
					id,
					prompt(`propose_${s}`) + extra,
					async (c) => {
						await this.baseContext(task, c, curRefs, lib);
						if (seqRounds.length) this.writeSequentialHistory(task, c, seqRounds);
					},
					curH,
					task.hiddenMarkers,
					undefined,
					{
						hiddenPaths: task.hiddenPaths,
						allowWorkspaceFacts: taskScoped,
						commonPrompt: editorPromptMode,
						...(s === "mech" ? { rollout: primaryRollout, maxTurns: Math.max(this.editorTurnCap(), MECH_EDITOR_MAX_TURNS) } : {}),
					},
				);
			}),
		);
		allEdits.push(...edits);
		const cands: Array<{ id: string; r: EditResult; probe: string; probeLabels: string[]; base: Tree }> = [];
		for (const [i, r] of edits.entries()) {
			const id = proposeJobs[i].id;
			notes[id] = r.notes;
			if (treesEqual(r.tree, curH)) continue; // KEEP_BASE
			const same = cands.find((c) => treesEqual(c.r.tree, r.tree));
			const baseProbe = same ? same.probe : `${arm}probe_${id}`;
			cands.push({ id, r, probe: baseProbe, probeLabels: this.probeLabels(baseProbe, probes), base: curH });
		}
		allCands.push(...cands);
		if (!cands.length) return { next: curH, probe: null, composeNotes: "KEEP_BASE -> every editor kept the harness", cands: [] };

		const uniqueProbes = new Map<string, Tree>();
		for (const c of cands) for (const lab of c.probeLabels) if (!uniqueProbes.has(lab)) uniqueProbes.set(lab, c.r.tree);
		let probed = 0;
		const probeMsg = () => `testing ${cands.length} candidate${cands.length > 1 ? "s" : ""} (${probed}/${uniqueProbes.size} runs)`;
		st("probe", probeMsg());
		const resolvedProbes = new Map<string, { label: string; meta: RunMeta }>();
		await Promise.all(
			[...uniqueProbes].map(async ([lab, tree]) => {
				resolvedProbes.set(lab, await this.executeWithRetry(task, tree, lab, keepWorkspace));
				probed++;
				st("probe", probeMsg());
			}),
		);

		const usableCands: typeof cands = [];
		for (const c of cands) {
			const goodLabels = c.probeLabels
				.map((l) => resolvedProbes.get(l))
				.filter((x): x is { label: string; meta: RunMeta } => !!x && isUsableRun(x.meta))
				.map((x) => x.label);
			if (!goodLabels.length) {
				this.d.log(`[${task.id}] probe ${c.id} unusable after retry; excluding from compose`);
				continue;
			}
			c.probeLabels = goodLabels;
			c.probe = goodLabels[0];
			usableCands.push(c);
		}
		if (!usableCands.length) {
			return { next: curH, probe: null, composeNotes: "KEEP_BASE -> every candidate probe was unusable after retry", cands: [] };
		}

		const compCount = mode === "parallel" ? k : 1;
		st("compose", compCount > 1 ? `running ${compCount} independent composers` : isSeq ? `composing checkpoint ${stepNo}/${k}` : "keeping only the edits the runs support");
		const buildComposePrompt = (j: number): string => {
			if (!isSeq) return prompt("compose").replaceAll("{j}", String(j)).replaceAll("{k}", String(compCount));
			const isFirst = stepNo === 1;
			const isLast = stepNo === k;
			const openingLine = isLast
				? `You are composing checkpoint ${stepNo} of ${k} (the FINAL round) in a sequential adaptation loop.`
				: `You are composing checkpoint ${stepNo} of ${k} in a sequential adaptation loop.`;
			const roundNote = isFirst
				? "This is the FIRST round, so the only evidence is the base rollouts and this round's candidates."
				: "Inspect both this round's pool and `context/history/` from earlier rounds before deciding.";
			const jobLine = isLast
				? "Compose THE FINAL harness from the WHOLE history rather than just this round."
				: `Compose checkpoint ${stepNo}, which the next round will build on.`;
			return prompt("compose_seq")
				.replaceAll("{t}", String(stepNo))
				.replaceAll("{k}", String(k))
				.replaceAll("{openingLine}", openingLine)
				.replaceAll("{roundNote}", roundNote)
				.replaceAll("{jobLine}", jobLine);
		};

		const composers = await Promise.all(
			Array.from({ length: compCount }, (_, idx) => {
				const j = idx + 1;
				const cLabel = `compose${j}${stepSuffix}`;
				return this.editor(
					scope,
					cLabel,
					buildComposePrompt(j),
					async (ctx) => {
						await this.baseContext(task, ctx, curRefs, lib);
						if (seqRounds.length) this.writeSequentialHistory(task, ctx, seqRounds);
						const baseSkillSet = new Set(skillNames(curH));
						this.writePoolSummary(
							task,
							ctx,
							curRefs,
							usableCands.map((c) => ({
								id: c.id,
								labels: c.probeLabels,
								addedSkills: skillNames(c.r.tree).filter((s) => !baseSkillSet.has(s)),
							})),
						);
						for (const c of usableCands) {
							const pd = join(ctx, "pool", c.id);
							writeTree(c.r.tree, join(pd, "harness"));
							writeText(join(pd, "diff.patch"), treeDiff(curH, c.r.tree) || "(identical to current harness)");
							writeText(join(pd, "notes.md"), c.r.notes);
							this.writePoolRollouts(task, pd, c.probeLabels);
						}
					},
					curH,
					task.hiddenMarkers,
					undefined,
					{ hiddenPaths: task.hiddenPaths, allowWorkspaceFacts: taskScoped, commonPrompt: editorPromptMode },
				).then((res) => ({ label: cLabel, res }));
			}),
		);
		for (const c of composers) notes[c.label] = c.res.notes;

		if (composers.length === 1) {
			const chosen = composers[0].res.tree;
			const reused = usableCands.find((c) => treesEqual(c.r.tree, chosen));
			return { next: chosen, probe: reused ? reused.probeLabels[0] : null, composeNotes: composers[0].res.notes, cands: usableCands };
		}

		const picked = await this.selectParallelCompositions(task, {
			arm,
			scope,
			stepSuffix,
			curH,
			usableRefLabels,
			usableCands,
			composers,
			probes,
			keepWorkspace,
			notes,
			st,
		});
		return { ...picked, cands: usableCands };
	}

	/** Final verification run, F10 mechanical fallback, and k=1 harness-blind selection guard. */
	private async finalizeAdoptedHarness(
		task: Task,
		opts: {
			H: Tree;
			arm: string;
			scope: string;
			k: number;
			keepWorkspace: boolean;
			usableRefLabels: string[];
			allCands: Array<{ id: string; r: EditResult; probe: string; probeLabels: string[]; base: Tree }>;
			adopted: Tree;
			adoptedProbe: string | null;
			composeSummaryNotes: string;
			adoptionRecord?: AdoptionRecord;
			notes: Record<string, string>;
			st: (s: Stage, detail: string) => void;
		},
	): Promise<{ adopted: Tree; finalLabel: string; composeSummaryNotes: string; adoptionRecord?: AdoptionRecord }> {
		const { H, arm, scope, k, keepWorkspace, usableRefLabels, allCands, notes, st } = opts;
		let adopted = opts.adopted;
		let composeSummaryNotes = opts.composeSummaryNotes;
		let adoptionRecord = opts.adoptionRecord;
		const reuse = allCands.find((c) => treesEqual(c.r.tree, adopted));
		let finalLabel = treesEqual(adopted, H) ? usableRefLabels[0] : opts.adoptedProbe ?? (reuse ? reuse.probeLabels[0] : `${arm}final1`);

		const k1SelectMode = this.d.config.finalSelectAtK1 ?? "novel";
		let f10Pool: Array<{ harness: Tree; runLabel: string; notes: string; isBase: boolean }> | null = null;

		if (finalLabel === `${arm}final1`) {
			st("check", "running the merged fix once, to see it work as a whole");
			const finMeta = await this.execute(task, adopted, finalLabel, { keepWorkspace });
			// F10 mechanical safeguard (zero grader access): if the newly merged final run crashed,
			// was unusable, or hit a turn/output budget cap while clean non-capped probe(s) (or ref)
			// already exist, fall back cleanly — using the harness-blind selector whenever multiple
			// distinct clean probes compete (Harness² §2.2.2) instead of a toolErrors heuristic alone.
			if (!isUsableRun(finMeta) || finMeta.budgetExceeded) {
				const cleanProbes = allCands
					.flatMap((c) => c.probeLabels.map((lab) => ({ lab, tree: c.r.tree, notes: c.r.notes, meta: this.readRunMeta(task, lab) })))
					.filter((x) => isUsableRun(x.meta) && !x.meta.budgetExceeded)
					.sort((a, b) => a.meta.toolErrors - b.meta.toolErrors || (a.meta.turns ?? 999) - (b.meta.turns ?? 999));
				const uniqueClean: typeof cleanProbes = [];
				const seenHashes = new Set<string>([treeHash(H)]);
				for (const p of cleanProbes) {
					const h = treeHash(p.tree);
					if (seenHashes.has(h)) continue;
					seenHashes.add(h);
					uniqueClean.push(p);
				}
				const refMeta0 = this.readRunMeta(task, usableRefLabels[0]);
				const cleanRef = isUsableRun(refMeta0) && !refMeta0.budgetExceeded ? { lab: usableRefLabels[0], tree: H, notes: "KEEP_BASE -> unmodified base harness selected", meta: refMeta0 } : null;
				if (k === 1 && k1SelectMode !== "off" && uniqueClean.length >= 2) {
					this.d.log(
						`[${task.id}] F10 fallback: ${finalLabel} degraded (${finMeta.budgetExceeded ?? `rc=${finMeta.rc}`}); comparing ${uniqueClean.length} clean probes + base blindly`,
					);
					f10Pool = [
						{ harness: H, runLabel: usableRefLabels[0], notes: "KEEP_BASE -> unmodified base harness selected", isBase: true },
						...uniqueClean.map((p) => ({ harness: p.tree, runLabel: p.lab, notes: p.notes, isBase: false })),
					];
				} else {
					const fallback = uniqueClean[0] ?? cleanRef;
					if (fallback) {
						this.d.log(
							`[${task.id}] F10 fallback: ${finalLabel} degraded (${finMeta.budgetExceeded ?? `rc=${finMeta.rc}`}); using clean ${fallback.lab} (${fallback.meta.turns ?? "?"}t, err=${fallback.meta.toolErrors})`,
						);
						adopted = fallback.tree;
						finalLabel = fallback.lab;
						// Replace discarded compose1 notes so provenance/citedKept reflects only the adopted fallback.
						composeSummaryNotes = `F10_FALLBACK (${finMeta.budgetExceeded ?? `rc=${finMeta.rc}`}) -> ${fallback.lab}\n\n${fallback.notes}`.trim();
					}
				}
			}
		}

		const ranNovelFinal = finalLabel === `${arm}final1`;
		const shouldBlindSelectK1 =
			f10Pool !== null ||
			(k === 1 &&
				!treesEqual(adopted, H) &&
				finalLabel !== usableRefLabels[0] &&
				(k1SelectMode === "always" || (k1SelectMode === "novel" && ranNovelFinal)));
		if (shouldBlindSelectK1) {
			let pool = f10Pool;
			if (!pool) {
				pool = [
					{ harness: H, runLabel: usableRefLabels[0], notes: "KEEP_BASE -> unmodified base harness selected", isBase: true },
					{ harness: adopted, runLabel: finalLabel, notes: composeSummaryNotes, isBase: false },
				];
				// When k=1 probed a novel merged `final1`, also include any distinct clean probed
				// candidates (`probe_dom1`, `probe_inv1`, `probe_mech1`) in the harness-blind pool
				// at zero extra worker cost: if the merge regressed softly (rc=0, empty/broken output)
				// while a single candidate probe already delivered cleanly, the blind selector can
				// rescue that proven probe instead of discarding it for KEEP_BASE.
				if (ranNovelFinal) {
					const seenHashes = new Set<string>([treeHash(H), treeHash(adopted)]);
					for (const c of allCands) {
						const h = treeHash(c.r.tree);
						if (seenHashes.has(h)) continue;
						const lab = c.probeLabels.find((l) => {
							const m = this.readRunMeta(task, l);
							return isUsableRun(m) && !m.budgetExceeded;
						});
						if (!lab) continue;
						seenHashes.add(h);
						pool.push({ harness: c.r.tree, runLabel: lab, notes: c.r.notes, isBase: false });
					}
				}
			}
			st("compose", `anonymized selector choosing among ${pool.length} deliverables (harness-blind)`);
			const selected = await this.runFinalSelector(task, scope, "select_k1", pool, H, usableRefLabels[0]);
			notes.select_k1 = selected.notes;
			const pickedOrig = pool.find((p) => p.runLabel === selected.probe);
			const replacedNovel = ranNovelFinal && selected.probe !== finalLabel && selected.probe !== usableRefLabels[0];
			adopted = selected.tree;
			finalLabel = selected.probe;
			adoptionRecord = { chosenId: selected.chosenId, chosenLabel: selected.probe, idMap: selected.idMap };
			composeSummaryNotes = f10Pool
				? `F10_FALLBACK -> blind selection\n\n### Final Selection (k=1)\n${selected.notes}`.trim()
				: replacedNovel && pickedOrig
					? `${pickedOrig.notes}\n\n### Final Selection (k=1)\n${selected.notes}`.trim()
					: `${composeSummaryNotes}\n\n### Final Selection (k=1)\n${selected.notes}`.trim();
		}
		writeJson(join(this.dir, scope, "adopted.json"), adopted);
		return { adopted, finalLabel, composeSummaryNotes, adoptionRecord };
	}

	/** Compute provenance, run Experience Library reflection, and apply library updates + upkeep (Harness² §2.3). */
	private async recordAndReflect(
		task: Task,
		opts: {
			H: Tree;
			scope: string;
			base: TaskSummary;
			lib: Library | null;
			write: boolean;
			names: string[];
			usableRefLabels: string[];
			allEdits: EditResult[];
			allCands: Array<{ id: string; r: EditResult; probe: string; probeLabels: string[]; base: Tree }>;
			checkpoints: Array<{ step: number; label: string; harness: Tree; notes: string }>;
			adopted: Tree;
			finalLabel: string;
			composeSummaryNotes: string;
			adoptionRecord?: AdoptionRecord;
			notes: Record<string, string>;
			adaptiveDecision?: AdaptiveDecision;
			st: (s: Stage, detail: string) => void;
		},
	): Promise<TaskSummary> {
		const { H, scope, base, lib, write, names, usableRefLabels, allEdits, allCands, checkpoints, adopted, finalLabel, composeSummaryNotes, adoptionRecord, notes, adaptiveDecision, st } = opts;
		// Compute library provenance AFTER any F10 fallback so `kept` and `provenance` reflect the
		// actually adopted harness rather than a discarded degraded merge.
		const entries = (lib?.entries() ?? []).filter((x) => x !== task.id);
		const provAdopted = lib && !treesEqual(adopted, H) ? provenance(adopted, H, lib, entries) : {};
		const provCands = allCands.map((c) => (lib ? provenance(c.r.tree, H, lib, entries) : {}));
		const cited = lib ? lib.cited([...allEdits.map((r) => r.notes), composeSummaryNotes].join("\n")) : [];
		const keptLines = composeSummaryNotes
			.split("\n")
			.filter(
				(l) =>
					/^[\s>*`-]*(kept|revised|select|reused)\b/i.test(l) &&
					!/\b(dropped|not kept|not reused|reused\s+(?:none|nothing)|did not (?:copy|reuse|use))\b/i.test(l),
			)
			.join("\n");
		// Also credit entries explicitly cited by a candidate whose tree was adopted wholesale
		// (e.g., when a prose lesson is promoted into an extension or skill, so line containment < REUSE_MIN).
		const adoptedCandNotes =
			!treesEqual(adopted, H)
				? allCands
						.filter((c) => treesEqual(c.r.tree, adopted))
						.map((c) => c.r.notes)
						.join("\n")
				: "";
		const citedKept = lib ? lib.cited(`${keptLines}\n${adoptedCandNotes}`) : [];
		const used: UsedEntry[] = entries
			.map((e) => {
				const containment = Math.max(0, ...provCands.map((pc) => pc[e] ?? 0));
				return { entry: e, cited: cited.includes(e), containment, kept: !treesEqual(adopted, H) && ((provAdopted[e] ?? 0) >= REUSE_MIN || citedKept.includes(e)) };
			})
			.filter((u) => u.cited || u.containment >= REUSE_MIN);
		const summary: TaskSummary = {
			...base,
			adoptedChanged: !treesEqual(adopted, H),
			adopted,
			notes,
			provenance: provAdopted,
			used,
			...(adaptiveDecision ? { adaptive: adaptiveDecision } : {}),
		};
		writeJson(join(this.dir, scope, "final_label.json"), { finalLabel, refLabel: usableRefLabels[0] });
		if (!write) return summary; // frozen library: no reflection, no update

		st("reflect", used.length ? `writing down lessons; re-checking ${used.length} reused entr${used.length === 1 ? "y" : "ies"}` : "writing down the lessons the runs support");
		const refl = await this.reflect(task, allCands, composeSummaryNotes, adopted, finalLabel, lib, used, usableRefLabels[0], checkpoints, adoptionRecord);
		if (lib) {
			const at = new Date().toISOString();
			for (const u of used) lib.recordUse(u.entry, { job: this.id, task: task.id, at, cited: u.cited, containment: u.containment, kept: u.kept });
			for (const [e, text] of Object.entries(refl.revisions)) {
				const why = retiredReason(text);
				lib.revise(e, text, this.id, task.id, why ? `retired: ${why}` : "revised with this task's evidence");
				summary.revised.push(e);
				if (why) {
					lib.retire(e, why);
					summary.retired.push(e);
				}
			}
			if (refl.edits.length) lib.recordEdits(task.id, this.id, refl.edits);
			if (refl.experience) {
				const expVerdicts = findGraderVerdictMarkers("EXPERIENCE.md", refl.experience);
				const expGaming = scanGraderGaming("EXPERIENCE.md", refl.experience);
				if (expVerdicts.length || expGaming.length) {
					this.d.log(`[${task.id}] reflector EXPERIENCE.md rejected by grader-leak tripwire (${[...expVerdicts, ...expGaming].join(", ")})`);
				} else {
					const refMeta0 = usableRefLabels[0] ? this.readRunMeta(task, usableRefLabels[0]) : undefined;
					const baseline = refMeta0
						? { toolCalls: refMeta0.toolCalls, toolErrors: refMeta0.toolErrors, tools: refMeta0.tools }
						: undefined;
					lib.add(task.id, adopted, refl.experience, names, this.id, task.id, baseline);
					summary.library = true;
				}
			}
			let upkeepReport: ReturnType<Library["upkeep"]> | undefined;
			const maxExport = this.d.config.libraryMaxExport ?? 8;
			if (this.d.config.libraryAutoUpkeep !== false && lib.entries().length > maxExport) {
				upkeepReport = lib.upkeep({ job: this.id });
				for (const p of upkeepReport.pruned) summary.retired.push(p.entry);
				for (const c of upkeepReport.consolidated) summary.retired.push(c.retired);
			}
			lib.writeIndex();
			this.ledger({
				stage: "library",
				task: task.id,
				used: used.map((u) => u.entry),
				revised: summary.revised,
				retired: summary.retired,
				added: summary.library,
				editsRecorded: refl.edits.length,
				...(upkeepReport && (upkeepReport.pruned.length || upkeepReport.consolidated.length)
					? { upkeepPruned: upkeepReport.pruned.length, upkeepConsolidated: upkeepReport.consolidated.length }
					: {}),
				adoptedHash: treeHash(adopted),
			});
		}
		return summary;
	}

	/**
	 * One task through Propose → Probe → Compose (scaled by k in parallel+selector or
	 * sequential mode per Harness² §2.2, and multi-run probes per App. E.6), then
	 * (harnessing level) Reflect and Update.
	 * `opts.library` null is the paper's w/o-library ablation: editors see an empty library and
	 * nothing is written. `opts.write` false freezes the library (held-out measurement).
	 */
	async trainTask(task: Task, opts: TrainOpts = { library: this.lib, write: true }): Promise<TaskSummary> {
		const H = this.d.owned;
		const arm = opts.arm ?? "";
		const lib = opts.library;
		const scope = join("tasks", task.id, arm || "train");
		const st = (s: Stage, detail: string) => this.d.stage?.(s, detail);
		const baseProbes = Math.max(1, this.d.config.probes ?? 1);
		const baseK = Math.max(1, this.d.config.recursionK ?? 1);
		const baseMode = this.d.config.recursionMode ?? "parallel";
		const adaptiveOn = Boolean(this.d.config.adaptiveBudget);
		const taskScoped = !!opts.taskScoped;
		const keepWorkspace = !!opts.keepWorkspace;
		const editorPromptMode = taskScoped ? ("editor_task" as const) : ("editor_common" as const);
		const base: TaskSummary = { task: task.id, title: task.title, adoptedChanged: false, adopted: H, notes: {}, library: false, provenance: {}, used: [], revised: [], retired: [] };

		const refPhase = await this.runReferencePhase(task, { arm, H, scope, keepWorkspace, baseK, baseProbes, baseMode, adaptiveOn, st });
		if (refPhase.fastExit) {
			return {
				...base,
				notes: { adaptive: `FAST_EXIT -> ${refPhase.fastExit.decision.reasons.join("; ")}` },
				adaptive: refPhase.fastExit.decision,
			};
		}
		const { refs, usableRefLabels, names, k, probes, mode, adaptiveDecision } = refPhase;
		if (!usableRefLabels.length) {
			this.d.log(`[${task.id}] reference run unusable after retry (rc=${refs[0].rc}, ${refs[0].modelErrors.length} model errors); skipping`);
			return { ...base, skipped: "reference run unusable" };
		}

		const notes: Record<string, string> = {};
		const allEdits: EditResult[] = [];
		const allCands: Array<{ id: string; r: EditResult; probe: string; probeLabels: string[]; base: Tree }> = [];
		const checkpoints: Array<{ step: number; label: string; harness: Tree; notes: string }> = [];
		const seqRounds: Array<{
			step: number;
			base: Tree;
			cands: Array<{ id: string; r: EditResult; probeLabels: string[] }>;
			checkpoint?: { label: string; harness: Tree; notes: string };
		}> = [];
		let adopted: Tree = H;
		let adoptedProbe: string | null = null;
		let composeSummaryNotes = "";
		let adoptionRecord: AdoptionRecord | undefined;

		if (k > 1 && mode === "sequential") {
			let curH = H;
			let curRefs = [...usableRefLabels];
			const stepNotes: string[] = [];
			for (let s = 1; s <= k; s++) {
				const step = await this.runProposeProbeComposeStep(task, {
					stepNo: s,
					curH,
					curRefs,
					usableRefLabels,
					arm,
					scope,
					lib,
					k,
					probes,
					mode,
					taskScoped,
					keepWorkspace,
					editorPromptMode,
					seqRounds,
					notes,
					allEdits,
					allCands,
					st,
				});
				stepNotes.push(`### Step ${s}/${k}\n${step.composeNotes}`);
				const roundRec: (typeof seqRounds)[number] = {
					step: s,
					base: curH,
					cands: step.cands.map((c) => ({ id: c.id, r: c.r, probeLabels: c.probeLabels })),
				};
				if (treesEqual(step.next, curH)) {
					seqRounds.push(roundRec);
					if (adaptiveOn || (s === 1 && !step.cands.length)) break;
					continue;
				}
				let nextLab = step.probe ?? `${arm}seq_${s}`;
				if (!step.probe) {
					const res = await this.executeWithRetry(task, step.next, nextLab, keepWorkspace);
					nextLab = res.label;
					if (!isUsableRun(res.meta)) {
						this.d.log(`[${task.id}] sequential checkpoint ${s} unusable after retry; keeping previous harness`);
						seqRounds.push(roundRec);
						break;
					}
				}
				curH = step.next;
				adoptedProbe = nextLab;
				const cpEntry = { step: s, label: nextLab, harness: curH, notes: step.composeNotes };
				checkpoints.push(cpEntry);
				roundRec.checkpoint = { label: nextLab, harness: curH, notes: step.composeNotes };
				seqRounds.push(roundRec);
				if (!curRefs.includes(nextLab)) curRefs = [...curRefs, nextLab];
			}

			const uniqueSeqPool: Array<{ harness: Tree; runLabel: string; notes: string; isBase: boolean }> = [
				{ harness: H, runLabel: usableRefLabels[0], notes: "KEEP_BASE -> unmodified base harness selected", isBase: true },
			];
			const seenHashes = new Set<string>([treeHash(H)]);
			for (const cp of checkpoints) {
				const h = treeHash(cp.harness);
				if (seenHashes.has(h)) continue;
				seenHashes.add(h);
				uniqueSeqPool.push({ harness: cp.harness, runLabel: cp.label, notes: cp.notes, isBase: false });
			}
			if (uniqueSeqPool.length > 1) {
				st("compose", `anonymized selector choosing among ${uniqueSeqPool.length} deliverables (harness-blind)`);
				const selected = await this.runFinalSelector(task, scope, "select", uniqueSeqPool, H, usableRefLabels[0]);
				notes.select = selected.notes;
				adopted = selected.tree;
				adoptedProbe = selected.probe;
				adoptionRecord = { chosenId: selected.chosenId, chosenLabel: selected.probe, idMap: selected.idMap };
				composeSummaryNotes = `${stepNotes.join("\n\n")}\n\n### Final Selection\n${selected.notes}`.trim();
			} else {
				adopted = curH;
				composeSummaryNotes = stepNotes.join("\n\n");
			}
		} else {
			const step = await this.runProposeProbeComposeStep(task, {
				stepNo: 1,
				curH: H,
				curRefs: usableRefLabels,
				usableRefLabels,
				arm,
				scope,
				lib,
				k,
				probes,
				mode,
				taskScoped,
				keepWorkspace,
				editorPromptMode,
				seqRounds,
				notes,
				allEdits,
				allCands,
				st,
			});
			adopted = step.next;
			adoptedProbe = step.probe;
			composeSummaryNotes = step.composeNotes;
			adoptionRecord = step.adoptionRecord;
		}

		if (!allCands.length) {
			this.d.log(`[${task.id}] every editor kept the base harness; nothing to compose`);
			return { ...base, notes, ...(adaptiveDecision ? { adaptive: adaptiveDecision } : {}) };
		}

		const finalized = await this.finalizeAdoptedHarness(task, {
			H,
			arm,
			scope,
			k,
			keepWorkspace,
			usableRefLabels,
			allCands,
			adopted,
			adoptedProbe,
			composeSummaryNotes,
			adoptionRecord,
			notes,
			st,
		});

		return this.recordAndReflect(task, {
			H,
			scope,
			base,
			lib,
			write: opts.write,
			names,
			usableRefLabels,
			allEdits,
			allCands,
			checkpoints,
			adopted: finalized.adopted,
			finalLabel: finalized.finalLabel,
			composeSummaryNotes: finalized.composeSummaryNotes,
			adoptionRecord: finalized.adoptionRecord,
			notes,
			adaptiveDecision,
			st,
		});
	}

	/**
	 * Best-of-N plain-retry control arm: runs `n` independent base executions with the unmodified
	 * harness and chooses the winning deliverable using the exact same harness-blind Final Selector.
	 */
	async bestOfN(task: Task, n: number, opts: { arm?: string } = {}): Promise<BestOfNResult> {
		const count = Math.max(1, Math.floor(n));
		const tokBefore = this.totalTokens;
		const H = this.d.owned;
		const arm = opts.arm ?? "bon_";
		const scope = join("tasks", task.id, `${arm}bon`);
		const labels = Array.from({ length: count }, (_, i) => `${arm}try${i + 1}`);
		const runs = await Promise.all(labels.map((lab) => this.executeWithRetry(task, H, lab, true)));
		const usable = runs.filter((r) => isUsableRun(r.meta));
		const ref = usable[0] ?? runs[0];
		if (usable.length <= 1) {
			return {
				finalLabel: ref.label,
				finalWorkspaceDir: this.runWorkspaceDir(task, ref.label),
				refLabel: ref.label,
				refMeta: ref.meta,
				finalMeta: ref.meta,
				chosenId: "single",
				notes: "Only one usable attempt; selector skipped.",
				totalTokens: this.totalTokens - tokBefore,
			};
		}
		const pool = usable.map((u, idx) => ({
			harness: H,
			runLabel: u.label,
			notes: `plain retry ${idx + 1}/${usable.length}`,
			isBase: idx === 0,
		}));
		const selected = await this.runFinalSelector(task, scope, "select_bon", pool, H, ref.label);
		return {
			finalLabel: selected.probe,
			finalWorkspaceDir: this.runWorkspaceDir(task, selected.probe),
			refLabel: ref.label,
			refMeta: ref.meta,
			finalMeta: this.readRunMeta(task, selected.probe),
			chosenId: selected.chosenId,
			notes: selected.notes,
			totalTokens: this.totalTokens - tokBefore,
		};
	}

	/**
	 * True Harness² per-task execution (arXiv:2610.14224v1 §2.2 + §2.3):
	 * refines the execution harness FOR this task using inv+dom editors, probes,
	 * composer, and the Experience Library, then returns the winning deliverable
	 * workspace along with updated library state.
	 */
	async solveTask(
		task: Task,
		opts: { library?: Library | null; write?: boolean; arm?: string } = {},
	): Promise<SolveResult> {
		const tokBefore = this.totalTokens;
		const arm = opts.arm ?? "";
		const lib = opts.library === undefined ? this.lib : opts.library;
		const write = opts.write ?? true;
		const summary = await this.trainTask(task, {
			library: lib,
			write,
			arm,
			taskScoped: true,
			keepWorkspace: true,
		});
		const scope = join("tasks", task.id, arm || "train");
		const rec = readJson<{ finalLabel?: string; refLabel?: string }>(join(this.dir, scope, "final_label.json"), {});
		const refLabel = rec.refLabel ?? `${arm}ref1`;
		const finalLabel = rec.finalLabel ?? refLabel;
		return {
			summary,
			finalLabel,
			finalWorkspaceDir: this.runWorkspaceDir(task, finalLabel),
			refLabel,
			refMeta: this.readRunMeta(task, refLabel),
			finalMeta: this.readRunMeta(task, finalLabel),
			adopted: summary.adopted,
			keepBase: !summary.adoptedChanged,
			totalTokens: this.totalTokens - tokBefore,
		};
	}

	/**
	 * Fast zero-probe task-conditioned harness adaptation (Harness² Figure 7):
	 * runs 1 bounded editor call reading THIS task + Experience Library (excluding `task.id`),
	 * adapts matching skills/scripts/rules, then executes the task once.
	 */
	async adaptTask(
		task: Task,
		opts: { library?: Library | null; arm?: string } = {},
	): Promise<AdaptResult> {
		const tokBefore = this.totalTokens;
		const H = this.d.owned;
		const arm = opts.arm ?? "adapt_";
		const lib = opts.library === undefined ? this.lib : opts.library;
		const visible = (lib?.entries() ?? []).filter((x) => x !== task.id);
		let adapted: Tree = H;
		let notes = "KEEP_BASE -> library is empty";
		if (visible.length > 0 && lib) {
			const scope = join("tasks", task.id, `${arm}adapt`);
			const edit = await this.editor(
				scope,
				"adapt",
				prompt("adapt_task"),
				async (ctx) => {
					mkdirp(ctx);
					writeText(join(ctx, "task.md"), task.prompt);
					await task.sourceForEditors(join(ctx, "source"));
					lib.exportTo(join(ctx, "library"), {
						exclude: [task.id],
						query: `${task.title}\n${task.prompt}`,
						maxEntries: this.d.config.libraryMaxExport ?? 8,
						maxChars: this.d.config.libraryMaxChars,
					});
				},
				H,
				task.hiddenMarkers,
				undefined,
				{ hiddenPaths: task.hiddenPaths, allowWorkspaceFacts: true, commonPrompt: "none" },
			);
			adapted = edit.tree;
			notes = edit.notes;
		}
		const finalLabel = `${arm}run1`;
		const finalMeta = await this.execute(task, adapted, finalLabel, { keepWorkspace: true });
		return {
			adapted,
			notes,
			finalLabel,
			finalWorkspaceDir: this.runWorkspaceDir(task, finalLabel),
			finalMeta,
			keepBase: treesEqual(adapted, H),
			totalTokens: this.totalTokens - tokBefore,
		};
	}

	private async reflect(
		task: Task,
		cands: Array<{ id: string; r: EditResult; probe: string; probeLabels?: string[]; base?: Tree }>,
		composeNotes: string,
		adopted: Tree,
		finalLabel: string,
		lib: Library | null,
		used: UsedEntry[],
		primaryRefLabel = "ref1",
		checkpoints: Array<{ step: number; label: string; harness: Tree }> = [],
		adoptionRecord?: AdoptionRecord,
	): Promise<{ experience: string | null; revisions: Record<string, string>; edits: ReflectEditRow[] }> {
		const od = join(this.dir, "tasks", task.id, "edits", "reflect");
		const resPath = join(od, "result.json");
		if (existsSync(resPath)) {
			const cached = readJson<{ experience: string | null; revisions: Record<string, string>; edits?: ReflectEditRow[] }>(resPath, { experience: null, revisions: {}, edits: [] });
			return { experience: cached.experience, revisions: cached.revisions, edits: cached.edits ?? [] };
		}
		this.checkAbort();
		this.checkBudget();
		const H = this.d.owned;
		return this.slot(this.d.improver).with(async () => {
			this.checkAbort();
			this.checkBudget();
			const wd = join(this.dir, "scratch", task.id, "reflect");
			rmrf(wd);
			const ws = join(wd, "ws");
			const rec = join(ws, "context", "record");
			writeText(join(rec, "task.md"), task.prompt);
			if (task.original) writeText(join(rec, "reference", "original-session.md"), formatRolloutForEditor(task.original, "original-session"));
			const ref = this.view(task, primaryRefLabel);
			writeText(join(rec, "reference", `${primaryRefLabel}.rollout.md`), formatRolloutForEditor(ref.trajectory, primaryRefLabel));
			writeText(join(rec, "reference", `${primaryRefLabel}.deliverable.diff`), ref.deliverable);
			this.writeRolloutDigest(task, join(rec, "reference", `${primaryRefLabel}.digest.md`), primaryRefLabel, `${primaryRefLabel}.rollout.md`);
			for (const c of cands) {
				const labels = c.probeLabels?.length ? c.probeLabels : [c.probe];
				const cd = join(rec, "candidates", c.id);
				writeTree(c.r.tree, join(cd, "harness"));
				writeText(join(cd, "diff.patch"), treeDiff(c.base ?? H, c.r.tree) || "(no change)");
				writeText(join(cd, "notes.md"), c.r.notes);
				this.writePoolRollouts(task, cd, labels);
			}
			for (const cp of checkpoints) {
				const cpd = join(rec, "checkpoints", `step_${cp.step}`);
				const v = this.view(task, cp.label);
				writeTree(cp.harness, join(cpd, "harness"));
				writeText(join(cpd, "diff.patch"), treeDiff(H, cp.harness) || "(no change)");
				writeText(join(cpd, "rollout.md"), formatRolloutForEditor(v.trajectory, cp.label));
				writeText(join(cpd, "deliverable.diff"), v.deliverable);
			}
			writeText(join(rec, "compose", "compose1.notes.md"), composeNotes);
			if (adoptionRecord) {
				writeJson(join(rec, "adoption.json"), {
					chosen_label: adoptionRecord.chosenLabel,
					chosen_id: adoptionRecord.chosenId,
					candidate_ids: adoptionRecord.idMap,
				});
			}
			const fin = this.view(task, finalLabel);
			writeTree(adopted, join(rec, "adopted", "harness"));
			writeText(join(rec, "adopted", "diff.patch"), treeDiff(H, adopted) || "(no change: the starting harness was kept)");
			writeText(join(rec, "adopted", "rollout.md"), formatRolloutForEditor(fin.trajectory, finalLabel));
			writeText(join(rec, "adopted", "deliverable.diff"), fin.deliverable);
			this.writeRolloutDigest(task, join(rec, "adopted", "digest.md"), finalLabel, "rollout.md");
			writeText(join(ws, "context", "library", "INDEX.md"), lib ? lib.indexText([task.id]) : "# Library index\n\n(empty)\n");
			const libEditsMd = lib ? lib.editsText([task.id]) : "";
			if (libEditsMd) writeText(join(ws, "context", "library", "EDITS.md"), libEditsMd);
			// Entries this task reused in candidates OR had auto-injected in its original interactive session:
			// editable copies the reflector may revise or retire based on direct bare-vs-injected contrast.
			const before: Record<string, string> = {};
			const injectedInSession = new Set((task.sessionInjected ?? []).filter((e) => lib?.entries().includes(e) && e !== task.id));
			const usedByEntry = new Map(used.map((u) => [u.entry, u]));
			const inspectEntries = [...new Set([...used.map((u) => u.entry), ...injectedInSession])];
			for (const entry of inspectEntries) {
				const u = usedByEntry.get(entry);
				const d = join(ws, "context", "library_used", entry);
				before[entry] = lib!.experience(entry);
				writeText(join(d, "EXPERIENCE.md"), before[entry]);
				writeTree(lib!.harness(entry), join(d, "harness"));
				writeJson(join(d, "this_task_use.json"), {
					injected_in_original_session: injectedInSession.has(entry),
					cited_by_an_editor: u?.cited ?? false,
					share_of_a_candidate_taken_from_it: u?.containment ?? 0,
					survived_into_adopted_harness: u?.kept ?? false,
					history: lib!.stats(entry).uses,
					live_history: lib!.stats(entry).liveUses ?? [],
				});
			}
			this.assertNoLeak(ws, task.hiddenMarkers);
			const editorThinking = this.d.config.editorThinkingLevel;
			makeEditorAgent(join(wd, "agent"), this.d.paths.agentDir, this.d.improver, this.route(`${task.id}.reflect`), editorThinking);
			const sandboxed = await this.resolveSandbox();
			const auth = join(this.d.paths.agentDir, "auth.json");
			mkdirp(od);
			this.d.log(`[${task.id}] reflector: working`);
			const runReflectPi = (evName: string, extraPrompt = "") =>
				runPi({
					agentDir: join(wd, "agent"),
					...(sandboxed ? { sandbox: { writable: [wd, auth], hidden: this.sandboxHidden(task.hiddenPaths), roBind: this.d.roBindPaths, network: true } } : {}),
					cwd: ws,
					prompt: extraPrompt ? `${prompt("reflect")}\n\n${extraPrompt}` : prompt("reflect"),
					model: this.d.improver,
					thinking: editorThinking,
					eventsPath: join(od, evName),
					timeoutSec: this.d.config.editorTimeoutSec,
					maxTurns: this.reflectTurnCap(inspectEntries.length),
					wrapUpSteer:
						"You are nearly out of turns or token budget. Stop reading rollouts, write EXPERIENCE.md (and any library_used/ revisions) now, and prepare your final <edits>...</edits> reply.",
					finalTurnSteer:
						"FINAL TURN: do NOT call any tools. Reply directly in plain text with your <edits>...</edits> block now (or NO_EXPERIENCE if nothing is supported).",
					maxTotalTokens: this.reflectTokenCap(inspectEntries.length),
					flags: editorFlagsFor(piCommand(this.d.config.piCommand)),
					loopGuard: this.d.config.editorLoopGuard !== false,
					signal: this.jobSignal,
					command: this.d.config.piCommand,
				});
			let r = await runReflectPi("events.jsonl");
			const f = join(ws, "EXPERIENCE.md");
			let experience = existsSync(f) && readFileSync(f, "utf8").trim() ? readFileSync(f, "utf8") : null;
			let edits = parseReflectEdits(r.final, { surfaceOnly: true });
			const missingRequiredEdits = cands.length > 0 && edits.length === 0;
			const printedInlineExp = experience === null && /^##\s*Domain\b/im.test(r.final) && /^##\s*Lessons\b/im.test(r.final);
			if (
				!r.budgetExceeded &&
				r.rc !== "timeout" &&
				(printedInlineExp ||
					(experience === null &&
						edits.length === 0 &&
						(missingRequiredEdits || r.toolCalls === 0 || RAW_TOOL_LEAK.test(r.final) || RAW_TOOL_LEAK.test(r.trajectory.slice(-800)) || !r.final.trim())))
			) {
				this.d.log(`[${task.id}] reflector ${printedInlineExp ? "printed EXPERIENCE.md inline instead of writing file" : "returned 0 edit rows or glitched"}; retrying once`);
				const retryHint = printedInlineExp
					? "## Retry notice\nYou printed `EXPERIENCE.md` inside your final text reply instead of writing it to disk. Use the `write` tool to create `./EXPERIENCE.md` (describing HARNESS components, never repo source files), and emit `<edits>...</edits>` ONLY for harness files in `context/record/candidates/*/harness/`."
					: "## Retry notice\nYour previous reply produced 0 parsed `<edits>` rows for harness files. Inspect `context/record/adopted/diff.patch`, `context/record/compose/compose1.notes.md`, `context/record/candidates/*/diff.patch`, and targeted slices of the rollouts, then emit one 5-line `<edits>` entry (`component:`, `candidates:`, `change:`, `observed:`, `verdict:`) for each changed HARNESS file (e.g. `APPEND_SYSTEM.md`, `TOOL_GUIDANCE.md`, `skills/<name>/SKILL.md` — never task repo files), plus write `./EXPERIENCE.md` via the `write` tool if rollout contrasts support a lesson (or `NO_EXPERIENCE` after `</edits>`).";
				const r2 = await runReflectPi("events_retry.jsonl", retryHint);
				r = { ...r2, cost: r.cost + r2.cost, totalTokens: r.totalTokens + r2.totalTokens };
				experience = existsSync(f) && readFileSync(f, "utf8").trim() ? readFileSync(f, "utf8") : null;
				edits = parseReflectEdits(r.final, { surfaceOnly: true });
			}
			const revisions: Record<string, string> = {};
			for (const entry of inspectEntries) {
				const p = join(ws, "context", "library_used", entry, "EXPERIENCE.md");
				const text = existsSync(p) ? readFileSync(p, "utf8") : "";
				// A revision must still be an experience note (or a retirement), not a wipe.
				if (text.trim() && text !== before[entry] && (/^##\s*Lessons/im.test(text) || retiredReason(text))) revisions[entry] = text;
			}
			writeText(join(od, "trajectory.md"), r.trajectory);
			writeJson(resPath, { experience, revisions, edits, cost: r.cost, totalTokens: r.totalTokens, final: r.final, ...(r.budgetExceeded ? { budgetExceeded: r.budgetExceeded } : {}) });
			if (r.budgetExceeded || r.rc === "timeout") {
				this.d.log(`[${task.id}] reflector stopped early (${r.budgetExceeded ?? r.rc})`);
			}
			this.editorCost += r.cost;
			this.editorTokens += r.totalTokens;
			rmrf(wd);
			this.ledger({ stage: "reflect", task: task.id, cost: r.cost, totalTokens: r.totalTokens, experience: !!experience, revised: Object.keys(revisions), editsCount: edits.length });
			this.d.log(`[${task.id}] reflector: ${experience ? "new entry" : "no new entry"}${Object.keys(revisions).length ? `, revised ${Object.keys(revisions).length}` : ""}${edits.length ? `, ${edits.length} edit row(s)` : ""}`);
			return { experience, revisions, edits };
		});
	}

	// ------------------------------------------------------------ one installable overlay

	async consolidate(): Promise<EditResult> {
		this.d.stage?.("merge", "merging the lessons into one change for your pi");
		const entries = this.lib.entries();
		if (!entries.length) {
			return { tree: this.d.owned, notes: "KEEP_BASE -> the library has no supported lessons yet", cost: 0, validator: [], fellBack: false };
		}
		return this.editor(
			"consolidate",
			"consolidate",
			prompt("consolidate"),
			async (ctx) => {
				mkdirp(ctx);
				this.lib.exportTo(join(ctx, "library"));
			},
			this.d.owned,
			[],
			(notes, tree) => (treesEqual(tree, this.d.owned) ? [] : checkConsolidateNotes(notes, entries)),
		);
	}

	/** Changed files in the real config since `before` (sessions and our own state excluded). */
	configChanges(before: Record<string, string>): string[] {
		const after = configHash(this.d.paths.agentDir);
		return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort();
	}
}

const VERBS = new Set(["kept", "merged", "generalized", "dropped"]);
const HEDGE = /\b(plausible|untested|unsupported|unverified|speculative|without (?:a |any )?(?:rollout )?contrast|no (?:rollout )?contrast|not (?:yet )?(?:tested|exercised|observed))\b/i;

/**
 * A hedge counts against a kept line only when it describes the component (the field
 * between the first and second arrows). Evidence legitimately mentions material that was
 * not installed ("replaced the unsupported caveat", "t3/ **Unsupported** lists ...",
 * "inert (no contrast) here"), and scanning prose rejected correct consolidations and
 * silently fell back to the old harness in job11 and job12.
 */
function keptHedge(line: string): string | null {
	const parts = line.split(/\s*->\s*/);
	const component = parts.length >= 3 ? parts[1] : line;
	const h = HEDGE.exec(component);
	return h ? h[0] : null;
}

/** Parse the anonymized selector's output (Paper App. H ````choice\n<id>\n```` or legacy `SELECT <id>` / `KEEP_BASE`). */
export function parseSelection(notes: string, candidates: Record<string, Tree>, base: Tree): { chosen: string; tree: Tree } {
	// Paper Appendix H fenced ```choice block (checked first).
	const block = /```choice\s*\n\s*([A-Za-z0-9_-]+)/i.exec(notes);
	if (block) {
		const id = block[1].trim();
		if (/^KEEP_BASE$/i.test(id)) return { chosen: "KEEP_BASE", tree: base };
		if (id in candidates) return { chosen: id, tree: candidates[id] };
	}
	for (const raw of notes.split("\n")) {
		const line = raw.replace(/^[\s>*`-]+/, "").trim();
		if (/^KEEP_BASE\b/i.test(line)) return { chosen: "KEEP_BASE", tree: base };
		const m = /^SELECT\s+([A-Za-z0-9_-]+)/i.exec(line);
		if (m && m[1] in candidates) return { chosen: m[1], tree: candidates[m[1]] };
	}
	return { chosen: "KEEP_BASE", tree: base };
}

/**
 * Evidence gate for the consolidator: every component that survives must cite the library
 * entry whose rollout contrast supports it, and must not be hedged as unsupported.
 */
export function checkConsolidateNotes(notes: string, entries: string[]): string[] {
	const errs: string[] = [];
	const lines = notes.split("\n").map((l) => l.replace(/^[\s>*`-]+/, "").trim()).filter((l) => /^[A-Za-z_]+\s*->/.test(l));
	if (!lines.length) return ["<notes> has no decision lines (`kept|merged|generalized|dropped -> <component> -> <evidence>`)"];
	for (const l of lines) {
		const verb = l.split(/\s*->/)[0].toLowerCase();
		if (verb === "keep_base") continue;
		if (!VERBS.has(verb)) {
			errs.push(`notes: unknown decision \`${verb}\` in "${l.slice(0, 120)}"; use kept, merged, generalized or dropped`);
			continue;
		}
		if (verb === "dropped") continue;
		if (!entries.some((e) => l.includes(e)))
			errs.push(`notes: "${l.slice(0, 120)}" cites no library entry (${entries.join(", ")}); drop the component or cite the entry whose rollout contrast supports it`);
		const h = keptHedge(l);
		if (h) errs.push(`notes: "${l.slice(0, 120)}" keeps a component described as "${h}"; unsupported components must be dropped`);
	}
	return errs;
}
