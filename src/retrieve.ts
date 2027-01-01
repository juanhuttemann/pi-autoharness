import {
	createSyntheticSourceInfo,
	formatSkillsForPrompt,
	type NormalizedBuildSystemPromptOptions,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Library, RetrievedEntry } from "./library.ts";

export interface RetrieveOpts {
	maxEntries?: number;
	minLexicalScore?: number;
	minMatchedTokens?: number;
	/** Minimum TF-IDF cosine similarity required (prevents long-prompt false positives; default 0.12). */
	minSimilarity?: number;
	maxChars?: number;
	/** Skill names already loaded in Pi so retrieved entries never collide with user skills. */
	existingSkillNames?: Set<string>;
}

export interface PromptInjection {
	entries: string[];
	skills: Skill[];
	sectionText: string;
	scores: RetrievedEntry[];
}

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "dist", "build", "target", "__pycache__", ".cache"]);
const GUIDANCE_ORDER = ["APPEND_SYSTEM.md", "GUARDRAILS.md", "TOOL_GUIDANCE.md", "MEMORY.md"] as const;

const LANG_HINTS: Record<string, string> = {
	"go.mod": "golang go",
	"package.json": "javascript typescript node npm",
	"tsconfig.json": "typescript",
	"pyproject.toml": "python pytest",
	"requirements.txt": "python",
	"Cargo.toml": "rust cargo",
	"Gemfile": "ruby",
	"pom.xml": "java maven",
	"build.gradle": "java gradle",
};

/**
 * Lightweight, sub-millisecond workspace signals from top-level filenames and manifests.
 * Helps short user prompts (e.g. "fix the scheduler race") match domain-relevant library entries
 * without making any extra model calls.
 */
export function workspaceContextTokens(cwd: string): string {
	if (!cwd || !existsSync(cwd)) return "";
	try {
		const names = readdirSync(cwd)
			.filter((n) => !SKIP_DIRS.has(n) && !n.startsWith("."))
			.slice(0, 40);
		const parts: string[] = [];
		for (const n of names) {
			parts.push(n);
			if (LANG_HINTS[n]) parts.push(LANG_HINTS[n]);
		}
		return parts.join(" ");
	} catch {
		return "";
	}
}

/** Parse `name` and `description` from a SKILL.md YAML frontmatter block. */
export function parseSkillMeta(skillMd: string, fallbackName: string): { name: string; description: string } {
	const fm = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
	let name = fallbackName;
	let description = "";
	if (fm) {
		const lines = fm[1].split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const m = /^(name|description)\s*:\s*(.*)$/.exec(lines[i]);
			if (!m) continue;
			const key = m[1];
			let val = m[2].trim();
			if (val === "|" || val === ">") {
				const block: string[] = [];
				while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
					i++;
					block.push(lines[i].trim());
				}
				val = block.join(" ");
			} else {
				val = val.replace(/^["']|["']$/g, "");
			}
			if (key === "name" && val) name = val;
			else if (key === "description" && val) description = val;
		}
	}
	if (!description) {
		const body = skillMd.replace(/^---[\s\S]*?---\s*/, "").trim();
		description = body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 180) || `Learned skill ${name}`;
	}
	return { name, description };
}

/**
 * Task-conditioned library retrieval for normal Pi prompts (Harness² Fig. 7 / App. G):
 * returns matching native Pi `Skill` entries and a compact guidance section ONLY when an entry
 * clears strict lexical overlap thresholds. Unrelated prompts get zero injection.
 */
