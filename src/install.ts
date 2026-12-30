import { copyFileSync, cpSync, existsSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyOverlay, BEGIN, END, liveBlock, renderAlwaysBlock, stripOwned } from "./agentdir.ts";
import { type Installed, loadInstalled, type Paths } from "./config.ts";
import { SUBAGENT_RUNNER_FILE } from "./subagent-runner.ts";
import { ALWAYS_ON_FILES, subagentNames } from "./surface.ts";
import type { Tree } from "./tree.ts";
import { mkdirp, readJson, rmrf, stamp, writeJson } from "./util.ts";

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
}

export function lastLibraryBackup(p: Paths): LibraryBackup | null {
	return readJson<LibraryBackup | null>(join(p.state, "library-backup.json"), null);
}

/**
 * Commit a staged Experience Library to `<state>/library`, backing up the previous library
 * first so `/learn undo` can restore it.
 */
export function commitLibrary(p: Paths, stagingDir: string, job: string): LibraryBackup {
	const liveDir = join(p.state, "library");
	const existed = existsSync(liveDir);
	let backup = join(p.state, "backups", `lib-${stamp()}`);
	for (let i = 2; existsSync(backup); i++) backup = join(p.state, "backups", `lib-${stamp()}-${i}`);
	if (existed) {
		mkdirp(dirname(backup));
		cpSync(liveDir, backup, { recursive: true });
	}
	rmrf(liveDir);
	if (existsSync(stagingDir)) {
		mkdirp(dirname(liveDir));
		cpSync(stagingDir, liveDir, { recursive: true });
	}
	const rec: LibraryBackup = { created: new Date().toISOString(), job, backup, existed };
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
