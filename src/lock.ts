import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { mkdirp, writeText } from "./util.ts";

/**
 * Cross-process lock and stop-sentinel coordination for `/learn`.
 *
 * Uses atomic exclusive file creation (`O_CREAT | O_EXCL` via `"wx"`) at `<state>/learn.lock`
 * so concurrent Pi sessions or headless scripts sharing one agent dir never race on
 * Experience Library commits or double-spend budgets. Locks held by dead local PIDs or older
 * than `STALE_LOCK_MS` are reclaimed automatically so crashes never wedge `/learn`.
 */

export const STALE_LOCK_MS = 12 * 60 * 60 * 1000;

export interface JobLockInfo {
	pid: number;
	host: string;
	jobId: string;
	startedAt: string;
}

export type LockAcquireResult =
	| { ok: true; release: () => void }
	| { ok: false; holder: JobLockInfo };

export function lockFilePath(stateDir: string): string {
	return join(stateDir, "learn.lock");
}

export function stopFilePath(stateDir: string): string {
	return join(stateDir, "STOP");
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export function readJobLock(stateDir: string): JobLockInfo | null {
	const p = lockFilePath(stateDir);
	if (!existsSync(p)) return null;
	try {
		const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<JobLockInfo>;
		if (typeof raw.pid !== "number" || typeof raw.jobId !== "string") return null;
		return {
			pid: raw.pid,
			host: typeof raw.host === "string" ? raw.host : "unknown",
			jobId: raw.jobId,
			startedAt: typeof raw.startedAt === "string" ? raw.startedAt : new Date(0).toISOString(),
		};
	} catch {
		return null;
	}
}

/** Return the live lock holder, or null when unlocked, stale, or owned by a dead local PID. */
export function activeJobLock(stateDir: string, nowMs = Date.now(), staleMs = STALE_LOCK_MS): JobLockInfo | null {
	const info = readJobLock(stateDir);
	if (!info) return null;
	const age = nowMs - Date.parse(info.startedAt);
	if (!Number.isFinite(age) || age > staleMs) return null;
	if (info.host === hostname() && !isPidAlive(info.pid)) return null;
	return info;
}

function tryCreateExclusive(file: string, body: string): boolean {
	try {
		const fd = openSync(file, "wx");
		try {
			writeSync(fd, body);
		} finally {
			closeSync(fd);
		}
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code === "EEXIST") return false;
		throw e;
	}
}

export function acquireJobLock(stateDir: string, jobId: string, opts: { staleMs?: number } = {}): LockAcquireResult {
	mkdirp(stateDir);
	const file = lockFilePath(stateDir);
	const staleMs = opts.staleMs ?? STALE_LOCK_MS;
	const payload = `${JSON.stringify({ pid: process.pid, host: hostname(), jobId, startedAt: new Date().toISOString() })}\n`;

	for (let attempt = 0; attempt < 3; attempt++) {
		if (tryCreateExclusive(file, payload)) {
			let released = false;
			return {
				ok: true,
				release: () => {
					if (released) return;
					released = true;
					const cur = readJobLock(stateDir);
					if (cur && cur.pid === process.pid && cur.jobId === jobId) {
						try {
							unlinkSync(file);
						} catch {
							/* already removed */
						}
					}
				},
			};
		}
		const live = activeJobLock(stateDir, Date.now(), staleMs);
		if (live) return { ok: false, holder: live };
		try {
			unlinkSync(file);
		} catch {
			/* raced with another remover */
		}
	}

	const holder = readJobLock(stateDir) ?? {
		pid: 0,
		host: "unknown",
		jobId: "unknown",
		startedAt: new Date(0).toISOString(),
	};
	return { ok: false, holder };
}

export function writeStopSentinel(stateDir: string, reason = "requested via /learn stop"): void {
	writeText(stopFilePath(stateDir), `${new Date().toISOString()} ${reason}\n`);
}

export function hasStopSentinel(stateDir: string): boolean {
	return existsSync(stopFilePath(stateDir));
}

export function clearStopSentinel(stateDir: string): void {
	const p = stopFilePath(stateDir);
	if (!existsSync(p)) return;
	try {
		unlinkSync(p);
	} catch {
		/* ignore */
	}
}
