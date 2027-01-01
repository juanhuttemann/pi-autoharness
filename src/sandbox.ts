import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statfsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { runProc } from "./util.ts";

/*
 * Worker runs execute commands and, for extension candidates, model-written TypeScript with
 * the user's permissions.
 *
 * - On Linux (`bubblewrap`): the system is read-only, /tmp starts empty, and the home folder is
 *   a throwaway overlay (on bwrap >= 0.10.0); `hidden` paths are masked with empty tmpfs /
 *   /dev/null before binding `roBind` and `writable`; writes outside `writable` are discarded;
 *   and `--unshare-pid` ensures the kernel reaps every descendant when `bwrap` exits.
 * - On macOS (`sandbox-exec` / Seatbelt): default-deny profile allows baseline reads/exec/IPC,
 *   denies `file-read-data` on `hidden` paths (re-allowing nested `roBind` and `writable` paths),
 *   restricts all file writes to `writable` + standard `/dev/*` pseudo-devices, and restricts
 *   network to loopback-only when `network: false`.
 */

export interface SandboxOpts {
	/** Folders or files whose writes are real. */
	writable: string[];
	network: boolean;
	/** Paths masked from reading (dirs -> empty tmpfs, files -> /dev/null) before roBind/writable. */
	hidden?: string[];
	/** Explicit read-only binds applied after `hidden` (e.g. node_modules inside a masked repo). */
	roBind?: string[];
	/** Optional writable bind-mounts `[hostSrc, sandboxDst]` applied after `writable`. */
	bindMounts?: Array<[string, string]>;
	/** Optional working directory inside the sandbox (`--chdir`). */
	chdir?: string;
	/** Show `from` at `at`, with writes discarded; `files` (relative paths) are laid over it. */
	layer?: { from: string; at: string; files: string; names: string[] };
}

let overlaySupport: boolean | undefined;

/**
 * Whether installed `bwrap` supports `--overlay-src` / `--tmp-overlay` (added in bubblewrap 0.10.0).
 * Older distro builds such as Ubuntu 24.04 LTS (`bwrap 0.9.0`) lack overlay flags; falling back
 * to read-only `$HOME` (with writable scratch `agentDir` + `/tmp`) keeps sandboxing working there.
 */
export function bwrapSupportsOverlay(): boolean {
	if (overlaySupport !== undefined) return overlaySupport;
	if (process.platform !== "linux") return (overlaySupport = false);
	const r = spawnSync("bwrap", ["--help"], { encoding: "utf8", timeout: 5_000 });
	overlaySupport = r.status === 0 && `${r.stdout ?? ""}${r.stderr ?? ""}`.includes("--overlay-src");
	return overlaySupport;
}

/** Human-readable name of the active platform sandbox backend. */
export function sandboxName(platform: NodeJS.Platform = process.platform): string {
	if (platform === "darwin") return "macOS sandbox-exec";
	return "bubblewrap";
}

/** Whether the active platform sandbox supports bind-mounting a scratch folder onto another path. */
export function sandboxSupportsBindMounts(platform: NodeJS.Platform = process.platform): boolean {
	return platform === "linux";
}

