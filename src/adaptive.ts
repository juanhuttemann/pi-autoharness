import type { RunMeta } from "./engine.ts";

/**
 * Adaptive recursion budget policy (Harness² Appendix F & G).
 *
 * Allocates exploration depth dynamically using ONLY observable reference-run execution
 * telemetry (never grader verdicts or scores):
 *   1. Failure/pressure signals (budget cutoffs, empty deliverable, repeated tool errors,
 *      or high turn/output pressure) escalate recursion depth (`k = 1 -> maxK`, parallel).
 *   2. Ultra-clean, fast, zero-error runs with a non-empty deliverable fast-exit (`k = 0`),
 *      skipping unnecessary editor/probe cycles on already-saturated tasks.
 *   3. Moderate runs stay at the configured standard budget (`k = baseK`).
 */

export interface AdaptiveSignal {
	meta: RunMeta;
	deliverableEmpty: boolean;
	maxTurns?: number;
	maxOutputTokens?: number;
}

export interface AdaptivePolicy {
	/** Base recursionK requested by user/config (default 1). */
	baseK: number;
	/** Base probes requested by user/config (default 1). */
	baseProbes: number;
	/** Max k to escalate to on failure/pressure signals (default 2). */
	maxK: number;
	/** Max probes to escalate to on failure/pressure signals (default 1). */
	maxProbes: number;
	/** Fast-exit ceiling on reference turns (default 5). */
	fastExitMaxTurns: number;
	/** Minimum tool calls required before allowing fast-exit (prevents premature 2-call stops; default 3). */
	fastExitMinToolCalls: number;
	/** Fast-exit ceiling on reference outputTokens as a fraction of workerMaxOutputTokens (default 0.35). */
	fastExitMaxOutputFrac: number;
	/** Tool-error count triggering automatic escalation (default 3). */
	escalateMinErrors: number;
}

export interface AdaptiveDecision {
	action: "fast_exit" | "standard" | "escalate";
	effectiveK: number;
	effectiveProbes: number;
	effectiveMode: "parallel" | "sequential";
	reasons: string[];
}

export const DEFAULT_ADAPTIVE_POLICY: Omit<AdaptivePolicy, "baseK" | "baseProbes"> = {
	maxK: 2,
	maxProbes: 1,
	fastExitMaxTurns: 5,
	fastExitMinToolCalls: 3,
	fastExitMaxOutputFrac: 0.35,
	escalateMinErrors: 3,
};

export function isDeliverableEmpty(deliverable: string): boolean {
	const t = deliverable.trim();
	return !t || t === "(no changes)";
}

export function decideAdaptiveBudget(
	signal: AdaptiveSignal,
	policy: AdaptivePolicy,
	baseMode: "parallel" | "sequential",
): AdaptiveDecision {
	const { meta, deliverableEmpty, maxTurns, maxOutputTokens } = signal;
	const turns = meta.turns ?? 0;
	const escalateReasons: string[] = [];

	// 1. Safety-first: check failure / budget-pressure signals BEFORE considering fast_exit.
	if (meta.budgetExceeded) {
		escalateReasons.push(`budgetExceeded (${meta.budgetExceeded})`);
	}
	if (deliverableEmpty) {
		escalateReasons.push("empty deliverable");
	}
	if ((meta.extensionErrors?.length ?? 0) > 0) {
		escalateReasons.push(`extension errors (${meta.extensionErrors!.length})`);
	}
	if (meta.toolErrors >= policy.escalateMinErrors) {
		escalateReasons.push(`high tool errors (${meta.toolErrors})`);
	} else if (meta.toolErrors >= 2 && turns >= 10) {
		escalateReasons.push(`sustained tool errors (${meta.toolErrors} in ${turns}t)`);
	}
	if (maxTurns && turns >= Math.ceil(maxTurns * 0.75)) {
		escalateReasons.push(`high turn pressure (${turns}/${maxTurns})`);
	}
	if (maxOutputTokens && meta.outputTokens >= Math.ceil(maxOutputTokens * 0.75)) {
		escalateReasons.push(`high output pressure (${meta.outputTokens}/${maxOutputTokens})`);
	}

	if (escalateReasons.length > 0) {
		const effectiveK = Math.max(policy.baseK, policy.maxK);
		const effectiveProbes = Math.max(policy.baseProbes, policy.maxProbes);
		const didEscalate = effectiveK > policy.baseK || effectiveProbes > policy.baseProbes;
		// M5 proved parallel k=2 is faster and ~28% cheaper than sequential k=2 when escalating.
		const effectiveMode = effectiveK > policy.baseK ? "parallel" : baseMode;
		return {
			action: didEscalate ? "escalate" : "standard",
			effectiveK,
			effectiveProbes,
			effectiveMode,
			reasons: escalateReasons,
		};
	}

	// 2. Fast-path early exit on ultra-clean, zero-error, verified non-empty reference runs.
	// Require `toolCalls >= fastExitMinToolCalls` and at least one shell check (`bash`/`powershell`)
	// so premature 2-call stops that skipped verification do not fast-exit.
	const underOutputCap =
		!maxOutputTokens || meta.outputTokens <= Math.floor(maxOutputTokens * policy.fastExitMaxOutputFrac);
	const ranShellCheck = (meta.tools.bash ?? 0) + (meta.tools.powershell ?? 0) > 0;
	const cleanFast =
		meta.rc === 0 &&
		meta.toolErrors === 0 &&
		!meta.budgetExceeded &&
		!(meta.extensionErrors?.length) &&
		!deliverableEmpty &&
		turns > 0 &&
		turns <= policy.fastExitMaxTurns &&
		meta.toolCalls >= policy.fastExitMinToolCalls &&
		ranShellCheck &&
		underOutputCap;

	if (cleanFast) {
		return {
			action: "fast_exit",
			effectiveK: 0,
			effectiveProbes: 1,
			effectiveMode: baseMode,
			reasons: [`clean fast reference (${turns}t, ${meta.toolCalls} calls, 0 errors, non-empty deliverable)`],
		};
	}

	// 3. Moderate run: use standard configured budget.
	return {
		action: "standard",
		effectiveK: policy.baseK,
		effectiveProbes: policy.baseProbes,
		effectiveMode: baseMode,
		reasons: [`moderate reference (${turns}t, ${meta.toolCalls} calls, ${meta.toolErrors} errors)`],
	};
}
