import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { HEAVY } from "./snapshot.ts";
import { sha256, trunc } from "./util.ts";

/**
 * Harness-blind artifact renderer for Final Selection (Harness² §2.2.2 & Appendix H).
 *
 * Produces `context/candidates/<id>.md` containing ONLY what a run produced (deliverable diff
 * and rendered output artifacts) — NEVER the harness, diffs against base harness, rollouts,
 * turn counts, or tool telemetry.
 *
 * For binary office/PDF documents (`.pdf`, `.docx`, `.xlsx`, `.pptx`), attempts an optional
 * local parse via `@llamaindex/liteparse` when installed, falling back cleanly to metadata.
 */

const BINARY_DOC_EXTS = new Set([".pdf", ".docx", ".xlsx", ".pptx", ".doc", ".xls", ".ppt", ".odt", ".ods", ".odp"]);
const MAX_DIFF_CHARS = 36_000;
const MAX_DOC_CHARS = 16_000;

async function tryParseBinaryDoc(filePath: string): Promise<string | null> {
	try {
		// Optional local dependency (e.g. from pi-docparser / @llamaindex/liteparse).
		const modName = "@llamaindex/liteparse";
		const mod = (await import(modName).catch(() => null)) as
			| { LiteParse?: new () => { parse(path: string): Promise<{ text?: string } | string> }; parse?: (path: string) => Promise<{ text?: string } | string> }
			| null;
		if (!mod) return null;
		let parsed: { text?: string } | string | null = null;
		if (typeof mod.LiteParse === "function") {
			const parser = new mod.LiteParse();
			parsed = await parser.parse(filePath);
		} else if (typeof mod.parse === "function") {
			parsed = await mod.parse(filePath);
		}
		const text = typeof parsed === "string" ? parsed : parsed?.text;
		return text?.trim() ? trunc(text.trim(), MAX_DOC_CHARS) : null;
	} catch {
		return null;
	}
}

function listWorkspaceFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const name of readdirSync(d).sort()) {
			const p = join(d, name);
			const rel = relative(root, p).split(sep).join("/");
			if (HEAVY.test(rel)) continue;
			const st = lstatSync(p);
			if (st.isDirectory()) walk(p);
			else if (st.isFile()) out.push(rel);
		}
	};
	if (existsSync(root)) walk(root);
	return out;
}

/** Extract file paths touched in a unified diff (`+++ b/<path>`). */
function changedPathsInDiff(diff: string): string[] {
	const out = new Set<string>();
	for (const line of diff.split("\n")) {
		const m = /^\+\+\+\s+b\/(.+)$/.exec(line);
		if (m && m[1] !== "/dev/null") out.add(m[1].trim());
	}
	return [...out].sort();
}

/** Split a unified diff into per-file sections while preserving every file's header. */
interface FileDiffSection {
	path: string;
	added: number;
	removed: number;
	raw: string;
}

function splitDiffByFile(diff: string): FileDiffSection[] {
	const lines = diff.split("\n");
	const chunks: string[][] = [];
	let cur: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const isGitHdr = line.startsWith("diff --git ");
		const isPlainHdr =
			line.startsWith("--- ") &&
			i + 1 < lines.length &&
			lines[i + 1].startsWith("+++ ") &&
			!(cur.length && cur[cur.length - 1].startsWith("diff --git "));
		if ((isGitHdr || isPlainHdr) && cur.length) {
			chunks.push(cur);
			cur = [];
		}
		cur.push(line);
	}
	if (cur.length) chunks.push(cur);

	return chunks.map((chunk) => {
		let path = "(unknown)";
		let added = 0;
		let removed = 0;
		for (const l of chunk) {
			const m = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(l);
			if (m && m[1].trim() !== "/dev/null") {
				path = m[1].trim();
			} else if (path === "(unknown)") {
				const mOld = /^---\s+(?:a\/)?(.+)$/.exec(l);
				if (mOld && mOld[1].trim() !== "/dev/null") path = `${mOld[1].trim()} (deleted)`;
			}
			if (l.startsWith("+") && !l.startsWith("+++ ")) added++;
			else if (l.startsWith("-") && !l.startsWith("--- ")) removed++;
		}
		return { path, added, removed, raw: chunk.join("\n") };
	});
}

function formatBoundedDiff(sections: FileDiffSection[], maxChars: number): string {
	const full = sections.map((s) => s.raw).join("\n");
	if (full.length <= maxChars) return full;
	const perFile = Math.max(1_200, Math.floor(maxChars / Math.max(1, sections.length)));
	const out: string[] = [];
	let used = 0;
	for (const s of sections) {
		const lines = s.raw.split("\n");
		// Always preserve the diff/---/+++ header lines so file boundaries never fuse!
		let hdrEnd = 0;
		while (hdrEnd < lines.length && hdrEnd < 6 && !lines[hdrEnd].startsWith("@@ ")) hdrEnd++;
		const header = lines.slice(0, hdrEnd).join("\n");
		const body = lines.slice(hdrEnd).join("\n");
		const budget = Math.max(200, Math.min(perFile, maxChars - used));
		const piece = body.length + header.length + 1 <= budget
			? s.raw
			: `${header}\n${trunc(body, Math.max(200, budget - header.length - 1))}`;
		out.push(piece);
		used += piece.length + 1;
	}
	return out.join("\n");
}

export async function renderDeliverable(opts: {
	candidateId: string;
	deliverableDiff: string;
	workspaceDir?: string;
}): Promise<string> {
	const diff = opts.deliverableDiff.trim();
	const sections: string[] = [
		`# Candidate ${opts.candidateId} — Produced Deliverable`,
		"",
	];

	if (!diff || diff === "(no changes)") {
		sections.push("_No workspace file changes were produced._");
		return `${sections.join("\n")}\n`;
	}

	const fileDiffs = splitDiffByFile(diff);
	sections.push("## Changed Files", "");
	for (const f of fileDiffs) {
		sections.push(`- \`${f.path}\` (+${f.added} / -${f.removed})`);
	}
	sections.push("", "## Unified Diff Against Starting Workspace", "", "```diff", formatBoundedDiff(fileDiffs, MAX_DIFF_CHARS), "```");

	if (opts.workspaceDir && existsSync(opts.workspaceDir)) {
		const touched = changedPathsInDiff(diff);
		const allFiles = touched.length ? touched : listWorkspaceFiles(opts.workspaceDir);
		const docPaths = allFiles.filter((rel) => BINARY_DOC_EXTS.has(extname(rel).toLowerCase()) && existsSync(join(opts.workspaceDir!, rel)));
		if (docPaths.length) {
			sections.push("", "## Rendered Document Artifacts");
			for (const rel of docPaths.slice(0, 8)) {
				const abs = join(opts.workspaceDir, rel);
				const buf = readFileSync(abs);
				const parsed = await tryParseBinaryDoc(abs);
				sections.push("", `### \`${rel}\` (${buf.length} bytes, sha256:${sha256(buf).slice(0, 12)})`);
				if (parsed) {
					sections.push("", "```", parsed, "```");
				} else {
					sections.push("", "_Binary document present on disk (install `@llamaindex/liteparse` for rendered text extraction)._");
				}
			}
		}
	}

	return `${sections.join("\n")}\n`;
}
