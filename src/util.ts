import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export function sha256(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

export function mkdirp(dir: string): string {
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** Ensure copied scratch trees from read-only worktrees (`chmod -R a-w`) are writable by workers and removable. */
export function makeWritable(path: string): void {
	if (!existsSync(path)) return;
	const walk = (p: string) => {
		const st = lstatSync(p);
		if (st.isSymbolicLink()) return;
		if (st.isDirectory()) {
			try {
				chmodSync(p, (st.mode & 0o777) | 0o700);
			} catch {
				/* ignore */
			}
			for (const name of readdirSync(p)) walk(join(p, name));
		} else {
			try {
				chmodSync(p, (st.mode & 0o777) | 0o200);
			} catch {
				/* ignore */
			}
		}
	};
	walk(path);
}

export function rmrf(path: string): void {
	try {
		rmSync(path, { recursive: true, force: true });
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "EACCES" || code === "EPERM" || code === "ENOTEMPTY") {
			try {
				makeWritable(path);
			} catch {
				/* ignore */
			}
			rmSync(path, { recursive: true, force: true });
			return;
		}
		throw e;
	}
}

export function writeText(path: string, text: string): void {
	mkdirp(dirname(path));
	writeFileSync(path, text);
}

export function writeJson(path: string, value: unknown): void {
	writeText(path, `${JSON.stringify(value, null, 1)}\n`);
}

export function readJson<T>(path: string, fallback: T): T {
	if (!existsSync(path)) return fallback;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return fallback;
	}
}

/** Keep head and tail of a long text; the middle is replaced by a marker. */
export function trunc(s: string, n: number): string {
	if (s.length <= n) return s;
	const half = Math.floor(n / 2);
	return `${s.slice(0, half)}\n...[${s.length - n} chars truncated]...\n${s.slice(-half)}`;
}

export function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Counting semaphore. FIFO, so waiters are served in arrival order. */
export class Semaphore {
	private queue: Array<() => void> = [];
	private active = 0;
	private limit: number;
	constructor(limit: number) {
		this.limit = limit;
		if (!(limit >= 1)) throw new Error(`concurrency must be >= 1, got ${limit}`);
	}
	async acquire(): Promise<() => void> {
		if (this.active < this.limit) {
			this.active++;
		} else {
			await new Promise<void>((resolve) => this.queue.push(resolve));
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = this.queue.shift();
			if (next) next();
			else this.active--;
		};
	}
	async with<T>(fn: () => Promise<T>): Promise<T> {
		const release = await this.acquire();
		try {
			return await fn();
		} finally {
			release();
		}
	}
	get pending(): number {
		return this.queue.length;
	}
}

export interface ProcResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** True when `opts.settle` killed the process after its completion marker matched. */
	settled?: boolean;
	/** Kill the process (and its tree) now; a no-op once it exited. */
	kill(): void;
}

/**
 * Run a program without a shell. stdin is /dev/null (pi reads a non-TTY stdin as extra
 * prompt input and would wait forever on an inherited pipe). On timeout or abort the whole
 * process group is killed, so children (subagents, test runners) die too.
 */
