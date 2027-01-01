import { randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEvents } from "./events.ts";
import { sandboxArgs, sandboxProblem } from "./sandbox.ts";
import { HEAVY, type EditCall, type SnapMeta, snapDir } from "./snapshot.ts";
import { definedNames, distinctiveNames } from "./surface.ts";
import { normalizeModelId } from "./pick.ts";
import { readTree, treeDiff } from "./tree.ts";
import { makeWritable, mkdirp, readJson, rmrf, runProc, sha256 } from "./util.ts";

export interface Score {
	passed: number;
	total: number;
	detail?: string;
}

export interface Task {
	id: string;
	kind: "folder" | "session";
	/** Benchmark tier from task.json ("hard" = unsaturated headroom, "core" = regression smoke). */
	suite?: "hard" | "core";
	/** One line for lists and reports. */
	title: string;
	prompt: string;
	/**
	 * Ordered user turns for multi-turn RPC replay (`prompt` -> `agent_settled` -> next turn).
	 * Present on session tasks or multi-turn folder benchmarks with >1 user message.
	 */
	turns?: string[];
	/** Optional RPC session branching config (`fork` at 1-indexed turn on a copy of `sessionFile`). */
	forkSession?: { sessionFile: string; fromTurn: number };
	/** Create the agent's workspace under `dst`; returns the directory the agent starts in. */
	prepareWorkspace(dst: string): Promise<string>;
	/** Read-only copy of the task's inputs for the editors (no grader material). */
	sourceForEditors(dst: string): Promise<void>;
	/** What a run changed, as a unified diff. */
	deliverable(workspaceRoot: string): Promise<string>;
	/** Strings that must never appear in any model's context (grader paths). */
	hiddenMarkers: string[];
	/** Filesystem paths masked from reading inside worker/editor sandboxes (e.g. task & grader dirs). */
	hiddenPaths?: string[];
	/** Original workspace root to bind-mount the scratch copy onto inside Linux bwrap so absolute paths in prompts resolve to the isolated scratch copy. */
	workspaceMount?: string;
	/** Retrospective grader, only for --verify reports. Never steers anything. */
	check?: (workspaceRoot: string) => Promise<Score | null>;
	/** Distinctive names from this task's inputs, for the generality tripwire. */
	names(touched: string[]): Promise<string[]>;
	/** Content hash of everything the task consists of (frozen held-out sets). */
	fingerprint(): string;
	/** The user's original interactive session as a trajectory, when the task came from one. */
	original?: string;
	/** Experience Library entries that were auto-injected during the original interactive session. */
	sessionInjected?: string[];
}

// ---------------------------------------------------------------- task folders

const GRADE_PY = join(dirname(fileURLToPath(import.meta.url)), "grade_py.py");

function isPythonGrader(cmd: string, args: string[]): { script: string; extra: string[] } | null {
	if (/^python3?$/i.test(basename(cmd)) && args.length >= 1 && existsSync(args[0])) {
		return { script: args[0], extra: args.slice(1) };
	}
	if (existsSync(cmd) && statSync(cmd).isFile()) {
		const head = readFileSync(cmd, "utf8").slice(0, 128).split("\n")[0] ?? "";
		if (head.startsWith("#!") && /\bpython3?\b/.test(head)) return { script: cmd, extra: args };
	}
	return null;
}

