import { copyFileSync, cpSync, existsSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyOverlay, BEGIN, END, liveBlock, renderAlwaysBlock, stripOwned } from "./agentdir.ts";
import { type Installed, loadInstalled, type Paths } from "./config.ts";
import { type EntryStats, Library, type ReflectEditRow } from "./library.ts";
import { SUBAGENT_RUNNER_FILE } from "./subagent-runner.ts";
import { ALWAYS_ON_FILES, subagentNames } from "./surface.ts";
import type { Tree } from "./tree.ts";
import { mkdirp, readJson, rmrf, sha256, stamp, writeJson } from "./util.ts";

const ALWAYS_ON_EXTRA = new Set<string>(ALWAYS_ON_FILES.filter((f) => f !== "APPEND_SYSTEM.md"));

interface BackupManifest {
	created: string;
	/** rel path -> whether it existed before the change (and so has a copy under files/). */
	files: Record<string, boolean>;
	previous: Installed | null;
}

function touchedPaths(...trees: Tree[]): string[] {
	const s = new Set<string>(["APPEND_SYSTEM.md"]);
	for (const t of trees) {
		for (const k of Object.keys(t)) {
			if (ALWAYS_ON_EXTRA.has(k)) continue;
			s.add(k === "settings.overlay.json" ? "settings.json" : k);
		}
		if (subagentNames(t).length > 0) s.add(SUBAGENT_RUNNER_FILE);
	}
	return [...s].sort();
}

/**
 * The overlay that is really active: what was installed, with the marked APPEND_SYSTEM.md block
 * as it stands now. A block pasted in or edited by hand counts. Otherwise the reference runs
 * would silently leave out a rule the user's pi is following, and undo could not restore it.
 */
export function activeOverlay(p: Paths): Tree {
	const prev = loadInstalled(p)?.overlay ?? {};
	const { "APPEND_SYSTEM.md": recorded, ...rest } = prev;
	const live = liveBlock(p.agentDir);
	if (live === null || !live.trim()) return rest;
	const expected = renderAlwaysBlock(p.agentDir, prev);
	if (expected && expected.trim() === live.trim()) return prev;
	return { "APPEND_SYSTEM.md": recorded?.trim() === live.trim() ? recorded : live, ...rest };
}

/** Replace what was applied before with `overlay`. Everything touched is backed up first. */
export function install(p: Paths, overlay: Tree, job: string): Installed {
	const active = activeOverlay(p);
	const recorded = loadInstalled(p);
	const prev: Installed | null = recorded
		? { ...recorded, overlay: active }
		: Object.keys(active).length
			? { overlay: active, installedAt: new Date().toISOString(), job: "placed by hand", backup: "" }
			: null;
	let backup = join(p.state, "backups", stamp());
	for (let i = 2; existsSync(backup); i++) backup = join(p.state, "backups", `${stamp()}-${i}`);
	const manifest: BackupManifest = { created: new Date().toISOString(), files: {}, previous: prev };
	for (const rel of touchedPaths(prev?.overlay ?? {}, overlay)) {
		const src = join(p.agentDir, rel);
		manifest.files[rel] = existsSync(src);
		if (manifest.files[rel]) {
			mkdirp(dirname(join(backup, "files", rel)));
			copyFileSync(src, join(backup, "files", rel));
		}
	}
	writeJson(join(backup, "manifest.json"), manifest);
	stripOwned(p.agentDir, prev?.overlay ?? {});
	applyOverlay(p.agentDir, overlay);
	const inst: Installed = { overlay, installedAt: new Date().toISOString(), job, backup };
	writeJson(join(p.state, "installed.json"), inst);
	return inst;
}

/** Put every file back exactly as it was before the last install. */
export function undo(p: Paths): string {
	const cur = loadInstalled(p);
	if (!cur) return "Nothing to undo: no change has been applied yet.";
	const m = readJson<BackupManifest | null>(join(cur.backup, "manifest.json"), null);
	if (!m) return `Backup not found at ${cur.backup}; nothing changed.`;
	stripOwned(p.agentDir, cur.overlay);
	// APPEND_SYSTEM.md may hold the user's own text, edited since the install: only our marked
	// block is swapped back, never the whole file.
	const prevBlock = m.previous?.overlay ? renderAlwaysBlock(p.agentDir, m.previous.overlay) : "";
	if (prevBlock) {
		const ap = join(p.agentDir, "APPEND_SYSTEM.md");
		const curText = existsSync(ap) ? readFileSync(ap, "utf8") : "";
		writeFileSync(ap, `${curText.trim() ? `${curText.trimEnd()}\n\n` : ""}${BEGIN}\n${prevBlock}\n${END}\n`);
	}
	for (const [rel, existed] of Object.entries(m.files)) {
		if (rel === "APPEND_SYSTEM.md") continue;
		const dst = join(p.agentDir, rel);
		if (existed) {
			mkdirp(dirname(dst));
			copyFileSync(join(cur.backup, "files", rel), dst);
		} else if (existsSync(dst)) unlinkSync(dst);
	}
	for (const rel of Object.keys(m.files)) pruneEmpty(p.agentDir, dirname(rel));
	if (m.previous) writeJson(join(p.state, "installed.json"), m.previous);
	else rmrf(join(p.state, "installed.json"));
	return `Restored ${Object.keys(m.files).length} path(s) from ${cur.backup}.`;
}

