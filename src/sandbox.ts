import { existsSync, realpathSync, statfsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { runProc } from "./util.ts";

/*
 * Worker runs execute commands and, for extension candidates, model-written TypeScript with
 * the user's permissions. With bubblewrap (Linux):
 * - the system is read-only, /tmp starts empty, and the home folder is a throwaway overlay;
 * - paths in `hidden` (task/grader folders, other jobs, ledger, past sessions, repos) are
 *   masked with empty tmpfs / /dev/null BEFORE binding `roBind` and `writable`, so a run
 *   cannot read held-out tasks, graders, or sibling runs;
 * - writes outside `writable` are discarded, and `--unshare-pid` ensures the kernel reaps
 *   every descendant (including detached/setsid grandchildren) when `bwrap` exits.
 */

export interface SandboxOpts {
	/** Folders or files whose writes are real. */
	writable: string[];
	network: boolean;
	/** Paths masked from reading (dirs -> empty tmpfs, files -> /dev/null) before roBind/writable. */
	hidden?: string[];
	/** Explicit read-only binds applied after `hidden` (e.g. node_modules inside a masked repo). */
	roBind?: string[];
	/** Show `from` at `at`, with writes discarded; `files` (relative paths) are laid over it. */
	layer?: { from: string; at: string; files: string; names: string[] };
}

export function sandboxArgs(cmd: string, args: string[], o: SandboxOpts): [string, string[]] {
	const a = ["--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc"];
	const home = realpathSync(homedir());
	a.push("--tmpfs", realpathSync("/tmp"), "--overlay-src", home, "--tmp-overlay", home);
	// Mask external/host mount trees (e.g. WSL /mnt/c Windows drives) unless an active
	// workspace/bind lives under them. Prevents both host drive exposure and 15+ minute
	// drvfs stalls when an agent runs `find /`.
	const neededPaths = [
		home,
		...o.writable,
		...(o.roBind ?? []),
		...(o.layer ? [o.layer.from, o.layer.at] : []),
	]
		.filter((p) => existsSync(p))
		.map((p) => realpathSync(p));
	for (const mountRoot of ["/mnt", "/media"]) {
		if (!existsSync(mountRoot) || !statSync(mountRoot).isDirectory()) continue;
		const resolved = realpathSync(mountRoot);
		const needed = neededPaths.some((p) => p === resolved || p.startsWith(`${resolved}/`));
		if (!needed) {
			a.push("--tmpfs", resolved);
			// On WSL2, /etc/resolv.conf symlinks to /mnt/wsl/resolv.conf; re-bind only that
			// file read-only when network access is enabled so DNS resolution keeps working.
			if (o.network && existsSync("/etc/resolv.conf")) {
				const resolvTarget = realpathSync("/etc/resolv.conf");
				if (resolvTarget.startsWith(`${resolved}/`)) a.push("--ro-bind", resolvTarget, resolvTarget);
			}
		}
	}
	if (o.hidden?.length) {
		const masked = [...new Set(o.hidden.filter((h) => existsSync(h)).map((h) => realpathSync(h)))].sort((x, y) => x.length - y.length);
		for (const h of masked) {
			if (statSync(h).isDirectory()) a.push("--tmpfs", h);
			else a.push("--ro-bind", "/dev/null", h);
		}
	}
	for (const r of o.roBind ?? []) if (existsSync(r)) a.push("--ro-bind", realpathSync(r), realpathSync(r));
	for (const w of o.writable) if (existsSync(w)) a.push("--bind", realpathSync(w), realpathSync(w));
	if (o.layer) {
		a.push("--overlay-src", realpathSync(o.layer.from), "--tmp-overlay", o.layer.at);
		for (const n of o.layer.names) a.push("--ro-bind", `${o.layer.files}/${n}`, `${o.layer.at}/${n}`);
	}
	if (!o.network) a.push("--unshare-net");
	a.push("--unshare-pid", "--die-with-parent", "--", cmd, ...args);
	return ["bwrap", a];
}

/** overlayfs cannot use a RAM disk as its lower layer. */
export function canLayer(dir: string): boolean {
	const TMPFS = 0x01021994;
	return existsSync(dir) && statfsSync(dir).type !== TMPFS;
}

let problem: Promise<string | null> | undefined;

/** Why this machine cannot run the sandbox, or null (probed once by actually using it). */
export function sandboxProblem(): Promise<string | null> {
	problem ??= (async () => {
		if (process.platform !== "linux") return "it needs Linux with bubblewrap";
		const [c, a] = sandboxArgs("true", [], { writable: [], network: false });
		const r = await runProc(c, a, { timeoutMs: 10_000 });
		return r.code === 0 ? null : `bubblewrap failed: ${r.stderr.trim().slice(0, 300)}`;
	})().catch((e) => String(e));
	return problem;
}
