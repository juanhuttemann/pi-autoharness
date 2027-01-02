import { spawn } from "node:child_process";
import { copyFileSync, createWriteStream, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { detectStreamRepetition, parseEvents, type RunStats } from "./events.ts";
import { LoopGuard, type LoopGuardOpts } from "./loopguard.ts";
import { stripThinkingSuffix } from "./pick.ts";
import { isOmpCommand } from "./runtime.ts";
import { type SandboxOpts, sandboxArgs } from "./sandbox.ts";
import { killTree, mkdirp, rmrf, runProc, writeText } from "./util.ts";

/**
 * How to start pi again from inside pi. Upstream pi runs as `node .../cli.js`; compiled
 * builds are a single executable. `override` is a configured command, e.g. ["pi"].
 */
export function piCommand(override?: string[]): string[] {
	if (override?.length) return override;
	const exe = process.execPath;
	const script = process.argv[1];
	if (/^(node|bun|deno)(\.exe)?$/i.test(basename(exe)) && script && !script.startsWith("/$bunfs")) return [exe, script];
	return [exe];
}

export const CHILD_ENV = "AUTOHARNESS_CHILD";

export interface PiRun {
	agentDir: string;
	cwd: string;
	prompt: string;
	/**
	 * When provided with more than 1 turn, runPi uses Pi's RPC mode (`--mode rpc`) to replay
	 * each user message sequentially (`prompt` -> wait `agent_settled` -> next turn) instead of
	 * flattening the whole conversation into one prompt.
	 */
	turns?: string[];
	/**
	 * Optional RPC session branching (`get_fork_messages` -> `fork` at 1-indexed `fromTurn`):
	 * copies `sessionFile` into a scratch dir (original untouched), forks right before `fromTurn`,
	 * and replays `turns.slice(fromTurn - 1)` from that branch point.
	 */
	forkSession?: { sessionFile: string; fromTurn: number };
	model: string; // provider/model
	/** Optional Pi thinking level override (`--thinking <level>`). */
	thinking?: string;
	eventsPath: string;
	timeoutSec: number;
	flags?: string[];
	signal?: AbortSignal;
	command?: string[];
	/** Discard writes outside these paths. */
	sandbox?: SandboxOpts;
	/**
	 * When set, runPi drives Pi in RPC mode and watches tool calls in real time, sending
	 * `steer` / `abort` commands if the model enters a degenerate repetition loop (M2).
	 */
	loopGuard?: boolean | LoopGuardOpts;
	/** Optional live cap on assistant turns (enforced over RPC). */
	maxTurns?: number;
	/** Optional soft steer message injected before `maxTurns` or `maxTotalTokens` exhaustion so sessions wrap up instead of aborting mid-read. */
	wrapUpSteer?: string;
	/** Optional final-turn steer injected 1 turn before `maxTurns` or `maxTotalTokens` exhaustion instructing the model not to call tools and emit its final text. */
	finalTurnSteer?: string;
	/** Optional live cap on cumulative assistant output tokens (enforced over RPC). */
	maxOutputTokens?: number;
	/** Optional live cap on cumulative total tokens (enforced over RPC). */
	maxTotalTokens?: number;
}

export interface PiResult extends RunStats {
	rc: number | "timeout" | null;
	secs: number;
	stderrTail: string;
	/** Live loop-breaker interventions during RPC runs, if any. */
	loopInterventions?: string[];
	/** Set when the run was stopped early by maxTurns, maxOutputTokens, or maxTotalTokens. */
	budgetExceeded?: string;
	/** For multi-turn RPC replays, how many user prompts were actually sent vs scheduled. */
	userPromptsSent?: number;
	userPromptsTotal?: number;
}

function buildEnv(agentDir: string, sandboxed = false): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("PI_")) env[k] = v;
	env.PI_CODING_AGENT_DIR = agentDir;
	env.PI_SKIP_VERSION_CHECK = "1";
	env[CHILD_ENV] = "1"; // pi-autoharness stays inert inside the pi processes it starts
	if (sandboxed) {
		if (process.platform === "darwin") {
			// Under macOS Seatbelt, `/tmp` is host-shared and kept read-only; place TMPDIR and
			// XDG_CACHE_HOME inside the run's writable scratch parent (`dirname(agentDir)`).
			const scratchTmp = mkdirp(join(dirname(agentDir), ".tmp"));
			env.TMPDIR = scratchTmp;
			env.XDG_CACHE_HOME = mkdirp(join(scratchTmp, "cache"));
		} else {
			// Inside bwrap, `/tmp` is always a writable tmpfs while a host-overridden XDG_CACHE_HOME
			// or TMPDIR (e.g. under /var/tmp) may sit on a read-only mount and break go/cargo/pip builds.
			env.TMPDIR = "/tmp";
			env.XDG_CACHE_HOME = "/tmp/.cache";
		}
	}
	return env;
}

