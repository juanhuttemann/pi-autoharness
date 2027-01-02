import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import type { NormalizedBuildSystemPromptOptions, Skill } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Library, RetrievedEntry } from "./library.ts";

const formatSkillsForPromptSafe = (skills: Skill[], reader: "read" | "bash" | "indirect" = "read"): string => {
	const fn = (piCodingAgent as { formatSkillsForPrompt?: (s: Skill[], r?: string) => string }).formatSkillsForPrompt;
	if (typeof fn === "function") {
		try {
			const res = fn(skills, reader);
			if (typeof res === "string" && res.trim()) return res;
		} catch {
			/* fall through to plain XML skill list */
		}
	}
	if (!skills.length) return "";
	const items = skills.map(
		(s) => `  <skill>\n    <name>${s.name}</name>\n    <description>${s.description}</description>\n    <location>${s.filePath}</location>\n  </skill>`,
	);
	return `<available_skills>\n${items.join("\n")}\n</available_skills>`;
};

function makeSyntheticSourceInfo(filePath: string) {
	const fn = (piCodingAgent as { createSyntheticSourceInfo?: typeof piCodingAgent.createSyntheticSourceInfo }).createSyntheticSourceInfo;
	if (typeof fn === "function") {
		return fn(filePath, {
			source: "pi-autoharness",
			scope: "user",
			origin: "package",
			baseDir: dirname(filePath),
		});
	}
	return {
		path: filePath,
		source: "pi-autoharness",
		scope: "user" as const,
		origin: "package" as const,
		baseDir: dirname(filePath),
	};
}

export interface RetrieveOpts {
	maxEntries?: number;
	minLexicalScore?: number;
	minMatchedTokens?: number;
	/** Minimum TF-IDF cosine similarity required (prevents long-prompt false positives; default 0.12). */
	minSimilarity?: number;
	maxChars?: number;
	/** Skill names already loaded in Pi so retrieved entries never collide with user skills. */
	existingSkillNames?: Set<string>;
	/** Include matched library `extensions/*.ts` for scoped runtime dispatch (default false). */
	enableExtensions?: boolean;
}

export interface RetrievedExtension {
	entry: string;
	name: string;
	filePath: string;
}

export interface RetrievedSubagent {
	entry: string;
	name: string;
	description: string;
	filePath: string;
}

export interface PromptInjection {
	entries: string[];
	skills: Skill[];
	extensions: RetrievedExtension[];
	subagents: RetrievedSubagent[];
	sectionText: string;
	scores: RetrievedEntry[];
}

export interface ParsedExperience {
	supportedComponents: Set<string>;
	unsupportedComponents: Set<string>;
	lessons: string[];
}

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "dist", "build", "target", "__pycache__", ".cache"]);
const GENERIC_ANCHOR_WORDS = new Set([
	"general", "recovery", "recover", "repair", "fix", "bug", "debug", "debugging", "workflow",
	"coding", "code", "tooling", "tool", "tools", "data", "file", "files", "script", "scripts",
	"error", "errors", "test", "tests", "task", "tasks", "artifact", "artifacts", "handling",
	"format", "json", "text", "check", "verify", "validation", "helper", "utils", "common",
	"encoded", "corrupt", "corrupted", "damaged", "missing", "order", "orders", "record", "records",
]);

function entryAnchorTokens(domain: string, harness: Record<string, string>): string[] {
	const raw: string[] = [domain];
	for (const rel of Object.keys(harness)) {
		const sm = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
		if (sm) raw.push(sm[1]);
		const em = /^extensions\/([^/]+?)(?:\.ts|\/index\.ts)$/.exec(rel);
		if (em) raw.push(em[1]);
	}
	const anchors = new Set<string>();
	for (const chunk of raw) {
		for (const w of chunk.toLowerCase().split(/[^a-z0-9]+/)) {
			if (w.length < 3 || GENERIC_ANCHOR_WORDS.has(w)) continue;
			anchors.add(w);
		}
	}
	return [...anchors];
}