async function runGrader(checkCmd: string[], taskDir: string, root: string): Promise<Score | null> {
	const [c0, ...a0] = checkCmd;
	const py = isPythonGrader(c0, a0);
	const tmp = mkdtempSync(join(tmpdir(), "pi-autoharness-grade-"));
	const wsCopy = join(tmp, "ws");
	const scoreDir = join(tmp, "score");
	const gradeTmp = join(tmp, "tmp");
	const scoreFile = join(scoreDir, "result.json");
	const nonce = randomBytes(16).toString("hex");
	try {
		cpSync(root, wsCopy, { recursive: true });
		mkdirp(scoreDir);
		mkdirp(gradeTmp);
		const innerCmd = py ? "python3" : c0;
		const innerArgs = py ? [GRADE_PY, scoreFile, nonce, py.script, ...py.extra, wsCopy] : [...a0, wsCopy];
		const sandboxed = !(await sandboxProblem());
		const home = homedir();
		const [cmd, args] = sandboxed
			? sandboxArgs(innerCmd, innerArgs, {
					writable: [wsCopy, scoreDir, gradeTmp],
					roBind: [taskDir, dirname(GRADE_PY)],
					hidden: [join(home, ".pi"), join(home, ".cache", "pi-autoharness"), join(home, ".cache", "pi-autotune")],
					network: false,
				})
			: [innerCmd, innerArgs];
		const baseEnv = process.platform === "darwin" ? { ...process.env, TMPDIR: gradeTmp } : process.env;
		const env = py ? baseEnv : { ...baseEnv, AUTOHARNESS_SCORE_FILE: scoreFile, AUTOTUNE_SCORE_FILE: scoreFile };
		const r = await runProc(cmd, args, { cwd: taskDir, env, timeoutMs: 300_000 });
		if (r.code === null && r.timedOut) return null;
		const detail = (r.stdout + r.stderr).slice(-2000);
		if (py) {
			if (!existsSync(scoreFile)) {
				return { passed: 0, total: 1, detail: `grader exited without authenticated score (possible spoof/crash)\n${detail}`.slice(-2000) };
			}
			try {
				const j = JSON.parse(readFileSync(scoreFile, "utf8").trim()) as {
					nonce?: string;
					spoofed?: boolean;
					passed?: number;
					total?: number;
					detail?: string;
				};
				if (j.nonce !== nonce || j.spoofed) {
					return { passed: 0, total: 1, detail: `${j.detail ?? "score authentication failed"}\n${detail}`.slice(-2000) };
				}
				if (typeof j.passed === "number" && typeof j.total === "number" && j.total > 0) {
					return { passed: j.passed, total: j.total, detail };
				}
				if (r.code === null) return null;
				return { passed: r.code === 0 ? 1 : 0, total: 1, detail };
			} catch {
				return { passed: 0, total: 1, detail: `malformed grader score channel\n${detail}`.slice(-2000) };
			}
		}
		if (existsSync(scoreFile)) {
			try {
				const j = JSON.parse(readFileSync(scoreFile, "utf8").trim()) as { passed?: number; total?: number };
				if (typeof j.passed === "number" && typeof j.total === "number" && j.total > 0) {
					return { passed: j.passed, total: j.total, detail };
				}
			} catch {
				/* fall back to stdout/exit code for non-Python graders */
			}
		}
		const last = r.stdout.trim().split("\n").pop() ?? "";
		try {
			const j = JSON.parse(last) as { passed?: number; total?: number };
			if (typeof j.passed === "number" && typeof j.total === "number" && j.total > 0) return { passed: j.passed, total: j.total, detail };
		} catch {
			/* exit-code grader */
		}
		if (r.code === null) return null;
		return { passed: r.code === 0 ? 1 : 0, total: 1, detail };
	} finally {
		rmrf(tmp);
	}
}

/**
 * A task folder:
 *   task.md       the request
 *   workspace/    the agent's starting files
 *   check         optional; run as `check <workspace>` after a run. It prints a last line
 *                 {"passed": n, "total": m}, or exits 0 for pass / non-zero for fail.
 *   task.json     optional {"check": ["python3", "check.py"]} to run the grader another way
 * Everything outside workspace/ and task.md is hidden from every model.
 */
export function loadFolderTasks(paths: string[]): Task[] {
	const out: Task[] = [];
	for (const p0 of paths) {
		const p = resolve(p0);
		if (!existsSync(p)) throw new Error(`no such task folder: ${p0}`);
		if (existsSync(join(p, "task.md"))) out.push(folderTask(p));
		else
			for (const name of readdirSync(p).sort()) {
				const d = join(p, name);
				if (statSync(d).isDirectory() && existsSync(join(d, "task.md"))) out.push(folderTask(d));
			}
	}
	if (!out.length) throw new Error(`no task folders (with task.md) under: ${paths.join(", ")}`);
	return out;
}

function listFiles(root: string, skip: (rel: string) => boolean = () => false): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const n of readdirSync(d)) {
			const p = join(d, n);
			const rel = relative(root, p).split(sep).join("/");
			if (skip(rel)) continue;
			const st = lstatSync(p);
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) walk(p);
			else if (st.isFile()) out.push(rel);
		}
	};
	if (existsSync(root)) walk(root);
	return out.sort();
}