export function splitModel(model: string): [string, string] {
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1) throw new Error(`invalid model id "${model}": expected "provider/model"`);
	return [model.slice(0, slash), stripThinkingSuffix(model.slice(slash + 1))];
}

export async function runPi(r: PiRun): Promise<PiResult> {
	const multiTurn = !!r.turns && r.turns.length > 1;
	const hasBudget = !!(r.maxTurns || r.maxOutputTokens || r.maxTotalTokens);
	if (multiTurn || r.forkSession || r.loopGuard || hasBudget) return runPiRpc(r);
	const env = buildEnv(r.agentDir, Boolean(r.sandbox));
	const [cmd, ...pre] = piCommand(r.command);
	const [provider, id] = splitModel(r.model);
	const isOmp = isOmpCommand([cmd, ...pre]);
	const args = isOmp
		? [
				...pre,
				"--mode",
				"json",
				"--no-session",
				"--no-title",
				...(r.flags ?? []),
				"--model",
				`${provider}/${id}`,
				...(r.thinking ? ["--thinking", r.thinking] : []),
				"-p",
				"--",
				r.prompt,
			]
		: [
				...pre,
				"--mode",
				"json",
				"--no-session",
				...(r.flags ?? []),
				"--provider",
				provider,
				"--model",
				id,
				...(r.thinking ? ["--thinking", r.thinking] : []),
				"--",
				r.prompt,
			];
	const out = createWriteStream(r.eventsPath);
	// Watch the event stream, not just process liveness: once pi reports agent_settled (or
	// agent_end) its work is done, but the process can linger — a keep-alive connection, a
	// child holding the pipe. runProc kills it after a short grace period; the events are
	// already on disk and parseEvents reads exactly those.
	const streamAbort = new AbortController();
	const onParentAbort = () => streamAbort.abort();
	if (r.signal?.aborted) streamAbort.abort();
	else r.signal?.addEventListener("abort", onParentAbort, { once: true });
	let lineBuf = "";
	let thinkTail = "";
	let textTail = "";
	let sinceCheck = 0;
	let streamLoopExceeded: string | undefined;
	const watchChunk = (chunk: Buffer) => {
		out.write(chunk);
		if (streamLoopExceeded) return;
		lineBuf += chunk.toString("utf8");
		let nl: number;
		while ((nl = lineBuf.indexOf("\n")) >= 0) {
			const line = lineBuf.slice(0, nl).trim();
			lineBuf = lineBuf.slice(nl + 1);
			if (!line) continue;
			if (line.includes('"message_start"') || line.includes('"message_end"')) {
				thinkTail = "";
				textTail = "";
				sinceCheck = 0;
				continue;
			}
			if (!line.includes('"message_update"')) continue;
			let ev: { assistantMessageEvent?: { type?: string; delta?: string } };
			try {
				ev = JSON.parse(line);
			} catch {
				continue;
			}
			const d = ev.assistantMessageEvent?.delta;
			const t = ev.assistantMessageEvent?.type;
			if (typeof d !== "string" || (t !== "thinking_delta" && t !== "text_delta")) continue;
			if (t === "thinking_delta") thinkTail = (thinkTail + d).slice(-8_192);
			else textTail = (textTail + d).slice(-8_192);
			sinceCheck += d.length;
			if (sinceCheck >= 1_024) {
				sinceCheck = 0;
				const rep = detectStreamRepetition(t === "thinking_delta" ? thinkTail : textTail);
				if (rep) {
					const kind = t === "thinking_delta" ? "thinking" : "text";
					streamLoopExceeded = `streamRepetitionLoop (${kind}: ${JSON.stringify(rep.pattern.slice(0, 60))} ×${rep.repeats}+)`;
					streamAbort.abort();
					return;
				}
			}
		}
	};
	const t0 = Date.now();
	const [c, a] = r.sandbox ? sandboxArgs(cmd, args, r.sandbox) : [cmd, args];
	const proc = await runProc(c, a, {
		cwd: r.cwd,
		env,
		timeoutMs: r.timeoutSec * 1000,
		settle: {
			pattern: /"type":"(?:agent_(?:settled|end)|session_settled)"/,
			cancelPattern: /"type":"(auto_retry_start|agent_start)"/,
			graceMs: 5_000,
		},
		signal: streamAbort.signal,
		stdoutFile: watchChunk,
		maxCapture: 1,
	});
	r.signal?.removeEventListener("abort", onParentAbort);
	await new Promise<void>((resolve) => out.end(resolve));
	const secs = Math.round((Date.now() - t0) / 100) / 10;
	writeText(r.eventsPath.replace(/\.jsonl$/, ".stderr"), proc.stderr);
	const stats = parseEvents(readFileSync(r.eventsPath, "utf8"));
	const rc = streamLoopExceeded ? 0 : proc.timedOut ? "timeout" : proc.code === null && proc.settled ? 0 : proc.code;
	return {
		...stats,
		rc,
		secs,
		stderrTail: proc.stderr.slice(-2000),
		...(streamLoopExceeded ? { budgetExceeded: streamLoopExceeded, loopInterventions: [`abort: ${streamLoopExceeded}`] } : {}),
	};
}