export function runProc(
	cmd: string,
	args: string[],
	opts: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		timeoutMs?: number;
		/**
		 * A pattern that marks the process's real work as done (pi emits agent_settled). Once a
		 * chunk matches, kill the process after graceMs if it is still alive: a process that
		 * lingers holding its pipes open would otherwise hang the caller until timeoutMs.
		 * Optional `cancelPattern` cancels a pending settle timer if the process resumes (e.g.
		 * Pi emitting `auto_retry_start` / `agent_start` right after a transient-error `agent_end`).
		 * Patterns are matched line-by-line (and against a rolling tail), so markers straddling
		 * chunk boundaries or arriving in the same chunk are handled in order.
		 */
		settle?: { pattern: RegExp; cancelPattern?: RegExp; graceMs: number };
		signal?: AbortSignal;
		stdoutFile?: (chunk: Buffer) => void;
		maxCapture?: number;
		maxStderrCapture?: number;
	} = {},
): Promise<ProcResult> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd: opts.cwd,
			env: opts.env ?? process.env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		const maxOut = opts.maxCapture ?? 8 * 1024 * 1024;
		const maxErr = opts.maxStderrCapture ?? Math.max(maxOut, 1024 * 1024);
		let stdout = "";
		let stderr = "";
		// Cap stdout and stderr independently: callers that stream stdout to a file (maxCapture: 1)
		// must still retain stderr (e.g. extension load/hook errors in single-turn worker runs).
		let stdoutFull = maxOut <= 0;
		let stderrFull = maxErr <= 0;
		let timedOut = false;
		let finished = false;
		let grace: ReturnType<typeof setTimeout> | undefined;
		const kill = () => {
			if (!child.pid) return;
			// The whole tree: the process group, plus descendants that started their own
			// session (setsid) and so escaped the group. Collected before anything dies, so
			// none of them is re-parented out of reach.
			for (const pid of [...descendants(child.pid), child.pid]) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					/* already gone */
				}
			}
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				/* already gone */
			}
			// Never wait on a pipe some stray process still holds open.
			grace = setTimeout(() => {
				child.stdout.destroy();
				child.stderr.destroy();
				done(null);
			}, 3000);
		};
		const timer = opts.timeoutMs
			? setTimeout(() => {
					timedOut = true;
					kill();
				}, opts.timeoutMs)
			: undefined;
		const onAbort = () => kill();
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		// Settled-detection: evaluate complete lines in chronological order (plus a rolling tail
		// for newline-free markers) so an `agent_end` followed by `auto_retry_start` cancels the
		// grace timer even when both arrive in the same chunk.
		let lineTail = "";
		let settleTimer: ReturnType<typeof setTimeout> | undefined;
		let settleKilled = false;
		const outDec = new StringDecoder("utf8");
		const errDec = new StringDecoder("utf8");
		const settleOutDec = new StringDecoder("utf8");
		const settleErrDec = new StringDecoder("utf8");
		const evalSettleLine = (seg: string) => {
			if (!opts.settle || !seg) return;
			if (settleTimer) {
				if (opts.settle.cancelPattern?.test(seg)) {
					clearTimeout(settleTimer);
					settleTimer = undefined;
				}
			} else if (opts.settle.pattern.test(seg)) {
				settleTimer = setTimeout(() => {
					settleKilled = true;
					kill();
				}, opts.settle.graceMs);
				settleTimer.unref?.();
			}
		};
		const watchSettle = (s: string) => {
			if (!opts.settle) return;
			const parts = (lineTail + s).split("\n");
			lineTail = (parts.pop() ?? "").slice(-4096);
			for (const line of parts) evalSettleLine(line.slice(-4096));
			if (lineTail) evalSettleLine(lineTail);
		};
		child.stdout.on("data", (c: Buffer) => {
			const s = settleOutDec.write(c);
			watchSettle(s);
			opts.stdoutFile?.(c);
			if (!stdoutFull) {
				stdout += outDec.write(c);
				if (stdout.length >= maxOut) stdoutFull = true;
			}
		});
		child.stderr.on("data", (c: Buffer) => {
			const s = settleErrDec.write(c);
			watchSettle(s);
			if (!stderrFull) {
				stderr += errDec.write(c);
				if (stderr.length >= maxErr) stderrFull = true;
			}
		});
		const done = (code: number | null) => {
			if (finished) return;
			finished = true;
			if (!stdoutFull) stdout += outDec.end();
			if (!stderrFull) stderr += errDec.end();
			if (grace) clearTimeout(grace);
			if (timer) clearTimeout(timer);
			if (settleTimer) clearTimeout(settleTimer);
			opts.signal?.removeEventListener("abort", onAbort);
			resolve({ code, stdout, stderr, timedOut, settled: settleKilled, kill });
		};
		child.on("error", (e) => {
			stderr += String(e);
			done(null);
		});
		child.on("close", (code) => done(code));
	});
}

/** Kill a process, its process group, and all Linux /proc descendants (including setsid grandchildren). */
export function killTree(pid: number): void {
	for (const p of [...descendants(pid), pid]) {
		try {
			process.kill(p, "SIGKILL");
		} catch {
			/* already gone */
		}
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		/* already gone */
	}
}

/** All descendant pids of `root` (Linux /proc; elsewhere only the process group is used). */
function descendants(root: number): number[] {
	if (process.platform !== "linux") return [];
	const kids = new Map<number, number[]>();
	try {
		for (const d of readdirSync("/proc")) {
			if (!/^\d+$/.test(d)) continue;
			try {
				const stat = readFileSync(`/proc/${d}/stat`, "utf8");
				const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
				kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]);
			} catch {
				/* exited meanwhile */
			}
		}
	} catch {
		return [];
	}
	const out: number[] = [];
	const stack = [root];
	while (stack.length) for (const k of kids.get(stack.pop()!) ?? []) (out.push(k), stack.push(k));
	return out;
}

export function stamp(): string {
	return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}