function queryMatchesAnyAnchor(queryLower: string, anchors: string[]): boolean {
	if (!anchors.length) return true;
	for (const a of anchors) {
		const stem = a.length > 4 && a.endsWith("s") ? a.slice(0, -1) : a;
		if (new RegExp(`(?<![a-z0-9])${stem}[a-z0-9]{0,3}(?![a-z0-9])`, "i").test(queryLower)) return true;
	}
	return false;
}
const GUIDANCE_ORDER = ["APPEND_SYSTEM.md", "GUARDRAILS.md", "TOOL_GUIDANCE.md", "MEMORY.md"] as const;
const COMPONENT_RE =
	/(?:APPEND_SYSTEM|GUARDRAILS|TOOL_GUIDANCE|MEMORY)\.md|skills\/[a-z0-9-]+\/SKILL\.md|sub_agents\/[a-z0-9-]+\/AGENT\.md|scripts\/[^\s`'",)]+|extensions\/[a-z0-9-]+(?:\/[A-Za-z0-9_.-]+)?\.ts/g;
const NEGATIVE_COMPONENT_RE =
	/\b(?:not supported|unsupported|never exercised|never read|unexercised|not reusable|do not install|no observed effect|not adopted|keep out of an adopted)\b/i;
const META_LESSON_START_RE =
	/^(?:an?\s+)?(?:always-on|on-demand|one-line|narrow\s+`?tool_call`?|generic\b.*?\brule|skill\s+placed|skill\s+plus|before-settle|the\s+only\s+arm|extension\b)/i;
const META_TERM_RE =
	/\b(?:APPEND_SYSTEM\.md|GUARDRAILS\.md|TOOL_GUIDANCE\.md|MEMORY\.md|SKILL\.md|skillReads|rollout|probe|candidate|this_task_use\.json|before-settle|tool_call|turn_end|overlay|deliverable\.diff|ref1|dom1|inv1|mech1|final1)\b/i;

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

/** Split a markdown section's top-level bullet or numbered items into normalized single strings. */
function splitListItems(section: string): string[] {
	const items: string[] = [];
	let cur: string[] = [];
	for (const line of section.split(/\r?\n/)) {
		if (/^\s*(?:[-*]|\d+\.)\s+/.test(line)) {
			if (cur.length) items.push(cur.join(" ").replace(/\s+/g, " ").trim());
			cur = [line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim()];
		} else if (cur.length && line.trim()) {
			cur.push(line.trim());
		} else if (!line.trim() && cur.length) {
			items.push(cur.join(" ").replace(/\s+/g, " ").trim());
			cur = [];
		}
	}
	if (cur.length) items.push(cur.join(" ").replace(/\s+/g, " ").trim());
	return items.filter(Boolean);
}

/** Extract markdown sections keyed by lower-cased `## Heading` title. */
function markdownSections(md: string): Map<string, string> {
	const out = new Map<string, string>();
	let key = "";
	let buf: string[] = [];
	for (const line of md.split(/\r?\n/)) {
		const m = /^##\s+(.+?)\s*$/.exec(line);
		if (m) {
			if (key) out.set(key, buf.join("\n").trim());
			key = m[1].toLowerCase();
			buf = [];
		} else if (key) {
			buf.push(line);
		}
	}
	if (key) out.set(key, buf.join("\n").trim());
	return out;
}

/**
 * Parse an entry's `EXPERIENCE.md` for live worker retrieval:
 * - identifies components explicitly rejected/unsupported by reflection so dead prose is skipped,
 * - extracts clean, actionable worker-facing `## Lessons` (stripped of rollout/evidence meta-text).
 */
export function parseExperienceForLive(md: string): ParsedExperience {
	const supportedComponents = new Set<string>();
	const unsupportedComponents = new Set<string>();
	const lessons: string[] = [];
	if (!md.trim()) return { supportedComponents, unsupportedComponents, lessons };

	const secs = markdownSections(md);

	for (const item of splitListItems(secs.get("components") ?? "")) {
		const comps = [...new Set(item.match(COMPONENT_RE) ?? [])];
		if (!comps.length) continue;
		if (NEGATIVE_COMPONENT_RE.test(item)) {
			for (const c of comps) unsupportedComponents.add(c);
		} else {
			for (const c of comps) supportedComponents.add(c);
		}
	}

	for (const item of splitListItems(secs.get("unsupported") ?? "")) {
		if (/^none\.?$/i.test(item)) continue;
		const comps = [...new Set(item.match(COMPONENT_RE) ?? [])];
		for (const c of comps) {
			if (!supportedComponents.has(c)) unsupportedComponents.add(c);
		}
	}

	for (const item of splitListItems(secs.get("lessons") ?? "")) {
		// Strip rollout/evidence citations after "*Evidence:*" / "Evidence:" / "Confidence:"
		let lead = item
			.replace(/\s*(?:\*Evidence:\*|\*\*Evidence:\*\*|Evidence:)[\s\S]*$/i, "")
			.replace(/\s*(?:\*Confidence:\*|\*\*Confidence:\*\*|Confidence:)[\s\S]*$/i, "")
			.replace(/\*\*/g, "")
			.replace(/\s+/g, " ")
			.trim();
		if (!lead) continue;
		if (META_LESSON_START_RE.test(lead)) continue;
		// Keep only sentences free of Harness² meta-terms (rollouts, probes, harness filenames)
		const cleanSentences = lead
			.split(/(?<=[.!?])\s+/)
			.map((s) => s.trim())
			.filter((s) => s && !META_TERM_RE.test(s) && !/\b(?:finish hook|harness|skill(?:'s)?|guardrail)\b/i.test(s));
		lead = cleanSentences.join(" ").trim();
		if (lead.length >= 16) lessons.push(lead);
	}

	return { supportedComponents, unsupportedComponents, lessons };
}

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

/** Parse `description` from a `sub_agents/<name>/AGENT.md` YAML frontmatter block. */
export function parseSubagentMeta(agentMd: string, fallbackName: string): { name: string; description: string } {
	const fm = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(agentMd);
	let description = "";
	if (fm) {
		const m = /^description\s*:\s*(.*)$/m.exec(fm[1]);
		if (m) description = m[1].trim().replace(/^["']|["']$/g, "");
	}
	if (!description) {
		const body = agentMd.replace(/^---[\s\S]*?---\s*/, "").trim();
		description = body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 180) || `Subagent role ${fallbackName}`;
	}
	return { name: fallbackName, description };
}

/** Return supported extension entrypoints (`extensions/<name>.ts` or `extensions/<name>/index.ts`). */
function supportedExtensionEntries(
	h: Record<string, string>,
	unsupported: Set<string>,
): Array<{ name: string; rel: string }> {
	const out: Array<{ name: string; rel: string }> = [];
	const seen = new Set<string>();
	for (const rel of Object.keys(h).sort()) {
		const m = /^extensions\/([a-z0-9][a-z0-9-]*)(?:\/index)?\.ts$/.exec(rel);
		if (!m) continue;
		const name = m[1];
		if (seen.has(name)) continue;
		if (
			unsupported.has(rel) ||
			unsupported.has(`extensions/${name}.ts`) ||
			unsupported.has(`extensions/${name}/index.ts`)
		) {
			continue;
		}
		seen.add(name);
		out.push({ name, rel });
	}
	return out;
}

/**
 * Task-conditioned library retrieval for normal Pi prompts (Harness² Fig. 7 / App. G):
 * returns matching native Pi `Skill` entries, optional scoped `extensions/*.ts`, supported
 * `sub_agents/<name>/AGENT.md` role files, and a compact guidance section ONLY when an entry
 * clears strict lexical overlap thresholds. Unrelated prompts get zero injection.
 */
export function retrieveForPrompt(
	lib: Library,
	prompt: string,
	cwd: string,
	opts: RetrieveOpts = {},
): PromptInjection {
	const empty: PromptInjection = { entries: [], skills: [], extensions: [], subagents: [], sectionText: "", scores: [] };
	const cleanPrompt = prompt.trim();
	if (!cleanPrompt) return empty;
	const active = lib.entries();
	if (!active.length) return empty;

	const maxEntries = opts.maxEntries ?? 2;
	const minLexical = opts.minLexicalScore ?? 1.8;
	const minMatched = opts.minMatchedTokens ?? 2;
	const minSimilarity = opts.minSimilarity ?? 0.12;
	const maxChars = opts.maxChars ?? 4000;
	const allowExtensions = Boolean(opts.enableExtensions);

	const wsCtx = workspaceContextTokens(cwd);
	const query = wsCtx ? `${cleanPrompt}\n${wsCtx}` : cleanPrompt;
	// Score ALL active entries before filtering so verbose off-domain entries that fail
	// similarity/injectability gates never push a crisp, high-similarity match out of top-K.
	const ranked = lib.retrieve(query);
	// Also score the prompt alone so workspace filenames can boost a real match,
	// never trigger a false positive when the prompt itself is unrelated (e.g. "fix README typo").
	const promptOnly = new Map(lib.retrieve(cleanPrompt).map((r) => [r.entry, r]));

	const editByComp = new Map(lib.editStats().map((s) => [s.component, s]));
	const queryLower = query.toLowerCase();
	let bestOverallSim = 0;
	const candidates: Array<{ r: RetrievedEntry; effSimilarity: number; effScore: number; exp: ParsedExperience }> = [];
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
		const h = lib.harness(r.entry);
		const st = lib.stats(r.entry);
		const anchors = entryAnchorTokens(st.domain, h);
		const anchorHit = queryMatchesAnyAnchor(queryLower, anchors);
		const singleRareMatch = effMatched === 1 && effLexical >= minLexical * 1.35 && anchorHit;
		if (effLexical < minLexical || effSimilarity < minSimilarity || (effMatched < minMatched && !singleRareMatch)) continue;
		if (effScore <= 0) continue;

		// Track dominant similarity across ALL matching entries (including experience-only ones)
		// so a weak off-domain bystander cannot hijack a prompt clearly owned by another entry.
		if (effSimilarity > bestOverallSim) bestOverallSim = effSimilarity;

		// Skip reflection-only entries with no supported injectable components, and entries whose
		// probed reuse history (containment > 0) or dedicated components are net-negative.
		// At scale (15-30+ entries), 1-2 generic words like "package"+"json" or "daemon"+"sockets"
		// can exceed 0.18 cosine on short prompts; require a domain anchor unless broad multi-token
		// body overlap (>= 4 matched tokens AND >= 0.18 similarity) proves genuine relevance (e.g.
		// CJK prompts matching an ASCII domain slug, or rich domain vocabulary like Go/FakeClock).
		if (anchors.length > 0 && !anchorHit && !(effMatched >= 4 && effSimilarity >= Math.max(minSimilarity * 1.5, 0.18))) {
			continue;
		}
		const exp = parseExperienceForLive(lib.experience(r.entry));
		const hasSupportedGuidance = GUIDANCE_ORDER.some((f) => Boolean(h[f]?.trim()) && !exp.unsupportedComponents.has(f));
		const hasSupportedSkillOrScript = Object.keys(h).some(
			(rel) =>
				(/^skills\/[^/]+\/SKILL\.md$/.test(rel) || rel.startsWith("scripts/")) &&
				!exp.unsupportedComponents.has(rel),
		);
		const hasSupportedSubagent = Object.keys(h).some(
			(rel) => /^sub_agents\/[a-z0-9][a-z0-9-]*\/AGENT\.md$/.test(rel) && !exp.unsupportedComponents.has(rel),
		);
		const hasExtension = allowExtensions && supportedExtensionEntries(h, exp.unsupportedComponents).length > 0;
		const hasInjectable = hasSupportedGuidance || hasSupportedSkillOrScript || hasSupportedSubagent || hasExtension;
		if (!hasInjectable) continue;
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

		candidates.push({ r, effSimilarity, effScore, exp });
	}
	// Rank passing matches by cosine similarity first (length-invariant across terse vs verbose
	// EXPERIENCE.md files), breaking ties by lexical+track score.
	candidates.sort((a, b) => b.effSimilarity - a.effSimilarity || b.effScore - a.effScore);
	// Drop weak secondary bystanders when a dominant #1 match exists (even if the #1 match is
	// experience-only); keep genuinely co-relevant entries within 45% of top similarity.
	const topSim = Math.max(bestOverallSim, candidates[0]?.effSimilarity ?? 0);
	const picked = candidates
		.filter((c) => c.effSimilarity >= topSim * 0.45)
		.slice(0, maxEntries);

	if (!picked.length) return empty;

	const seenSkills = new Set<string>(opts.existingSkillNames ?? []);
	const skills: Skill[] = [];
	const extensions: RetrievedExtension[] = [];
	const subagents: RetrievedSubagent[] = [];
	const blocks: string[] = [];
	const pickedEntries: RetrievedEntry[] = [];

	for (const { r, exp } of picked) {
		const entry = r.entry;
		const h = lib.harness(entry);
		const st = lib.stats(entry);
		const entryHarnessDir = join(lib.dir, entry, "harness");
		let entryContributed = false;

		// 1. Mount supported skills natively (Pi lists only name + description until the model reads SKILL.md).
		const entrySkills: Skill[] = [];
		for (const rel of Object.keys(h).sort()) {
			const sm = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
			if (!sm || exp.unsupportedComponents.has(rel)) continue;
			const meta = parseSkillMeta(h[rel], sm[1]);
			if (seenSkills.has(meta.name)) continue;
			const filePath = join(entryHarnessDir, rel);
			if (!existsSync(filePath)) continue;
			seenSkills.add(meta.name);
			const skill: Skill = {
				name: meta.name,
				description: meta.description,
				filePath,
				baseDir: dirname(filePath),
				sourceInfo: makeSyntheticSourceInfo(filePath),
				disableModelInvocation: false,
			};
			skills.push(skill);
			entrySkills.push(skill);
			entryContributed = true;
		}

		// 2. Collect supported adopted extensions when enabled (dispatched per-prompt by LibraryExtensionHost).
		if (allowExtensions) {
			for (const { name, rel } of supportedExtensionEntries(h, exp.unsupportedComponents)) {
				const filePath = join(entryHarnessDir, rel);
				if (!existsSync(filePath)) continue;
				extensions.push({ entry, name, filePath });
				entryContributed = true;
			}
		}

		// 2b. Collect supported subagent role definitions (`sub_agents/<name>/AGENT.md`).
		const entrySubagents: RetrievedSubagent[] = [];
		for (const rel of Object.keys(h).sort()) {
			const am = /^sub_agents\/([a-z0-9][a-z0-9-]*)\/AGENT\.md$/.exec(rel);
			if (!am || exp.unsupportedComponents.has(rel)) continue;
			const filePath = join(entryHarnessDir, rel);
			if (!existsSync(filePath)) continue;
			const meta = parseSubagentMeta(h[rel], am[1]);
			const sa: RetrievedSubagent = { entry, name: meta.name, description: meta.description, filePath };
			subagents.push(sa);
			entrySubagents.push(sa);
			entryContributed = true;
		}

		// 3. Collect verified worker-facing lessons + supported guidance files + on-disk helper script paths.
		const parts: string[] = [];
		if (entrySkills.length) {
			parts.push(
				`Matched skill${entrySkills.length > 1 ? "s" : ""} (read with the \`read\` tool first before acting): ${entrySkills.map((s) => `\`${s.name}\` (\`${s.filePath}\`)`).join(", ")}`,
			);
		}
		if (entrySubagents.length) {
			parts.push(
				`Matched subagent role${entrySubagents.length > 1 ? "s" : ""} (delegate bounded read-only audits via the active subagent tool or inspect AGENT.md): ${entrySubagents.map((a) => `\`${a.name}\` (\`${a.filePath}\` — ${a.description})`).join(", ")}`,
			);
		}
		if (exp.lessons.length) {
			parts.push(`Key lessons from prior runs (verify in this workspace):\n${exp.lessons.map((l) => `- ${l}`).join("\n")}`);
		}
		const unsupportedSkillNames = new Set(
			[...exp.unsupportedComponents]
				.map((rel) => /^skills\/([^/]+)\/SKILL\.md$/.exec(rel)?.[1])
				.filter((n): n is string => Boolean(n)),
		);
		for (const f of GUIDANCE_ORDER) {
			// Keep APPEND_SYSTEM.md when the entry mounts a supported skill so its skill trigger survives.
			if (exp.unsupportedComponents.has(f) && !(f === "APPEND_SYSTEM.md" && entrySkills.length > 0)) continue;
			let body = h[f]?.trim();
			if (body && unsupportedSkillNames.size > 0) {
				// Strip dangling bullet/lines pointing to skills that were dropped as unsupported.
				const dropSkillRe = new RegExp(
					`(?:\\b(?:use|load|read|follow|consult|invoke)\\s+(?:the\\s+)?[\`"]?(?:${[...unsupportedSkillNames].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[\`"]?\\s+skill\\b)`,
					"i",
				);
				const lines = body.split(/\r?\n/);
				const kept: string[] = [];
				let skippingContinuation = false;
				for (const line of lines) {
					if (dropSkillRe.test(line)) {
						skippingContinuation = /^\s*[-*]\s+/.test(line);
						continue;
					}
					if (skippingContinuation) {
						if (/^\s{2,}\S/.test(line) && !/^\s*[-*#]/.test(line)) continue;
						skippingContinuation = false;
					}
					kept.push(line);
				}
				body = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
			}
			if (body) parts.push(body);
		}
		const supportedSkillDirs = new Set(entrySkills.map((s) => s.name));
		const scripts = Object.keys(h)
			.filter((rel) => {
				if (exp.unsupportedComponents.has(rel)) return false;
				if (rel.startsWith("scripts/")) return true;
				const sm = /^skills\/([^/]+)\/scripts\/.+/.exec(rel);
				return Boolean(sm && supportedSkillDirs.has(sm[1]));
			})
			.sort()
			.map((rel) => join(entryHarnessDir, rel))
			.filter((p) => existsSync(p));
		if (scripts.length) {
			parts.push(`Helper scripts on disk (run via bash with exact absolute path; inspect before running if unsure): ${scripts.map((p) => `\`${p}\``).join(", ")}`);
		}
		if (parts.length) {
			blocks.push(`### ${entry} (${st.domain})\n${parts.join("\n\n")}`);
			entryContributed = true;
		}
		if (entryContributed) pickedEntries.push(r);
	}

	let sectionText = "";
	if (blocks.length) {
		const header =
			"Relevant lessons retrieved from your pi-autoharness Experience Library. Treat details from prior tasks as hypotheses to verify in this repo, not facts.\n\n";
		const body = blocks.join("\n\n");
		const full = header + body;
		sectionText = full.length <= maxChars ? full : `${full.slice(0, Math.max(0, maxChars - 18)).trimEnd()}\n\n…(truncated)`;
	}

	if (!skills.length && !extensions.length && !subagents.length && !sectionText) return empty;

	return {
		entries: pickedEntries.map((p) => p.entry),
		skills,
		extensions,
		subagents,
		sectionText,
		scores: pickedEntries,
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
		options.sections["pi-autoharness-library"] = inj.sectionText;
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
				const formatted = formatSkillsForPromptSafe(addedSkills, reader).trim();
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
			extra.push(`<pi-autoharness-library>\n${inj.sectionText}\n</pi-autoharness-library>`);
		}
		if (extra.length) {
			options.forceSystemPrompt = `${options.forceSystemPrompt.trimEnd()}\n\n${extra.join("\n\n")}`;
		}
	}
}

/**
 * Render a self-contained prompt block for hosts (such as Oh My Pi `omp`) whose
 * `before_agent_start` event passes `systemPrompt: string[] | string` instead of
 * upstream Pi's mutable `systemPromptOptions`.
 *
 * Avoids emitting a `<skills>` tag so `omp`'s built-in `skill://<name>` directive
 * does not cause a failed `read skill://...` call on library skills that live under
 * `pi-autoharness/library/` rather than `omp`'s discovered `skills/` directory.
 */
export function formatPromptInjectionBlock(
	inj: PromptInjection,
	activeTools?: Array<{ name: string; description: string }>,
): string {
	if (!inj.entries.length) return "";
	const parts: string[] = [];
	if (inj.skills.length) {
		const skillLines = inj.skills.map(
			(s) => `- \`${s.name}\`: ${s.description} (open with \`read\` using the full leading-slash absolute path \`${s.filePath}\` verbatim, NOT \`skill://\`)`,
		);
		parts.push(`Matched library skills (open with \`read\` using the exact leading-slash absolute path below, not \`skill://\`):\n${skillLines.join("\n")}`);
	}
	if (activeTools?.length) {
		const toolLines = activeTools.map((t) => `- \`${t.name}\`${t.description ? `: ${t.description}` : ""}`);
		parts.push(
			`Active library bash tool commands (run inside \`bash\` — call \`<tool> --help\` first if unsure of flags; do NOT call as top-level JSON tools):\n${toolLines.join("\n")}`,
		);
	}
	if (inj.sectionText) {
		parts.push(inj.sectionText);
	}
	return parts.length ? `<pi-autoharness-library>\n${parts.join("\n\n")}\n</pi-autoharness-library>` : "";
}