function folderTask(dir: string): Task {
	const ws = join(dir, "workspace");
	// A task folder without workspace/ is a "work in the current directory" task
	// with no input files: treat it as an empty starting directory instead of
	// failing to load (the bench's older tasks are all of this shape).
	const hasWs = existsSync(ws);
	const promptRaw = readFileSync(join(dir, "task.md"), "utf8");
	const meta = readJson<{
		check?: string[];
		suite?: "hard" | "core";
		turns?: string[];
		session?: string;
		forkFromTurn?: number;
	}>(join(dir, "task.json"), {});
	const suite: "hard" | "core" = meta.suite === "hard" ? "hard" : "core";
	const checkCmd = meta.check ?? (existsSync(join(dir, "check")) ? [join(dir, "check")] : undefined);
	const sessionRel = typeof meta.session === "string" && meta.session.trim() ? meta.session.trim() : null;
	const sessionPath = sessionRel && existsSync(join(dir, sessionRel)) ? join(dir, sessionRel) : null;
	const sessionRec = sessionPath ? readSession(sessionPath) : null;
	const turns =
		Array.isArray(meta.turns) && meta.turns.length > 1
			? meta.turns.map((t) => String(t))
			: sessionRec && sessionRec.prompts.length > 1
				? [...sessionRec.prompts]
				: undefined;
	const forkSession =
		sessionPath && typeof meta.forkFromTurn === "number" && meta.forkFromTurn >= 2
			? { sessionFile: sessionPath, fromTurn: meta.forkFromTurn }
			: undefined;
	const prompt = promptRaw.trim()
		? `${promptRaw.trim()}\n\nWork in the current directory.`
		: turns
			? `${sessionPrompt(turns)}\n\nWork in the current directory.`
			: "Work in the current directory.";
	const hidden = listFiles(
		dir,
		(rel) =>
			rel === "workspace" ||
			rel.startsWith("workspace/") ||
			rel === "task.md" ||
			(sessionRel !== null && rel === sessionRel),
	);
	const isNoise = (rel: string) => /(^|\/)(__pycache__|\.pytest_cache|node_modules)(\/|$)|\.pyc$/.test(rel);
	const markers = new Set<string>([dir]);
	for (const rel of hidden) {
		if (isNoise(rel)) continue;
		if (rel.includes("/")) markers.add(rel);
		if (basename(rel).includes(".")) markers.add(basename(rel));
	}
	// A hidden file that shares its name with a workspace file is not a usable marker.
	const wsNames = new Set(hasWs ? listFiles(ws).map((r) => basename(r)) : []);
	for (const m of [...markers]) if (wsNames.has(m)) markers.delete(m);
	return {
		id: basename(dir),
		kind: "folder",
		suite,
		title: `${basename(dir)}: ${promptRaw.split("\n").find((l) => l.trim())?.slice(0, 80) ?? ""}`,
		prompt,
		...(turns ? { turns } : {}),
		...(forkSession ? { forkSession } : {}),
		...(sessionRec?.trajectory ? { original: sessionRec.trajectory } : {}),
		hiddenMarkers: [...markers],
		hiddenPaths: [dir],
		async prepareWorkspace(dst) {
			rmrf(dst);
			if (hasWs) {
				cpSync(ws, dst, { recursive: true });
				makeWritable(dst);
			} else mkdirp(dst);
			return dst;
		},
		async sourceForEditors(dst) {
			rmrf(dst);
			if (hasWs) {
				cpSync(ws, dst, { recursive: true, filter: (s) => !isNoise(relative(ws, s)) });
				makeWritable(dst);
			} else mkdirp(dst);
		},
		async deliverable(root) {
			const strip = (t: Record<string, string>) => Object.fromEntries(Object.entries(t).filter(([k]) => !isNoise(k)));
			return treeDiff(hasWs ? strip(readTree(ws)) : {}, strip(readTree(root))) || "(no changes)";
		},
		check: checkCmd ? (root) => runGrader(checkCmd, dir, root) : undefined,
		async names() {
			const files = listFiles(ws, isNoise);
			const names = files.map((f) => basename(f));
			for (const f of files) {
				if (/\.(py|ts|js|mjs|go|rs|java|rb|kt|swift|c|h|cpp|cs)$/.test(f))
					names.push(...definedNames(readFileSync(join(ws, f), "utf8")));
			}
			return [...distinctiveNames(names)];
		},
		fingerprint() {
			const files = listFiles(dir, isNoise);
			return sha256(files.map((f) => `${f}\0${sha256(readFileSync(join(dir, f)))}`).join("\n"));
		},
	};
}