export function retrieveForPrompt(
	lib: Library,
	prompt: string,
	cwd: string,
	opts: RetrieveOpts = {},
): PromptInjection {
	const empty: PromptInjection = { entries: [], skills: [], sectionText: "", scores: [] };
	const cleanPrompt = prompt.trim();
	if (!cleanPrompt) return empty;
	const active = lib.entries();
	if (!active.length) return empty;

	const maxEntries = opts.maxEntries ?? 2;
	const minLexical = opts.minLexicalScore ?? 1.8;
	const minMatched = opts.minMatchedTokens ?? 2;
	const minSimilarity = opts.minSimilarity ?? 0.12;
	const maxChars = opts.maxChars ?? 4000;

	const wsCtx = workspaceContextTokens(cwd);
	const query = wsCtx ? `${cleanPrompt}\n${wsCtx}` : cleanPrompt;
	// Score ALL active entries before filtering so verbose off-domain entries that fail
	// similarity/injectability gates never push a crisp, high-similarity match out of top-K.
	const ranked = lib.retrieve(query);
	// Also score the prompt alone so workspace filenames can boost a real match,
	// never trigger a false positive when the prompt itself is unrelated (e.g. "fix README typo").
	const promptOnly = new Map(lib.retrieve(cleanPrompt).map((r) => [r.entry, r]));

	const editByComp = new Map(lib.editStats().map((s) => [s.component, s]));
	const candidates: Array<{ r: RetrievedEntry; effSimilarity: number; effScore: number }> = [];
	for (const r of ranked) {
		const pMatch = promptOnly.get(r.entry);
		if (!pMatch || pMatch.matchedTokens < 1) continue;
		if (pMatch.lexical < minLexical * 0.45) continue;
		// Workspace context may boost a real prompt match, never dilute it below prompt-only relevance.
		const effLexical = Math.max(r.lexical, pMatch.lexical);
		const effSimilarity = Math.max(r.similarity, pMatch.similarity);
		const effMatched = Math.max(r.matchedTokens, pMatch.matchedTokens);
		const effScore = Math.max(r.score, pMatch.score);
		// Strict precision gate: require real length-normalized lexical overlap and cosine
		// similarity, never track-record boost or long-prompt word accumulation alone.
		const singleRareMatch = effMatched === 1 && effLexical >= minLexical * 1.35;
		if (effLexical < minLexical || effSimilarity < minSimilarity || (effMatched < minMatched && !singleRareMatch)) continue;
		if (effScore <= 0) continue;

		// Skip reflection-only entries with no injectable harness components, and entries whose
		// probed reuse history (containment > 0) or dedicated components are net-negative.
		const h = lib.harness(r.entry);
		const hasInjectable =
			GUIDANCE_ORDER.some((f) => Boolean(h[f]?.trim())) ||
			Object.keys(h).some((rel) => /^skills\/[^/]+\/SKILL\.md$/.test(rel) || rel.startsWith("scripts/"));
		if (!hasInjectable) continue;
		const st = lib.stats(r.entry);
		const triedUses = st.uses.filter((u) => u.containment > 0);
		const reused = triedUses.length;
		const kept = triedUses.filter((u) => u.kept).length;
		if (reused >= 2 && kept === 0) continue;
		const netHurt = Object.keys(h).some((comp) => {
			if (comp === "APPEND_SYSTEM.md") return false;
			const es = editByComp.get(comp);
			return !!es && es.hurt >= 2 && es.hurt > es.helped;
		});
		if (netHurt) continue;

		candidates.push({ r, effSimilarity, effScore });
	}
	// Rank passing matches by cosine similarity first (length-invariant across terse vs verbose
	// EXPERIENCE.md files), breaking ties by lexical+track score.
	candidates.sort((a, b) => b.effSimilarity - a.effSimilarity || b.effScore - a.effScore);
	const picked = candidates.slice(0, maxEntries).map((c) => c.r);

	if (!picked.length) return empty;

	const seenSkills = new Set<string>(opts.existingSkillNames ?? []);
	const skills: Skill[] = [];
	const blocks: string[] = [];

	for (const r of picked) {
		const entry = r.entry;
		const h = lib.harness(entry);
		const st = lib.stats(entry);
		const entryHarnessDir = join(lib.dir, entry, "harness");

		// 1. Mount skills natively (Pi lists only name + description until the model reads SKILL.md).
		for (const rel of Object.keys(h).sort()) {
			const sm = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
			if (!sm) continue;
			const meta = parseSkillMeta(h[rel], sm[1]);
			if (seenSkills.has(meta.name)) continue;
			const filePath = join(entryHarnessDir, rel);
			if (!existsSync(filePath)) continue;
			seenSkills.add(meta.name);
			skills.push({
				name: meta.name,
				description: meta.description,
				filePath,
				baseDir: dirname(filePath),
				sourceInfo: createSyntheticSourceInfo(filePath, {
					source: "pi-autotune",
					scope: "user",
					origin: "package",
					baseDir: dirname(filePath),
				}),
				disableModelInvocation: false,
			});
		}

		// 2. Collect concise guidance text + on-disk helper script paths.
		const parts: string[] = [];
		for (const f of GUIDANCE_ORDER) {
			const body = h[f]?.trim();
			if (body) parts.push(body);
		}
		const scripts = Object.keys(h)
			.filter((rel) => rel.startsWith("scripts/"))
			.sort()
			.map((rel) => join(entryHarnessDir, rel))
			.filter((p) => existsSync(p));
		if (scripts.length) {
			parts.push(`Reference scripts on disk (inspect before running): ${scripts.map((p) => `\`${p}\``).join(", ")}`);
		}
		if (parts.length) {
			blocks.push(`### ${entry} (${st.domain})\n${parts.join("\n\n")}`);
		}
	}

	let sectionText = "";
	if (blocks.length) {
		const header =
			"Relevant lessons retrieved from your pi-autotune Experience Library. Treat details from prior tasks as hypotheses to verify in this repo, not facts.\n\n";
		const body = blocks.join("\n\n");
		const full = header + body;
		sectionText = full.length <= maxChars ? full : `${full.slice(0, Math.max(0, maxChars - 18)).trimEnd()}\n\n…(truncated)`;
	}

	if (!skills.length && !sectionText) return empty;

	return {
		entries: picked.map((p) => p.entry),
		skills,
		sectionText,
		scores: picked,
	};
}