function pruneEmpty(root: string, rel: string): void {
	while (rel && rel !== ".") {
		const d = join(root, rel);
		if (!existsSync(d) || readdirSync(d).length) return;
		rmdirSync(d);
		rel = dirname(rel);
	}
}

export interface LibraryBackup {
	created: string;
	job: string;
	backup: string;
	existed: boolean;
	/** Non-fatal merge notes (e.g. an entry retired mid-job was not resurrected). */
	warnings?: string[];
}

export function lastLibraryBackup(p: Paths): LibraryBackup | null {
	return readJson<LibraryBackup | null>(join(p.state, "library-backup.json"), null);
}

function activeEntryDirs(libDir: string): Set<string> {
	const out = new Set<string>();
	if (!existsSync(libDir)) return out;
	for (const name of readdirSync(libDir)) {
		if (name === "_archive" || name === "_edits") continue;
		const full = join(libDir, name);
		if (statSync(full).isDirectory() && existsSync(join(full, "EXPERIENCE.md"))) out.add(name);
	}
	return out;
}

function dirDigest(root: string): string {
	const parts: string[] = [];
	const walk = (d: string, prefix: string) => {
		for (const name of readdirSync(d).sort()) {
			const full = join(d, name);
			const rel = prefix ? `${prefix}/${name}` : name;
			if (statSync(full).isDirectory()) walk(full, rel);
			else parts.push(`${rel}\0${sha256(readFileSync(full))}`);
		}
	};
	if (existsSync(root)) walk(root, "");
	return sha256(parts.join("\n"));
}

function mergeStats(live: EntryStats, staged: EntryStats): EntryStats {
	const uniqBy = <T>(xs: T[], key: (x: T) => string): T[] => {
		const seen = new Set<string>();
		const out: T[] = [];
		for (const x of xs) {
			const k = key(x);
			if (seen.has(k)) continue;
			seen.add(k);
			out.push(x);
		}
		return out;
	};
	return {
		...staged,
		...(staged.baseline ?? live.baseline ? { baseline: staged.baseline ?? live.baseline } : {}),
		uses: uniqBy([...(live.uses ?? []), ...(staged.uses ?? [])], (u) => `${u.job}\0${u.task}\0${u.at}`),
		liveUses: uniqBy([...(live.liveUses ?? []), ...(staged.liveUses ?? [])], (u) => `${u.at}\0${u.sessionId ?? ""}`).slice(-50),
		revisions: uniqBy([...(live.revisions ?? []), ...(staged.revisions ?? [])], (r) => `${r.job}\0${r.task}\0${r.at}`),
	};
}

function findStagedRetireReason(stagingDir: string, entry: string): string {
	const arch = join(stagingDir, "_archive");
	if (!existsSync(arch)) return "retired by /learn";
	const candidates = readdirSync(arch)
		.filter((n) => n === entry || n.startsWith(`${entry}.v`))
		.sort();
	for (const name of [...candidates].reverse()) {
		const st = readJson<Partial<EntryStats>>(join(arch, name, "stats.json"), {});
		if (st.retiredReason) return st.retiredReason;
	}
	return "retired by /learn";
}

function mergeEditsDir(liveDir: string, baseDir: string, stagingDir: string): void {
	const stagedEdits = join(stagingDir, "_edits");
	if (!existsSync(stagedEdits)) return;
	type EditRec = { job: string; at: string; rows: ReflectEditRow[] };
	const liveEdits = join(liveDir, "_edits");
	const baseEdits = join(baseDir, "_edits");
	mkdirp(liveEdits);
	for (const f of readdirSync(stagedEdits).sort()) {
		if (!f.endsWith(".json")) continue;
		const baseRecs = readJson<EditRec[]>(join(baseEdits, f), []);
		const stagedRecs = readJson<EditRec[]>(join(stagedEdits, f), []);
		const baseKeys = new Set(baseRecs.map((r) => `${r.job}\0${r.at}`));
		const added = stagedRecs.filter((r) => !baseKeys.has(`${r.job}\0${r.at}`));
		if (!added.length) continue;
		const livePath = join(liveEdits, f);
		const liveRecs = readJson<EditRec[]>(livePath, []);
		const liveKeys = new Set(liveRecs.map((r) => `${r.job}\0${r.at}`));
		const merged = [...liveRecs, ...added.filter((r) => !liveKeys.has(`${r.job}\0${r.at}`))];
		writeJson(livePath, merged);
	}
}