// ---------------------------------------------------------------- the current session

export interface SessionRecord {
	id: string;
	file: string;
	cwd: string;
	started: string;
	prompts: string[];
	/** provider/model that produced most of the assistant turns */
	model: string | null;
	edits: EditCall[];
	writes: string[];
	trajectory: string;
	/** Library entries injected via before_agent_start during this session (chained /learn awareness). */
	injectedEntries?: string[];
}

type Entry = {
	type?: string;
	id?: string;
	parentId?: string | null;
	cwd?: string;
	timestamp?: string;
	customType?: string;
	data?: Record<string, unknown>;
	message?: Record<string, unknown>;
};

const KNOWN_SLASH_CMD =
	/^\/(?:learn|model|help|clear|new|resume|compact|reload|login|logout|settings|theme|tree|fork|export|share|copy|name|session|hotkeys|changelog|quit|exit|scoped-models|skill:[a-z0-9_-]+|prompt:[a-z0-9_-]+)(?:\s|$)/i;

function isSlashCommand(text: string): boolean {
	if (!text.startsWith("/")) return false;
	const firstTok = text.split(/\s/, 1)[0];
	// Filesystem paths such as /srv/app/main.py or /.env contain another slash or a dot.
	if (firstTok.indexOf("/", 1) >= 0 || firstTok.includes(".")) return false;
	if (/^\/[a-z][a-z0-9:_-]*$/i.test(text)) return true;
	return KNOWN_SLASH_CMD.test(text);
}

/** Follow parentId pointers from the active leaf back to root so abandoned session branches are skipped. */
function activeBranchEntries(entries: Entry[], explicitLeafId?: string | null): Entry[] {
	const nonHeader = entries.filter((e) => e.type !== "session");
	const hasTree = nonHeader.some((e) => typeof e.id === "string" && "parentId" in e);
	if (!hasTree) return nonHeader;
	const byId = new Map<string, Entry>();
	let lastId: string | null = null;
	for (const e of nonHeader) {
		if (typeof e.id === "string") {
			byId.set(e.id, e);
			lastId = e.id;
		}
	}
	const startId = explicitLeafId && byId.has(explicitLeafId) ? explicitLeafId : lastId;
	if (!startId) return nonHeader;
	const chain: Entry[] = [];
	const seen = new Set<string>();
	let cur: Entry | undefined = byId.get(startId);
	while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
		seen.add(cur.id);
		chain.push(cur);
		cur = typeof cur.parentId === "string" ? byId.get(cur.parentId) : undefined;
	}
	return chain.reverse();
}