/**
 * Drive Pi over its structured JSONL RPC protocol (`--mode rpc`):
 *   - Supports true turn-by-turn session replay (`prompt` -> `agent_settled` -> next turn).
 *   - Supports live repeat-call loop breaking (`steer` / `abort`) without waiting for timeout.
 *   - Strict LF framing (per docs/rpc.md; never uses readline, which splits on U+2028/U+2029).
 */
export async function runPiRpc(r: PiRun): Promise<PiResult> {
	const env = buildEnv(r.agentDir, Boolean(r.sandbox));
	const [cmd, ...pre] = piCommand(r.command);
	const [provider, id] = splitModel(r.model);
	const useFork = !!r.forkSession && r.forkSession.fromTurn >= 2;
	let forkScratch: string | null = null;
	let forkCopyPath: string | null = null;
	if (useFork) {
		forkScratch = mkdtempSync(join(tmpdir(), "pi-autoharness-fork-"));
		forkCopyPath = join(forkScratch, "base.jsonl");
		copyFileSync(r.forkSession!.sessionFile, forkCopyPath);
	}
	const isOmp = isOmpCommand([cmd, ...pre]);
	const args = isOmp
		? [
				...pre,
				"--mode",
				"rpc",
				"--no-ui",
				...(useFork ? ["--session", forkCopyPath!, "--session-dir", forkScratch!] : ["--no-session"]),
				...(r.flags ?? []),
				"--model",
				`${provider}/${id}`,
				...(r.thinking ? ["--thinking", r.thinking] : []),
			]
		: [
				...pre,
				"--mode",
				"rpc",
				...(useFork ? ["--session", forkCopyPath!, "--session-dir", forkScratch!] : ["--no-session"]),
				...(r.flags ?? []),
				"--provider",
				provider,
				"--model",
				id,
				...(r.thinking ? ["--thinking", r.thinking] : []),
			];
	const sandboxOpts = r.sandbox
		? useFork && forkScratch
			? { ...r.sandbox, writable: [...r.sandbox.writable, forkScratch] }
			: r.sandbox
		: undefined;
	const [c, a] = sandboxOpts ? sandboxArgs(cmd, args, sandboxOpts) : [cmd, args];
	const allTurns = r.turns && r.turns.length ? r.turns : [r.prompt];
	let turns = allTurns;
	const guard = r.loopGuard ? new LoopGuard(typeof r.loopGuard === "object" ? r.loopGuard : {}) : null;
	const interventions: string[] = [];
	let budgetExceeded: string | undefined;
	let liveTurns = 0;
	let promptsSent = 0;
	let liveOutTokens = 0;
	let liveTotalTokens = 0;
	let inFlightOutChars = 0;
	let inFlightThinkTail = "";
	let inFlightTextTail = "";
	let sinceStreamLoopCheck = 0;
	let wrapUpSent = false;
	let finalSteerSent = false;

	const out = createWriteStream(r.eventsPath);
	const t0 = Date.now();

	const res = await new Promise<{ code: number | null; timedOut: boolean; stderr: string }>((resolve) => {
		const child = spawn(c, a, { cwd: r.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
		// Guard against async EPIPE when writing large prompts to a child that died early.
		child.stdin.on("error", () => {});
		let buf = Buffer.alloc(0);
		let stderr = "";
		let timedOut = false;
		let finished = false;
		let turnIdx = 0;
		let reqSeq = 0;
		let shuttingDown = false;
		let cleanShutdown = false;
		let shutdownTimer: ReturnType<typeof setTimeout> | undefined;

		const send = (obj: Record<string, unknown>) => {
			if (finished || child.stdin.destroyed || !child.stdin.writable) return;
			try {
				child.stdin.write(`${JSON.stringify(obj)}\n`);
			} catch {
				/* broken pipe */
			}
		};

		const hardKill = () => {
			if (!child.pid) return;
			killTree(child.pid);
			try {
				child.kill("SIGKILL");
			} catch {
				/* gone */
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

		const sendNextTurn = () => {
			if (turnIdx >= turns.length) {
				beginShutdown(true);
				return;
			}
			const message = turns[turnIdx++];
			promptsSent++;
			send({ id: `turn-${turnIdx}`, type: "prompt", message });
		};

		const timer = setTimeout(() => {
			timedOut = true;
			hardKill();
		}, r.timeoutSec * 1000);

		const onAbort = () => hardKill();
		r.signal?.addEventListener("abort", onAbort, { once: true });

		const handleRecord = (line: string) => {
			out.write(`${line}\n`);
			let ev: {
				type?: string;
				id?: string;
				command?: string;
				success?: boolean;
				data?: {
					disposition?: string;
					cancelled?: boolean;
					messages?: Array<{ entryId?: string; text?: string }>;
				};
				message?: {
					role?: string;
					stopReason?: string;
					usage?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number; totalTokens?: number };
					content?: Array<{ type?: string; name?: string; arguments?: unknown }>;
				};
				assistantMessageEvent?: {
					type?: string;
					delta?: string;
				};
			};
			try {
				ev = JSON.parse(line);
			} catch {
				return;
			}
			// Handle RPC fork handshake before replaying turns from the divergence point.
			if (useFork && ev.type === "response" && ev.command === "get_fork_messages") {
				const msgs = ev.data?.messages ?? [];
				const targetIdx = Math.min(r.forkSession!.fromTurn - 1, msgs.length - 1);
				const entryId = targetIdx >= 0 ? msgs[targetIdx]?.entryId : undefined;
				if (ev.success !== false && entryId) {
					turns = allTurns.slice(Math.min(r.forkSession!.fromTurn - 1, allTurns.length - 1));
					send({ id: "fork-go", type: "fork", entryId });
				} else {
					sendNextTurn();
				}
				return;
			}
			if (useFork && ev.type === "response" && ev.command === "fork") {
				if (ev.success === false || ev.data?.cancelled) {
					turns = allTurns;
				}
				sendNextTurn();
				return;
			}
			// Live loop-breaker & orientation-budget nudge: watch assistant tool calls + elapsed time.
			if (guard && ev.type === "turn_start") {
				const act = guard.checkTime();
				if (act.kind === "steer") {
					interventions.push(`steer: ${act.reason}`);
					send({ id: `steer-${++reqSeq}`, type: "steer", message: act.message });
				}
			}
			if (ev.type === "message_start") {
				inFlightOutChars = 0;
				inFlightThinkTail = "";
				inFlightTextTail = "";
				sinceStreamLoopCheck = 0;
			}
			if (ev.type === "message_update" && typeof ev.assistantMessageEvent?.delta === "string") {
				const delta = ev.assistantMessageEvent.delta;
				inFlightOutChars += delta.length;
				sinceStreamLoopCheck += delta.length;
				const evType = ev.assistantMessageEvent.type;
				if (evType === "thinking_delta") {
					inFlightThinkTail = (inFlightThinkTail + delta).slice(-8_192);
				} else if (evType === "text_delta") {
					inFlightTextTail = (inFlightTextTail + delta).slice(-8_192);
				}
				if (!budgetExceeded && sinceStreamLoopCheck >= 1_024) {
					sinceStreamLoopCheck = 0;
					const rep =
						evType === "thinking_delta"
							? detectStreamRepetition(inFlightThinkTail)
							: evType === "text_delta"
								? detectStreamRepetition(inFlightTextTail)
								: null;
					if (rep) {
						const kind = evType === "thinking_delta" ? "thinking" : "text";
						const snippet = JSON.stringify(rep.pattern.slice(0, 60));
						budgetExceeded = `streamRepetitionLoop (${kind}: ${snippet} ×${rep.repeats}+)`;
						interventions.push(`abort: ${budgetExceeded}`);
						send({ id: `abort-${++reqSeq}`, type: "abort" });
						turnIdx = turns.length;
					}
				}
				if (!budgetExceeded && (r.maxOutputTokens || r.maxTotalTokens)) {
					// Conservative 5 chars/token floor catches runaway single-turn thinking/text streams
					// before timeoutSec without falsely tripping normal turns.
					const estInFlight = Math.floor(inFlightOutChars / 5);
					if (r.maxOutputTokens && liveOutTokens + estInFlight >= r.maxOutputTokens) {
						budgetExceeded = `maxOutputTokens (~${liveOutTokens + estInFlight}/${r.maxOutputTokens} in-flight)`;
					} else if (r.maxTotalTokens && liveTotalTokens + estInFlight >= r.maxTotalTokens) {
						budgetExceeded = `maxTotalTokens (~${liveTotalTokens + estInFlight}/${r.maxTotalTokens} in-flight)`;
					}
					if (budgetExceeded) {
						send({ id: `abort-${++reqSeq}`, type: "abort" });
						turnIdx = turns.length;
					}
				}
			}
			if (ev.type === "message_end" && ev.message?.role === "assistant") {
				inFlightOutChars = 0;
				inFlightThinkTail = "";
				inFlightTextTail = "";
				sinceStreamLoopCheck = 0;
				liveTurns++;
				const u = ev.message.usage ?? {};
				const outTok = u.output ?? 0;
				const totTok = Math.max((u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + outTok, u.totalTokens ?? 0);
				liveOutTokens += outTok;
				liveTotalTokens += totTok;
				if (!budgetExceeded) {
					const hasToolCalls = Array.isArray(ev.message.content) && ev.message.content.some((b) => b.type === "toolCall");
					const wantsMoreTurns = hasToolCalls || ev.message.stopReason === "toolUse" || turnIdx < turns.length;
					const prevTotalTokens = liveTotalTokens - totTok;
					if (r.maxTurns && (liveTurns > r.maxTurns || (liveTurns >= r.maxTurns && wantsMoreTurns))) {
						budgetExceeded = `maxTurns (${liveTurns}/${r.maxTurns})`;
					} else if (r.maxOutputTokens && liveOutTokens >= r.maxOutputTokens) {
						budgetExceeded = `maxOutputTokens (${liveOutTokens}/${r.maxOutputTokens})`;
					} else if (r.maxTotalTokens && liveTotalTokens >= r.maxTotalTokens && (wantsMoreTurns || prevTotalTokens >= r.maxTotalTokens)) {
						budgetExceeded = `maxTotalTokens (${liveTotalTokens}/${r.maxTotalTokens})`;
					}
					if (budgetExceeded) {
						send({ id: `abort-${++reqSeq}`, type: "abort" });
						turnIdx = turns.length;
					} else if (wantsMoreTurns) {
						const remTok = r.maxTotalTokens ? r.maxTotalTokens - liveTotalTokens : Infinity;
						const turnFinal = Boolean(r.maxTurns && r.maxTurns >= 3 && liveTurns === r.maxTurns - 1);
						const wrapMargin = r.maxTurns && r.maxTurns >= 8 ? 3 : 2;
						const turnWrap = Boolean(r.maxTurns && r.maxTurns >= 4 && liveTurns === r.maxTurns - wrapMargin);
						// Token-budget-aware steering: each next turn replays at least `totTok` context,
						// so warn with ~2–3 turns of token headroom and force a plain-text reply at <= 1.5 turns.
						const tokFinal = Boolean(r.maxTotalTokens && totTok > 0 && (remTok <= totTok * 1.5 || liveTotalTokens >= r.maxTotalTokens * 0.9));
						const tokWrap = Boolean(r.maxTotalTokens && totTok > 0 && (remTok <= totTok * 3 || liveTotalTokens >= r.maxTotalTokens * 0.75));
						if (r.finalTurnSteer && !finalSteerSent && (turnFinal || tokFinal)) {
							finalSteerSent = true;
							const reason = turnFinal ? `turn ${liveTurns}/${r.maxTurns}` : `tokens ${liveTotalTokens}/${r.maxTotalTokens}`;
							interventions.push(`steer: final-turn at ${reason}`);
							send({ id: `steer-${++reqSeq}`, type: "steer", message: r.finalTurnSteer });
						} else if (r.wrapUpSteer && !wrapUpSent && (turnWrap || tokWrap)) {
							wrapUpSent = true;
							const reason = turnWrap ? `turn ${liveTurns}/${r.maxTurns}` : `tokens ${liveTotalTokens}/${r.maxTotalTokens}`;
							interventions.push(`steer: wrap-up at ${reason}`);
							send({ id: `steer-${++reqSeq}`, type: "steer", message: r.wrapUpSteer });
						}
					}
				}
			}
			if (guard && !budgetExceeded && ev.type === "message_end" && ev.message?.role === "assistant" && Array.isArray(ev.message.content)) {
				for (const blk of ev.message.content) {
					if (blk.type !== "toolCall" || !blk.name) continue;
					const act = guard.observe(blk.name, blk.arguments);
					if (act.kind === "steer") {
						interventions.push(`steer: ${act.reason}`);
						send({ id: `steer-${++reqSeq}`, type: "steer", message: act.message });
					} else if (act.kind === "abort") {
						interventions.push(`abort: ${act.reason}`);
						send({ id: `abort-${++reqSeq}`, type: "abort" });
						// Advance past remaining turns so shutdown happens once aborted.
						turnIdx = turns.length;
					}
				}
			}
			// A prompt that was consumed synchronously ("handled") emits no agent_settled.
			if (ev.type === "response" && ev.command === "prompt") {
				if (ev.success === false) beginShutdown();
				else if (ev.data?.disposition === "handled") sendNextTurn();
			} else if (ev.type === "agent_settled" || ev.type === "session_settled") {
				sendNextTurn();
			} else if (ev.type === "response" && ev.command === "abort") {
				beginShutdown();
			}
		};

		child.stdout.on("data", (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			let nl: number;
			while ((nl = buf.indexOf(0x0a)) >= 0) {
				let raw = buf.subarray(0, nl);
				if (raw.length && raw[raw.length - 1] === 0x0d) raw = raw.subarray(0, raw.length - 1);
				buf = buf.subarray(nl + 1);
				const line = raw.toString("utf8");
				if (line.trim()) handleRecord(line);
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 1_000_000) stderr += chunk.toString("utf8");
		});
		const done = (code: number | null) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			if (shutdownTimer) clearTimeout(shutdownTimer);
			r.signal?.removeEventListener("abort", onAbort);
			const rem = buf.toString("utf8").trim();
			if (rem) handleRecord(rem);
			const finalCode = code === null && cleanShutdown && !timedOut && !r.signal?.aborted && !budgetExceeded ? 0 : code;
			resolve({ code: finalCode, timedOut, stderr });
		};
		child.on("error", (e) => {
			stderr += String(e);
			done(null);
		});
		child.on("close", (code) => done(code));

		// Kick off fork handshake or turn 1.
		if (useFork) send({ id: "fork-list", type: "get_fork_messages" });
		else sendNextTurn();
	});

	if (forkScratch) rmrf(forkScratch);
	await new Promise<void>((resolve) => out.end(resolve));
	const secs = Math.round((Date.now() - t0) / 100) / 10;
	writeText(r.eventsPath.replace(/\.jsonl$/, ".stderr"), res.stderr);
	const stats = parseEvents(readFileSync(r.eventsPath, "utf8"));
	return {
		...stats,
		rc: res.timedOut ? "timeout" : res.code,
		secs,
		stderrTail: res.stderr.slice(-2000),
		...(interventions.length ? { loopInterventions: interventions } : {}),
		...(budgetExceeded ? { budgetExceeded } : {}),
		...(allTurns.length > 1 ? { userPromptsSent: promptsSent, userPromptsTotal: turns.length } : {}),
	};
}