/**
 * Commit a staged Experience Library to `<state>/library`, backing up the previous library
 * first so `/learn undo` can restore it.
 *
 * When `opts.baseDir` (a snapshot of `<state>/library` taken at job start) is supplied,
 * merges ONLY the entries and `_edits` changed during this job so concurrent additions,
 * live-use stats, or mid-job retirements in `<state>/library` are preserved.
 */
export function commitLibrary(p: Paths, stagingDir: string, job: string, opts: { baseDir?: string } = {}): LibraryBackup {
	const liveDir = join(p.state, "library");
	const existed = existsSync(liveDir);
	let backup = join(p.state, "backups", `lib-${stamp()}`);
	for (let i = 2; existsSync(backup); i++) backup = join(p.state, "backups", `lib-${stamp()}-${i}`);
	if (existed) {
		mkdirp(dirname(backup));
		cpSync(liveDir, backup, { recursive: true });
	}
	const warnings: string[] = [];
	if (opts.baseDir) {
		mkdirp(liveDir);
		const baseEntries = activeEntryDirs(opts.baseDir);
		const stagedEntries = activeEntryDirs(stagingDir);
		const liveEntries = activeEntryDirs(liveDir);
		const liveLib = new Library(liveDir);

		// 1. Retire entries that this job retired (only if still active in live).
		for (const e of baseEntries) {
			if (!stagedEntries.has(e) && liveEntries.has(e)) {
				liveLib.retire(e, findStagedRetireReason(stagingDir, e));
			}
		}

		// 2. Apply newly added or modified entries without resurrecting entries retired mid-job.
		for (const e of stagedEntries) {
			const wasInBase = baseEntries.has(e);
			const stagedPath = join(stagingDir, e);
			const livePath = join(liveDir, e);
			if (!wasInBase) {
				const priorLiveStats = existsSync(join(livePath, "stats.json")) ? liveLib.stats(e) : null;
				rmrf(livePath);
				cpSync(stagedPath, livePath, { recursive: true });
				if (priorLiveStats) {
					const stagedStats = readJson<EntryStats>(join(stagedPath, "stats.json"), priorLiveStats);
					writeJson(join(livePath, "stats.json"), mergeStats(priorLiveStats, stagedStats));
				}
				continue;
			}
			// Present in both base and staging: only apply if this job actually modified it.
			if (dirDigest(join(opts.baseDir, e)) === dirDigest(stagedPath)) continue;
			if (!liveEntries.has(e)) {
				warnings.push(`skipped updating "${e}" because it was retired while /learn was running`);
				continue;
			}
			const priorLiveStats = liveLib.stats(e);
			rmrf(livePath);
			cpSync(stagedPath, livePath, { recursive: true });
			const stagedStats = readJson<EntryStats>(join(stagedPath, "stats.json"), priorLiveStats);
			writeJson(join(livePath, "stats.json"), mergeStats(priorLiveStats, stagedStats));
		}

		// 3. Merge newly recorded `_edits/<task>.json` entries.
		mergeEditsDir(liveDir, opts.baseDir, stagingDir);

		// 4. Rebuild INDEX.md from the merged live library.
		liveLib.writeIndex();
	} else {
		rmrf(liveDir);
		if (existsSync(stagingDir)) {
			mkdirp(dirname(liveDir));
			cpSync(stagingDir, liveDir, { recursive: true });
		}
	}
	const rec: LibraryBackup = {
		created: new Date().toISOString(),
		job,
		backup,
		existed,
		...(warnings.length ? { warnings } : {}),
	};
	writeJson(join(p.state, "library-backup.json"), rec);
	return rec;
}

/** Restore the Experience Library from its last `/learn` backup. */
export function undoLibrary(p: Paths): string | null {
	const rec = lastLibraryBackup(p);
	if (!rec) return null;
	const liveDir = join(p.state, "library");
	if (rec.existed && !existsSync(rec.backup)) return `Library backup not found at ${rec.backup}; nothing changed.`;
	rmrf(liveDir);
	if (rec.existed) {
		mkdirp(dirname(liveDir));
		cpSync(rec.backup, liveDir, { recursive: true });
	}
	rmrf(join(p.state, "library-backup.json"));
	return rec.existed ? `Restored your Experience Library from ${rec.backup}.` : "Removed the last saved library entries (library was previously empty).";
}
