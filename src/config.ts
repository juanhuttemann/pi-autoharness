import { cpSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LEGACY_STATE_DIR_NAME, STATE_DIR_NAME } from "./agentdir.ts";
import type { Tree } from "./tree.ts";
import { readJson, writeJson } from "./util.ts";

export interface Config {
	/** The model being improved (provider/model). Default: the session's current model. */
	worker?: string;
	/** The model that edits the harness (provider/model). Asked for on first use. */
	improver?: string;
	/** Max in-flight model requests per provider. Asked for on first use of each provider. */
	concurrency: Record<string, number>;
	workerTimeoutSec: number;
	editorTimeoutSec: number;
	/** Optional deterministic turn cap per worker run (enforced live over RPC). */
	workerMaxTurns?: number;
	/** Optional deterministic output-token cap per worker run (enforced live over RPC). */
	workerMaxOutputTokens?: number;
	/** Optional turn cap per editor session (defaults to EDITOR_MAX_TURNS, scaled up for k > 1). */
	editorMaxTurns?: number;
	/** Optional total token cap per editor session (defaults to EDITOR_MAX_TOKENS). */
	editorMaxTokens?: number;
	/** Optional turn cap for the reflector session (defaults to dynamic plan from reused entries). */
	reflectMaxTurns?: number;
	/** Optional total token cap for the reflector session (defaults to dynamic plan from reused entries). */
	reflectMaxTokens?: number;
	/** Optional total token budget across all worker+editor runs in one /learn job. */
	learnMaxTokens?: number;
	/** Optional USD spend ceiling across all worker+editor runs in one /learn job (default 5; 0 disables). */
	learnMaxUsd?: number;
	/** Optional wall-clock ceiling in minutes for one /learn job (default 60; 0 disables; guards $0/local models). */
	learnMaxMinutes?: number;
	/** Hard cap on the always-on text (sent with every request). */
	alwaysOnMax: number;
	/** Runs per arm on each --verify task. */
	verifyRuns: number;
	/** Command used to start pi (default: the running pi). */
	piCommand?: string[];
	/** Run workers and editors with writes outside the run folder discarded (default: on). */
	sandbox?: boolean;
	/** Explicitly opt in to running without bubblewrap sandboxing when unavailable (default: false). */
	allowUnsandboxed?: boolean;
	/** Task-level recursion budget k (Harness² §2.2; default 1). */
	recursionK?: number;
	/** Recursion scaling mode when k > 1: parallel (with anonymized selector) or sequential. */
	recursionMode?: "parallel" | "sequential";
	/** Probe runs per reference/candidate (Paper App. E.6 variance mitigation; default 1). */
	probes?: number;
	/** Enable live RPC repeat-call steering/abort in editor sessions (default: true). */
	editorLoopGuard?: boolean;
	/** Thinking level for editor/reflector sessions (default: "low" to prevent thinking starvation). */
	editorThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Opt-in: allow editors to author Pi extensions (`extensions/*.ts` + `.check.json`) and mount Pi docs/patterns. */
	enableExtensions?: boolean;
	/**
	 * Harness-blind Final Selection guard at k=1 (Paper §2.2.2 & App. E.6):
	 * - "novel" (default): blindly compare `[ref1, final1]` when a novel merged harness survives F10
	 * - "always": blindly compare `[ref1, finalLabel]` whenever k=1 adopts any non-base harness
	 * - "off": skip blind selection at k=1 (rely on F10 mechanical fallback only)
	 */
	finalSelectAtK1?: "off" | "novel" | "always";
	/**
	 * Adaptive recursion budget (Harness² Appendix F & G; default false):
	 * fast-exits ultra-clean low-turn zero-error reference runs and escalates struggling runs
	 * (budget cutoffs, empty deliverables, repeated errors) up to `adaptiveMaxK`.
	 */
	adaptiveBudget?: boolean;
	/** Max recursion k when `adaptiveBudget` escalates a struggling run (default 2). */
	adaptiveMaxK?: number;
	/** Max probes when `adaptiveBudget` escalates a struggling run (default 1). */
	adaptiveMaxProbes?: number;
	/** Max turns for `adaptiveBudget` clean-reference fast-exit (default 5). */
	adaptiveFastExitMaxTurns?: number;
	/** Max full library entries exported into editor context (INDEX.md still lists all; default 8). */
	libraryMaxExport?: number;
	/** Hard character budget across exported library entries in editor context (omits whole entries cleanly; default 24000). */
	libraryMaxChars?: number;
	/** Hard character budget for each structured rollout digest written into editor context (default 3000). */
	digestMaxChars?: number;
	/** Auto-run evidence-driven library pruning & consolidation once active entries exceed `libraryMaxExport` (default true). */
	libraryAutoUpkeep?: boolean;
	/** Automatically retrieve matching Experience Library entries on normal Pi prompts via before_agent_start (default true). */
	autoRetrieve?: boolean;
	/** Max library entries injected on a matching Pi prompt (default 2). */
	autoRetrieveMax?: number;
	/** Minimum lexical TF-IDF relevance score required to inject an entry on a Pi prompt (default 1.8). */
	autoRetrieveMinScore?: number;
	/** Character cap on the injected prompt guidance section (default 4000). */
	autoRetrieveMaxChars?: number;
	/** Surface a one-shot zero-cost hint when a live turn hits repeated tool friction (default true). */
	frictionHints?: boolean;
}