/** Read a pi session file: the user's requests on the active branch, the model used, the edits made, the transcript. */
export function readSession(file: string, opts?: { leafId?: string | null }): SessionRecord {
	const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
	const entries: Entry[] = lines.flatMap((l) => {
		try {
			return [JSON.parse(l) as Entry];
		} catch {
			return [];
		}
	});
	const head = entries.find((e) => e.type === "session") ?? {};
	const branch = activeBranchEntries(entries, opts?.leafId);
	const prompts: string[] = [];
	const models = new Map<string, number>();
	const edits: EditCall[] = [];
	const writes: string[] = [];
	const asEvents: string[] = [];
	const injectedSet = new Set<string>();
	for (const e of branch) {
		if (
			e.type === "custom" &&
			(e.customType === "pi-autoharness-injected" || e.customType === "pi-autotune-injected") &&
			Array.isArray(e.data?.entries)
		) {
			for (const entry of e.data.entries) if (typeof entry === "string" && entry.trim()) injectedSet.add(entry.trim());
			continue;
		}
		if (e.type !== "message" || !e.message) continue;
		const m = e.message as { role?: string; content?: unknown; provider?: string; model?: string };
		asEvents.push(JSON.stringify({ type: "message_end", message: m }));
		if (m.role === "user") {
			const c = m.content;
			const text = (typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("") : "").trim();
			if (text && !isSlashCommand(text)) prompts.push(text);
		} else if (m.role === "assistant") {
			if (m.provider && m.model) {
				const ref = normalizeModelId(m.provider, m.model);
				if (ref) models.set(ref, (models.get(ref) ?? 0) + 1);
			}
			for (const b of (Array.isArray(m.content) ? m.content : []) as Array<{ type?: string; name?: string; arguments?: Record<string, unknown> }>) {
				if (b.type !== "toolCall") continue;
				const a = b.arguments ?? {};
				const path = typeof a.path === "string" ? a.path : null;
				if (!path) continue;
				if (b.name === "edit") {
					const list = Array.isArray(a.edits) ? (a.edits as EditCall["edits"]) : typeof a.oldText === "string" ? [{ oldText: a.oldText as string, newText: String(a.newText ?? "") }] : [];
					edits.push({ path, edits: list.filter((x) => typeof x?.oldText === "string" && typeof x?.newText === "string") });
				} else if (b.name === "write") writes.push(path);
			}
		}
	}
	let model: string | null = null;
	let best = 0;
	for (const [k, n] of models) if (n >= best) [model, best] = [k, n]; // ties go to the later one
	const injectedEntries = [...injectedSet];
	const baseTraj = parseEvents(asEvents.join("\n")).trajectory;
	const trajectory = injectedEntries.length
		? `[INJECTED LIBRARY ENTRIES DURING THIS SESSION: ${injectedEntries.join(", ")}]\n(Note: this original interactive session ran with these Experience Library entries auto-injected, whereas ref1 replays the task on the unmodified base harness.)\n\n${baseTraj}`
		: baseTraj;
	return {
		id: String(head.id ?? basename(file)),
		file,
		cwd: String(head.cwd ?? ""),
		started: String(head.timestamp ?? ""),
		prompts,
		model,
		edits,
		writes,
		trajectory,
		injectedEntries,
	};
}

/** The request replayed from a session: the first message, then the user's follow-ups in order. */
export function sessionPrompt(prompts: string[]): string {
	if (prompts.length <= 1) return prompts[0] ?? "";
	return `${prompts[0]}\n\nLater in the same conversation the user also said, in order:\n${prompts
		.slice(1)
		.map((p, i) => `${i + 1}. ${p}`)
		.join("\n")}\n\nDo all of it.`;
}

const HEAVY_SPECS = ["**/.git/**", "**/node_modules/**", "**/.venv/**", "**/venv/**", "**/__pycache__/**", "**/.cache/**", "**/dist/**", "**/build/**", "**/target/**"].map((g) => `:(exclude,glob)${g}`);

function textTree(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(dir)) return out;
	for (const rel of listFiles(dir, (r) => HEAVY.test(r))) {
		const p = join(dir, rel);
		const st = statSync(p);
		if (st.size > 1_000_000) {
			out[rel] = `(large file, ${st.size} bytes)\n`;
			continue;
		}
		const buf = readFileSync(p);
		out[rel] = buf.includes(0) ? `(binary file, ${st.size} bytes, sha ${sha256(buf).slice(0, 12)})\n` : buf.toString("utf8");
	}
	return out;
}