function escapeSbpl(s: string): string {
	return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function sbplPathFilter(p: string, isDir: boolean): string {
	return `(${isDir ? "subpath" : "literal"} "${escapeSbpl(p)}")`;
}

/**
 * Build a macOS Seatbelt SBPL profile enforcing the same isolation contract as Linux `bwrap`:
 * - Default-deny with baseline process/mach/sysctl/IPC rules needed by Node, Python, git, and Pi
 * - Read access allowed globally except `hidden` paths (denying `file-read-data`, which blocks
 *   both file reads and directory listing while keeping `file-read-metadata` traversal intact),
 *   with explicit `roBind` and `writable` paths re-allowed afterward
 * - Write access denied everywhere except standard `/dev/*` pseudo-devices and explicit `writable` paths
 * - Network allowed globally when `network: true`, or restricted to loopback (`localhost`) when `network: false`
 */
export function buildSeatbeltProfile(o: SandboxOpts): string {
	const lines: string[] = [
		"(version 1)",
		"(deny default)",
		"(allow process-exec)",
		"(allow process-fork)",
		"(allow process-info* (target same-sandbox))",
		"(allow signal (target same-sandbox))",
		"(allow sysctl-read)",
		"(allow mach-lookup)",
		"(allow mach-register)",
		"(allow ipc-posix-shm*)",
		"(allow ipc-posix-sem*)",
		"(allow file-ioctl)",
		"(allow pseudo-tty)",
		"(allow system-socket)",
		"(allow file-read*)",
	];

	const resolveEntry = (p: string): { path: string; isDir: boolean } | null => {
		if (!existsSync(p)) return null;
		try {
			const real = realpathSync(p);
			return { path: real, isDir: statSync(real).isDirectory() };
		} catch {
			return null;
		}
	};

	const seenHidden = new Set<string>();
	const hiddenEntries = (o.hidden ?? [])
		.map(resolveEntry)
		.filter((e): e is { path: string; isDir: boolean } => e !== null)
		.sort((a, b) => a.path.length - b.path.length);
	for (const h of hiddenEntries) {
		if (seenHidden.has(h.path)) continue;
		seenHidden.add(h.path);
		lines.push(`(deny file-read-data ${sbplPathFilter(h.path, h.isDir)})`);
	}

	const allowReadPaths = [...(o.roBind ?? []), ...o.writable];
	const seenRead = new Set<string>();
	for (const p of allowReadPaths) {
		const e = resolveEntry(p);
		if (!e || seenRead.has(e.path)) continue;
		seenRead.add(e.path);
		lines.push(`(allow file-read-data ${sbplPathFilter(e.path, e.isDir)})`);
		lines.push(`(allow file-read* ${sbplPathFilter(e.path, e.isDir)})`);
	}

	lines.push(
		'(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/tty") (literal "/dev/dtracehelper") (literal "/dev/autofs_nowait") (regex #"^/dev/fd/") (regex #"^/dev/ttys[0-9]+$"))',
	);
	const seenWrite = new Set<string>();
	for (const w of o.writable) {
		const e = resolveEntry(w);
		if (!e || seenWrite.has(e.path)) continue;
		seenWrite.add(e.path);
		lines.push(`(allow file-write* ${sbplPathFilter(e.path, e.isDir)})`);
	}

	if (o.network) {
		lines.push("(allow network*)");
	} else {
		lines.push('(allow network-bind (local ip "localhost:*"))');
		lines.push('(allow network-inbound (local ip "localhost:*"))');
		lines.push('(allow network-outbound (remote ip "localhost:*"))');
	}

	return lines.join("\n");
}

export function sandboxArgs(cmd: string, args: string[], o: SandboxOpts): [string, string[]] {
	if (process.platform === "darwin") {
		const profile = buildSeatbeltProfile(o);
		return ["/usr/bin/sandbox-exec", ["-p", profile, "--", cmd, ...args]];
	}
	const a = ["--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc"];
	const home = realpathSync(homedir());
	const useOverlay = bwrapSupportsOverlay();
	a.push("--tmpfs", realpathSync("/tmp"));
	if (useOverlay) a.push("--overlay-src", home, "--tmp-overlay", home);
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
	for (const [src, dst] of o.bindMounts ?? []) if (existsSync(src)) a.push("--bind", realpathSync(src), dst);
	if (o.chdir) a.push("--chdir", o.chdir);
	if (o.layer) {
		a.push("--overlay-src", realpathSync(o.layer.from), "--tmp-overlay", o.layer.at);
		for (const n of o.layer.names) a.push("--ro-bind", `${o.layer.files}/${n}`, `${o.layer.at}/${n}`);
	}
	if (!o.network) a.push("--unshare-net");
	a.push("--unshare-pid", "--die-with-parent", "--", cmd, ...args);
	return ["bwrap", a];
}

/** overlayfs cannot use a RAM disk as its lower layer, and requires bwrap >= 0.10.0 (--overlay-src). */
export function canLayer(dir: string): boolean {
	const TMPFS = 0x01021994;
	return bwrapSupportsOverlay() && existsSync(dir) && statfsSync(dir).type !== TMPFS;
}

let problem: Promise<string | null> | undefined;

/** Why this machine cannot run the sandbox, or null (probed once by actually using it). */
export function sandboxProblem(): Promise<string | null> {
	problem ??= (async () => {
		if (process.platform !== "linux" && process.platform !== "darwin") {
			return "it needs Linux (bubblewrap) or macOS (sandbox-exec)";
		}
		const [c, a] = sandboxArgs(process.platform === "darwin" ? "/usr/bin/true" : "true", [], { writable: [], network: false });
		const r = await runProc(c, a, { timeoutMs: 10_000 });
		return r.code === 0 ? null : `${sandboxName()} failed: ${r.stderr.trim().slice(0, 300)}`;
	})().catch((e) => String(e));
	return problem;
}