export const DEFAULTS: Config = {
	concurrency: {},
	workerTimeoutSec: 900,
	editorTimeoutSec: 1200,
	learnMaxUsd: 5,
	learnMaxMinutes: 60,
	alwaysOnMax: 4000,
	verifyRuns: 5,
	allowUnsandboxed: false,
	recursionK: 1,
	recursionMode: "parallel",
	probes: 1,
	editorLoopGuard: true,
	editorThinkingLevel: "low",
	enableExtensions: false,
	finalSelectAtK1: "novel",
	adaptiveBudget: false,
	adaptiveMaxK: 2,
	adaptiveMaxProbes: 1,
	adaptiveFastExitMaxTurns: 5,
	libraryMaxExport: 8,
	libraryMaxChars: 24_000,
	digestMaxChars: 3_000,
	libraryAutoUpkeep: true,
	autoRetrieve: true,
	autoRetrieveMax: 2,
	autoRetrieveMinScore: 1.8,
	autoRetrieveMaxChars: 4000,
	frictionHints: true,
};

export interface Paths {
	agentDir: string;
	state: string; // small, durable: config, library, installed overlay, backups, reports
	work: string; // big, disposable: run folders, config copies
}

export function paths(agentDir: string): Paths {
	const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
	return { agentDir, state: join(agentDir, STATE_DIR_NAME), work: join(cache, "pi-autoharness") };
}

/** Copy legacy ~/.pi/agent/pi-autotune state once when pi-autoharness state does not exist yet. */
export function migrateLegacyStateDir(p: Paths): boolean {
	if (existsSync(p.state)) return false;
	const legacy = join(p.agentDir, LEGACY_STATE_DIR_NAME);
	if (!existsSync(legacy)) return false;
	cpSync(legacy, p.state, { recursive: true });
	return true;
}

export function loadConfig(p: Paths): Config {
	return { ...DEFAULTS, ...readJson<Partial<Config>>(join(p.state, "config.json"), {}) };
}

export function saveConfig(p: Paths, c: Config): void {
	writeJson(join(p.state, "config.json"), c);
}

/** What /learn applied last time (the part of the harness it owns and may replace). */
export interface Installed {
	overlay: Tree;
	installedAt: string;
	job: string;
	backup: string;
}

export function loadInstalled(p: Paths): Installed | null {
	return readJson<Installed | null>(join(p.state, "installed.json"), null);
}