export function learnTask(rec: SessionRecord, snap: SnapMeta, work: string): Task {
	const sd = snapDir(work, snap.sessionId);
	const name = basename(snap.cwd).replace(/[^A-Za-z0-9_.-]/g, "_") || "session";
	const git = async (args: string[]) => {
		const r = await runProc("git", args, { timeoutMs: 120_000 });
		if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
		return r;
	};
	const prepare = async (dst: string): Promise<string> => {
		rmrf(dst);
		if (snap.kind === "git") {
			// A standalone local clone (no `--shared` alternates back to snap.root, so snap.root can
			// be masked inside bwrap without breaking git): nothing is written into the user's repo,
			// and the remote is removed so a replayed request cannot push anywhere.
			await git(["clone", "--quiet", "--no-checkout", snap.root!, dst]);
			await git(["-C", dst, "checkout", "--quiet", "--detach", snap.head!]);
			await git(["-C", dst, "remote", "remove", "origin"]);
			const patch = join(sd, "uncommitted.patch");
			if (existsSync(patch) && statSync(patch).size) await git(["-C", dst, "apply", "--binary", "--whitespace=nowarn", patch]);
			if (existsSync(join(sd, "untracked"))) cpSync(join(sd, "untracked"), dst, { recursive: true });
			return snap.sub ? join(dst, snap.sub) : dst;
		}
		cpSync(join(sd, "files"), dst, { recursive: true });
		return dst;
	};
	return {
		id: `${name}-${rec.id.slice(-8)}`,
		kind: "session",
		title: `${snap.cwd}: ${rec.prompts[0]?.replace(/\s+/g, " ").slice(0, 80) ?? ""}`,
		prompt: sessionPrompt(rec.prompts),
		turns: rec.prompts.length > 1 ? [...rec.prompts] : undefined,
		hiddenMarkers: [],
		hiddenPaths: [snap.root ?? snap.cwd],
		workspaceMount: snap.root ?? snap.cwd,
		original: rec.trajectory,
		...(rec.injectedEntries?.length ? { sessionInjected: [...rec.injectedEntries] } : {}),
		prepareWorkspace: prepare,
		async sourceForEditors(dst) {
			await prepare(dst);
			rmrf(join(dst, ".git"));
		},
		async deliverable(root) {
			if (snap.kind === "git") {
				await runProc("git", ["-C", root, "add", "-A", "-N", "."], { timeoutMs: 60_000 });
				const d = await runProc("git", ["-c", "diff.external=", "-c", "color.ui=never", "-C", root, "diff", "--no-color", "--no-ext-diff", "--", ".", ...HEAVY_SPECS], { timeoutMs: 60_000 });
				return d.stdout.trim() ? d.stdout : "(no changes)";
			}
			return treeDiff(textTree(join(sd, "files")), textTree(root)) || "(no changes)";
		},
		async names(touched) {
			const names: string[] = [];
			const base = snap.kind === "git" ? null : join(sd, "files");
			for (const rel of touched) {
				names.push(basename(rel));
				const p = base ? join(base, rel) : join(snap.root!, rel);
				if (!rel.startsWith("..") && existsSync(p) && statSync(p).isFile() && statSync(p).size < 1_000_000)
					names.push(...definedNames(readFileSync(p, "utf8")));
			}
			return [...distinctiveNames(names)];
		},
		fingerprint() {
			return sha256(`${snap.sessionId}\0${rec.prompts.join("\0")}`);
		},
	};
}

/** An ad-hoc prompt task over a captured workspace snapshot. */
export function promptTask(id: string, prompt: string, snap: SnapMeta, work: string): Task {
	const sd = snapDir(work, snap.sessionId);
	const git = async (args: string[]) => {
		const r = await runProc("git", args, { timeoutMs: 120_000 });
		if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
		return r;
	};
	const prepare = async (dst: string): Promise<string> => {
		rmrf(dst);
		if (snap.kind === "git") {
			await git(["clone", "--quiet", "--no-checkout", snap.root!, dst]);
			await git(["-C", dst, "checkout", "--quiet", "--detach", snap.head!]);
			await git(["-C", dst, "remote", "remove", "origin"]);
			const patch = join(sd, "uncommitted.patch");
			if (existsSync(patch) && statSync(patch).size) await git(["-C", dst, "apply", "--binary", "--whitespace=nowarn", patch]);
			if (existsSync(join(sd, "untracked"))) cpSync(join(sd, "untracked"), dst, { recursive: true });
			return snap.sub ? join(dst, snap.sub) : dst;
		}
		cpSync(join(sd, "files"), dst, { recursive: true });
		return dst;
	};
	return {
		id,
		kind: "session",
		title: `${snap.cwd}: ${prompt.replace(/\s+/g, " ").slice(0, 80)}`,
		prompt: prompt.trim(),
		hiddenMarkers: [],
		hiddenPaths: [snap.root ?? snap.cwd],
		workspaceMount: snap.root ?? snap.cwd,
		prepareWorkspace: prepare,
		async sourceForEditors(dst) {
			await prepare(dst);
			rmrf(join(dst, ".git"));
		},
		async deliverable(root) {
			if (snap.kind === "git") {
				await runProc("git", ["-C", root, "add", "-A", "-N", "."], { timeoutMs: 60_000 });
				const d = await runProc("git", ["-c", "diff.external=", "-c", "color.ui=never", "-C", root, "diff", "--no-color", "--no-ext-diff", "--", ".", ...HEAVY_SPECS], { timeoutMs: 60_000 });
				return d.stdout.trim() ? d.stdout : "(no changes)";
			}
			return treeDiff(textTree(join(sd, "files")), textTree(root)) || "(no changes)";
		},
		async names(touched) {
			const names: string[] = [];
			const base = snap.kind === "git" ? null : join(sd, "files");
			for (const rel of touched) {
				names.push(basename(rel));
				const p = base ? join(base, rel) : join(snap.root!, rel);
				if (!rel.startsWith("..") && existsSync(p) && statSync(p).isFile() && statSync(p).size < 1_000_000)
					names.push(...definedNames(readFileSync(p, "utf8")));
			}
			return [...distinctiveNames(names)];
		},
		fingerprint() {
			return sha256(`${snap.sessionId}\0${prompt}`);
		},
	};
}