/**
 * Mutate a Pi run's `systemPromptOptions` in place for this run only (Pi resets run options in
 * `finally` after the run finishes, so injections never leak into unrelated prompts).
 */
export function applyPromptInjection(options: NormalizedBuildSystemPromptOptions, inj: PromptInjection): void {
	if (!inj.entries.length) return;
	const existing = new Set(options.skills.map((s) => s.name));
	const addedSkills: Skill[] = [];
	for (const skill of inj.skills) {
		if (!existing.has(skill.name)) {
			options.skills.push(skill);
			existing.add(skill.name);
			addedSkills.push(skill);
		}
	}
	if (inj.sectionText) {
		options.sections["pi-autotune-library"] = inj.sectionText;
	}
	// If an earlier before_agent_start extension already set `forceSystemPrompt` (e.g. by returning
	// `{ systemPrompt: ... }`), Pi's forced-prompt projection sends ONLY `forceSystemPrompt` on the
	// wire and ignores structured `options.skills` / `options.sections` edits. Mirror our additions
	// into `forceSystemPrompt` too so retrieved skills and lessons always reach the model.
	if (options.forceSystemPrompt !== undefined) {
		const extra: string[] = [];
		if (addedSkills.length) {
			const declaredTools = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
			const readers = ["read", "bash"] as const;
			const reader =
				readers.find((tool) => declaredTools.includes(tool)) ??
				(readers.some((tool) => options.selectedTools.includes(tool)) ? "indirect" : undefined);
			if (reader) {
				const formatted = formatSkillsForPrompt(addedSkills, reader).trim();
				if (formatted) {
					const existingEnd = options.forceSystemPrompt.lastIndexOf("</available_skills>");
					const itemsMatch = /<available_skills>\r?\n([\s\S]*?)\r?\n<\/available_skills>/.exec(formatted);
					if (existingEnd !== -1 && itemsMatch) {
						options.forceSystemPrompt =
							`${options.forceSystemPrompt.slice(0, existingEnd)}${itemsMatch[1]}\n${options.forceSystemPrompt.slice(existingEnd)}`;
					} else {
						extra.push(`<skills>\n${formatted}\n</skills>`);
					}
				}
			}
		}
		if (inj.sectionText) {
			extra.push(`<pi-autotune-library>\n${inj.sectionText}\n</pi-autotune-library>`);
		}
		if (extra.length) {
			options.forceSystemPrompt = `${options.forceSystemPrompt.trimEnd()}\n\n${extra.join("\n\n")}`;
		}
	}
}