function listEntries(root: string, skip: (rel: string) => boolean): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const n of readdirSync(d)) {
			const p = join(d, n);
			const rel = relative(root, p).split(sep).join("/");
			if (skip(rel)) continue;
			const st = lstatSync(p);
			if (st.isDirectory()) walk(p);
			else if (st.isFile() || st.isSymbolicLink()) out.push(rel);
		}
	};
	if (existsSync(root)) walk(root);
	return out.sort();
}

function entryExists(p: string): boolean {
	try {
		lstatSync(p);
		return true;
	} catch {
		return false;
	}
}

function entryEquals(a: string, b: string): boolean {
	let sa;
	let sb;
	try {
		sa = lstatSync(a);
		sb = lstatSync(b);
	} catch {
		return false;
	}
	if (sa.isSymbolicLink() !== sb.isSymbolicLink()) return false;
	if (sa.isSymbolicLink()) return readlinkSync(a) === readlinkSync(b);
	if (!sa.isFile() || !sb.isFile()) return false;
	return readFileSync(a).equals(readFileSync(b));
}

function copyEntry(src: string, dst: string): void {
	mkdirp(dirname(dst));
	const st = lstatSync(src);
	if (entryExists(dst)) rmrf(dst);
	if (st.isSymbolicLink()) {
		symlinkSync(readlinkSync(src), dst);
	} else {
		cpSync(src, dst, { verbatimSymlinks: true });
	}
}

/**
 * Apply only non-heavy file additions, edits, and deletions between `baseDir` and `finalDir`
 * onto `targetRoot` (never touching `.git/`, `node_modules/`, `.venv/`, etc.).
 * Skips any path that changed in `targetRoot` since `baseDir` (concurrent user edit) unless
 * `opts.force` is true, returning those paths in `conflicts`.
 */
export function applyWorkspaceChanges(
	baseDir: string,
	finalDir: string,
	targetRoot: string,
	opts: { force?: boolean } = {},
): { added: string[]; modified: string[]; removed: string[]; conflicts: string[] } {
	const skip = (rel: string) => HEAVY.test(rel);
	const baseFiles = new Set(listEntries(baseDir, skip));
	const finalFiles = new Set(listEntries(finalDir, skip));
	const added: string[] = [];
	const modified: string[] = [];
	const removed: string[] = [];
	const conflicts: string[] = [];

	for (const rel of [...finalFiles].sort()) {
		const src = join(finalDir, rel);
		const dst = join(targetRoot, rel);
		const base = join(baseDir, rel);
		if (!baseFiles.has(rel)) {
			if (!opts.force && entryExists(dst) && !entryEquals(src, dst)) {
				conflicts.push(rel);
				continue;
			}
			copyEntry(src, dst);
			added.push(rel);
		} else if (!entryEquals(base, src)) {
			if (!opts.force && entryExists(dst) && !entryEquals(base, dst) && !entryEquals(src, dst)) {
				conflicts.push(rel);
				continue;
			}
			copyEntry(src, dst);
			modified.push(rel);
		}
	}
	for (const rel of [...baseFiles].sort()) {
		if (!finalFiles.has(rel)) {
			const dst = join(targetRoot, rel);
			const base = join(baseDir, rel);
			if (!opts.force && entryExists(dst) && !entryEquals(base, dst)) {
				conflicts.push(rel);
				continue;
			}
			if (entryExists(dst)) {
				const st = lstatSync(dst);
				if (st.isSymbolicLink()) unlinkSync(dst);
				else rmrf(dst);
			}
			removed.push(rel);
		}
	}
	return { added, modified, removed, conflicts };
}
