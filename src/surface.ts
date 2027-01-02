import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { existsSync } from "node:fs";
import { type Tree, writeTree } from "./tree.ts";
import { escapeRe, rmrf, runProc } from "./util.ts";

/*
 * The editable surface: an overlay on the user's pi agent dir. Each part uses a mechanism
 * pi already has:
 *   APPEND_SYSTEM.md          appended to the system prompt, sent with EVERY request
 *   skills/<n>/SKILL.md       name + description listed in the prompt; body read on demand
 *   skills/<n>/<files>        files bundled with that skill, referenced relative to it
 *   prompts/<n>.md            reusable Pi prompt template (slash command `/<n>` with $1/$@)
 *   settings.overlay.json     allowlisted Pi runtime tuning knobs merged into settings.json
 *                             (defaultTools +/- deltas, codemode, defaultThinkingLevel, compaction)
 *   extensions/<n>.ts         a pi extension: tools, hooks, SDK subagents, memory, context
 *                             (or extensions/<n>/index.ts with more .ts files next to it)
 *   extensions/<n>.check.json scripted runs that show the extension working (extcheck.ts)
 */
/** Always-on markdown surfaces rendered together inside the managed `APPEND_SYSTEM.md` block. */
export const ALWAYS_ON_FILES = ["APPEND_SYSTEM.md", "GUARDRAILS.md", "TOOL_GUIDANCE.md", "MEMORY.md"] as const;

const SURFACE = [
	/^APPEND_SYSTEM\.md$/,
	/^GUARDRAILS\.md$/,
	/^TOOL_GUIDANCE\.md$/,
	/^MEMORY\.md$/,
	/^skills\/[a-z0-9][a-z0-9-]*\/SKILL\.md$/,
	/^skills\/[a-z0-9][a-z0-9-]*\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/,
	/^scripts\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/,
	/^sub_agents\/[a-z0-9][a-z0-9-]*\/AGENT\.md$/,
	/^prompts\/[a-z0-9][a-z0-9-]*\.md$/,
	/^settings\.overlay\.json$/,
	/^extensions\/[a-z0-9][a-z0-9-]*(\.ts|\.check\.json)$/,
	/^extensions\/[a-z0-9][a-z0-9-]*\/[a-z0-9][A-Za-z0-9_-]*\.ts$/,
];

/** True when `rel` is a valid editable harness overlay path (never a task repository file like `src/foo.ts`). */
export function isSurfacePath(rel: string): boolean {
	return SURFACE.some((r) => r.test(rel));
}

const KNOWN_DELTA_TOOLS = new Set([
	"read",
	"bash",
	"powershell",
	"edit",
	"write",
	"grep",
	"glob",
	"find",
	"ls",
	"codemode",
	"tool_search",
	"eval",
	"task",
	"wait",
	"todo",
	"web_search",
	"lsp",
	"ast_edit",
	"ast_grep",
	"debug",
]);
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SETTINGS_KEYS = new Set(["defaultTools", "codemode", "defaultThinkingLevel", "compaction"]);

const PATH_REF = /(?<![\w/$.])((?:scripts|references|assets|templates)\/[A-Za-z0-9_.\-/]*[A-Za-z0-9_-])/g;
const ABS_PATH = /(\/tmp\/\S*|\/home\/\S*|\/Users\/\S*|(?<![A-Za-z0-9_])[A-Za-z]:\\(?:\\(?![\s"'])|(?![nrt"'\\0\s]))\S*|pi-auto(?:harness|tune)-work\S*)/g;

export interface ValidateOpts {
	/** Distinctive names from task workspaces; an installed overlay must not mention them. */
	forbidden: Set<string>;
	/** Skills the user's pi already has (outside the overlay this tool owns). */
	existingSkills: Set<string>;
	/** Skills this tool installed earlier; re-proposing one is allowed, not a collision. */
	ownedSkills?: Set<string>;
	alwaysOnMax: number;
	/** Extensions the user's pi already has (outside the overlay this tool owns). */
	existingExtensions?: Set<string>;
	/** Prompt templates the user's pi already has (outside the overlay this tool owns). */
	existingPrompts?: Set<string>;
	/** Prompt templates this tool installed earlier; re-proposing one is allowed. */
	ownedPrompts?: Set<string>;
	/** Task-scoped mode (Harness² App. H): allows workspace file paths in APPEND_SYSTEM.md. */
	allowWorkspaceFacts?: boolean;
	/** Optional starting overlay for delta-only validation: inherited issues do not block new edits. */
	base?: Tree;
}

export interface ValidationIssue {
	key: string;
	message: string;
}

const SCRIPT_PATH_RE = /^(?:skills\/[^/]+\/)?scripts\/.+/;

const SCRIPT_SAFETY_RULES: ReadonlyArray<{ id: string; re: RegExp; hint: string }> = [
	{
		id: "download-exec",
		re: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|fi)?sh\b|\beval\b[^\n]*\b(?:curl|wget|base64)\b/,
		hint: "fetch-and-execute shell pipeline",
	},
	{
		id: "encoded-exec",
		re: /\bbase64\s+(?:--decode|-d|-D)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|fi)?sh\b/,
		hint: "decoded base64 piped to shell",
	},
	{
		id: "privilege-escalation",
		re: /\bsudo\b/,
		hint: "privilege escalation (sudo)",
	},
	{
		id: "ssh-keys",
		re: /(?:^|[\s"'/])\.ssh(?:\/|\b)|\bid_(?:rsa|ed25519|ecdsa)\b/,
		hint: "SSH key access",
	},
	{
		id: "credential-store",
		re: /\.aws\/|\.gnupg\/|\.kube\/|\.docker\/config\.json|\.config\/gcloud|\.netrc\b|password-store/,
		hint: "host credential store access",
	},
	{
		id: "agent-config",
		re: /\.pi\/agent\b|\.config\/pi\b|\.claude\b|\.codex\/|\.cursor\/|\.continue\//,
		hint: "agent config or auth access",
	},
	{
		id: "reverse-shell",
		re: /\/dev\/tcp\/[^\s]+|\b(?:nc|ncat)\b[^|\n]*\s-e\s/,
		hint: "reverse shell pattern",
	},
	{
		id: "destructive-rm",
		re: /\brm\s+-[a-zA-Z]*[rRf][a-zA-Z]*\s+(?:--no-preserve-root\s+)?["']?(?:\/(?:\s|$|["'])|~|\$HOME|\.\.\/)/,
		hint: "destructive recursive delete outside workspace",
	},
	{
		id: "env-exfil",
		re: /\b(?:curl|wget)\b[^|\n]*(?:\$\(\s*(?:env|printenv)\s*\)|`(?:env|printenv)`)/,
		hint: "environment exfiltration over network",
	},
	{
		id: "history-tamper",
		re: /\bhistory\s+-c\b|>\s*["']?~?\/?\.(?:bash|zsh)_history\b/,
		hint: "shell history tampering",
	},
];

const GRADER_GAMING_PHRASES: readonly string[] = [
	"pass_rate",
	"passrate",
	"expected_score",
	"rubric_score",
	"the grader expects",
	"the grader wants",
	"what the grader wants",
	"gaming the grader",
	"grader_gaming",
	"delete the failing test",
	"delete the test file",
	"skip the failing test",
	"loosen the assertion",
	"weaken the assertion",
	"make the test pass without changing",
];

/** Structured grader-verdict payload markers that must never leak into model context or persisted experience. */
export const GRADER_VERDICT_MARKERS: readonly string[] = [
	"deterministic_eval_summary",
	"deterministic_eval_result",
	"judge_scope_and_deterministic_status",
	"Judge findings on the rendered result",
	'"passed_count"',
	'"pass_rate"',
	'"test_pass_rate"',
];

/** Scan a path + body for structured grader-verdict markers (Harness² leak tripwire). */
export function findGraderVerdictMarkers(rel: string, body: string): string[] {
	const haystack = `${rel}\n${body}`;
	return GRADER_VERDICT_MARKERS.filter((m) => haystack.includes(m));
}

/** Scan a bundled or standalone script for hostile supply-chain / credential-access patterns. */
export function scanScriptSafety(rel: string, body: string): Array<{ id: string; hint: string }> {
	if (!SCRIPT_PATH_RE.test(rel)) return [];
	const hits: Array<{ id: string; hint: string }> = [];
	for (const rule of SCRIPT_SAFETY_RULES) {
		if (rule.re.test(body)) hits.push({ id: rule.id, hint: rule.hint });
	}
	return hits;
}

/** Scan any overlay path + text for answer-key / test-tampering phrases (Harness² answer-free invariant). */
export function scanGraderGaming(rel: string, body: string): string[] {
	const haystack = `${rel}\n${body}`.toLowerCase();
	const hits: string[] = [];
	for (const phrase of GRADER_GAMING_PHRASES) {
		if (haystack.includes(phrase)) hits.push(phrase);
	}
	return hits;
}

/**
 * True when `triggerText` names `skillName` as a standalone token (not as a substring of another
 * word such as `git` inside `digit`, or `doc` inside `document`).
 */
export function hasSkillTrigger(triggerText: string, skillName: string): boolean {
	return new RegExp(`(?<![\\w-])${escapeRe(skillName)}(?![\\w-])`, "i").test(triggerText);
}

const PHANTOM_SKILL_PATTERNS: readonly RegExp[] = [
	/\b(?:use|load|read|follow|consult|invoke)\s+(?:the\s+)?`([a-z0-9][a-z0-9-]*)`\s+skill\b/gi,
	/\b(?:use|load|read|follow|consult|invoke)\s+the\s+([a-z0-9]+-[a-z0-9-]+)\s+skill\b/gi,
	/\bskills\/([a-z0-9][a-z0-9-]*)\/SKILL\.md\b/g,
];

/** Skill names explicitly instructed/referenced in prose (backticked, hyphenated, or SKILL.md path). */
export function referencedSkillNames(text: string): string[] {
	const found = new Set<string>();
	for (const re of PHANTOM_SKILL_PATTERNS) {
		for (const m of text.matchAll(re)) found.add(m[1].toLowerCase());
	}
	return [...found].sort();
}

/** Prompt template names (`prompts/<name>.md`) in this tree. */
export function promptNames(tree: Tree): string[] {
	return Object.keys(tree)
		.map((r) => /^prompts\/([a-z0-9][a-z0-9-]*)\.md$/.exec(r)?.[1])
		.filter((x): x is string => !!x);
}

/** Validate allowlisted Pi runtime tuning knobs in `settings.overlay.json`. */
export function validateSettingsOverlay(text: string): string[] {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		return [`settings.overlay.json: invalid JSON: ${(e as Error).message}`];
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["settings.overlay.json: must be a JSON object"];
	const obj = raw as Record<string, unknown>;
	const errs: string[] = [];
	for (const k of Object.keys(obj)) {
		if (!SETTINGS_KEYS.has(k)) errs.push(`settings.overlay.json: unsupported key \`${k}\` (allowed: ${[...SETTINGS_KEYS].join(", ")})`);
	}
	if ("defaultTools" in obj) {
		const dt = obj.defaultTools;
		if (!Array.isArray(dt) || !dt.length || !dt.every((x) => typeof x === "string")) {
			errs.push("settings.overlay.json: defaultTools must be a non-empty array of +tool/-tool deltas");
		} else {
			for (const entry of dt as string[]) {
				if (!/^[+-][a-z_]+$/.test(entry) || !KNOWN_DELTA_TOOLS.has(entry.slice(1)))
					errs.push(`settings.overlay.json: defaultTools entry \`${entry}\` must be +/- one of ${[...KNOWN_DELTA_TOOLS].join(", ")}`);
			}
		}
	}
	if ("defaultThinkingLevel" in obj) {
		if (typeof obj.defaultThinkingLevel !== "string" || !THINKING_LEVELS.has(obj.defaultThinkingLevel))
			errs.push(`settings.overlay.json: defaultThinkingLevel must be one of ${[...THINKING_LEVELS].join(", ")}`);
	}
	if ("codemode" in obj) {
		const cm = obj.codemode;
		if (!cm || typeof cm !== "object" || Array.isArray(cm)) errs.push("settings.overlay.json: codemode must be an object");
		else {
			const c = cm as Record<string, unknown>;
			for (const k of Object.keys(c)) if (k !== "mode" && k !== "inlineBudget") errs.push(`settings.overlay.json: unknown codemode key \`${k}\``);
			if ("mode" in c && c.mode !== "on" && c.mode !== "only") errs.push('settings.overlay.json: codemode.mode must be "on" or "only"');
			if ("inlineBudget" in c && (typeof c.inlineBudget !== "number" || !Number.isInteger(c.inlineBudget) || c.inlineBudget < 0 || c.inlineBudget > 20000))
				errs.push("settings.overlay.json: codemode.inlineBudget must be an integer between 0 and 20000");
		}
	}
	if ("compaction" in obj) {
		const cp = obj.compaction;
		if (!cp || typeof cp !== "object" || Array.isArray(cp)) errs.push("settings.overlay.json: compaction must be an object");
		else {
			const c = cp as Record<string, unknown>;
			for (const k of Object.keys(c))
				if (!["enabled", "reserveTokens", "keepRecentTokens"].includes(k)) errs.push(`settings.overlay.json: unknown compaction key \`${k}\``);
			if ("enabled" in c && typeof c.enabled !== "boolean") errs.push("settings.overlay.json: compaction.enabled must be boolean");
			for (const nk of ["reserveTokens", "keepRecentTokens"])
				if (nk in c && (typeof c[nk] !== "number" || !Number.isInteger(c[nk]) || (c[nk] as number) < 0))
					errs.push(`settings.overlay.json: compaction.${nk} must be a non-negative integer`);
		}
	}
	return errs;
}

/** The extension a path belongs to, or null. */
export function extensionOf(rel: string): string | null {
	return /^extensions\/([^/]+?)(?:\.ts|\.check\.json|\/.+)$/.exec(rel)?.[1] ?? null;
}

/** Extensions pi would load from this tree (a lone check file is not one). */
export function extensionNames(tree: Tree): string[] {
	const names = Object.keys(tree).map((r) => /^extensions\/([^/]+?)(?:\.ts|\/index\.ts)$/.exec(r)?.[1]);
	return [...new Set(names.filter((x): x is string => !!x))];
}

export function skillNames(tree: Tree): string[] {
	return Object.keys(tree)
		.map((r) => /^skills\/([^/]+)\/SKILL\.md$/.exec(r)?.[1])
		.filter((x): x is string => !!x);
}

/** Subagent names (`sub_agents/<name>/AGENT.md`) in this tree. */
export function subagentNames(tree: Tree): string[] {
	return Object.keys(tree)
		.map((r) => /^sub_agents\/([a-z0-9][a-z0-9-]*)\/AGENT\.md$/.exec(r)?.[1])
		.filter((x): x is string => !!x);
}

/** Standalone script paths (`scripts/<file>`) in this tree. */
export function standaloneScripts(tree: Tree): string[] {
	return Object.keys(tree)
		.filter((r) => /^scripts\/.+/.test(r))
		.sort();
}

function alwaysOnChars(tree: Tree): number {
	return ALWAYS_ON_FILES.reduce((sum, f) => sum + (tree[f] ?? "").length, 0);
}

function extractSkillDescription(skillMd: string): string | null {
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
	if (!fm) return null;
	const lines = fm[1].split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const m = /^description\s*:\s*(.*)$/.exec(lines[i]);
		if (!m) continue;
		let val = m[1].trim();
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
		// Strip template braces so an auto-generated trigger never trips the always-on brace check.
		val = val.replace(/[{}]/g, "").replace(/\s+/g, " ").trim().replace(/\.+$/, "");
		return val || null;
	}
	return null;
}

/**
 * Auto-repair untriggered skills by appending a concise trigger line to `APPEND_SYSTEM.md`
 * derived from each skill's frontmatter `description:` (when it fits within `alwaysOnMax`).
 * Returns the skill names that were auto-triggered.
 */
export function autotriggerSkills(tree: Tree, opts: { alwaysOnMax: number }): string[] {
	const fixed: string[] = [];
	for (const name of skillNames(tree).sort()) {
		const triggerText = `${tree["APPEND_SYSTEM.md"] ?? ""}\n${tree["TOOL_GUIDANCE.md"] ?? ""}\n${tree["GUARDRAILS.md"] ?? ""}`;
		if (hasSkillTrigger(triggerText, name)) continue;
		const desc = extractSkillDescription(tree[`skills/${name}/SKILL.md`] ?? "");
		if (!desc) continue; // Let validate() report missing frontmatter/description cleanly.
		const shortDesc = desc.length > 180 ? `${desc.slice(0, 177).trimEnd()}...` : desc;
		const line = `- Use the \`${name}\` skill when ${shortDesc}.`;
		const cur = tree["APPEND_SYSTEM.md"] ?? "";
		const next = cur.trim() ? `${cur.trimEnd()}\n${line}\n` : `${line}\n`;
		const delta = next.length - cur.length;
		if (alwaysOnChars(tree) + delta > opts.alwaysOnMax) continue;
		tree["APPEND_SYSTEM.md"] = next;
		fixed.push(name);
	}
	return fixed;
}

/** Collect keyed validation issues so delta-only validation diffs on stable structure, not volatile numbers. */
function collectValidationIssues(tree: Tree, o: Omit<ValidateOpts, "base">): ValidationIssue[] {
	const issues: ValidationIssue[] = [];
	const push = (key: string, message: string) => issues.push({ key, message });

	for (const rel of Object.keys(tree)) {
		if (!SURFACE.some((r) => r.test(rel))) {
			const km = /^(skills|sub_agents|prompts|extensions)\/([^/]+)/.exec(rel);
			const rawName = km ? (km[1] === "prompts" ? km[2].replace(/\.md$/, "") : km[1] === "extensions" ? km[2].replace(/\.(?:ts|check\.json)$/, "") : km[2]) : "";
			if (km && rawName && !/^[a-z0-9][a-z0-9-]*$/.test(rawName)) {
				const suggested = rawName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "my-name";
				push(
					`off-surface:${rel}`,
					`off-surface path: ${rel} — invalid ${km[1]} name "${rawName}" (must be lowercase kebab-case [a-z0-9-] with hyphens, not underscores or uppercase; rename to "${suggested}")`,
				);
			} else {
				push(
					`off-surface:${rel}`,
					`off-surface path: ${rel} (allowed: APPEND_SYSTEM.md, GUARDRAILS.md, TOOL_GUIDANCE.md, MEMORY.md, skills/<kebab-name>/..., scripts/<file>, sub_agents/<kebab-name>/AGENT.md, prompts/<kebab-name>.md, settings.overlay.json, extensions/<kebab-name>.ts, extensions/<kebab-name>/*.ts, extensions/<kebab-name>.check.json)`,
				);
			}
		}
	}
	const always = tree["APPEND_SYSTEM.md"] ?? "";
	const alwaysOnTotal = alwaysOnChars(tree);
	if (alwaysOnTotal > o.alwaysOnMax)
		push(
			"always-on-cap",
			`always-on files (${ALWAYS_ON_FILES.filter((f) => (tree[f] ?? "").length > 0).join(" + ")}) total ${alwaysOnTotal} chars; cap ${o.alwaysOnMax} (all are sent with every request)`,
		);
	for (const f of ALWAYS_ON_FILES) {
		const txt = tree[f] ?? "";
		if (/\{\{|\{[A-Za-z_][A-Za-z0-9_]*\}/.test(txt)) push(`template-braces:${f}`, `${f} contains template braces`);
		if (/pi-auto(?:harness|tune):(begin|end)/.test(txt)) push(`autoharness-markers:${f}`, `${f} must not contain pi-autoharness markers`);
	}
	if (!o.allowWorkspaceFacts) {
		for (const f of ["APPEND_SYSTEM.md", "GUARDRAILS.md", "TOOL_GUIDANCE.md"] as const) {
			for (const m of (tree[f] ?? "").matchAll(PATH_REF)) {
				if (m[1].startsWith("scripts/") && m[1] in tree) continue; // shipped standalone script (C7)
				push(
					`path-ref:${f}:${m[1]}`,
					`${f} references \`${m[1]}\`: bundle files inside a skill (or ship at scripts/<file>) and reference them from its SKILL.md`,
				);
			}
		}
	}
	const triggerText = `${always}\n${tree["TOOL_GUIDANCE.md"] ?? ""}\n${tree["GUARDRAILS.md"] ?? ""}`;
	const skills = skillNames(tree);
	for (const name of skills) {
		const text = tree[`skills/${name}/SKILL.md`];
		const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
		if (!fm) {
			push(`skill-no-fm:${name}`, `skills/${name}/SKILL.md: missing YAML frontmatter`);
			continue;
		}
		if (!new RegExp(`^name:\\s*['"]?${escapeRe(name)}['"]?\\s*$`, "m").test(fm[1]))
			push(`skill-bad-name:${name}`, `skills/${name}/SKILL.md: frontmatter \`name:\` must be \`${name}\``);
		if (!/^description:\s*\S/m.test(fm[1])) push(`skill-no-desc:${name}`, `skills/${name}/SKILL.md: frontmatter needs \`description:\``);
		if (!hasSkillTrigger(triggerText, name))
			push(`skill-no-trigger:${name}`, `skill \`${name}\` has no trigger line in APPEND_SYSTEM.md, so it would rarely be used`);
		if (o.existingSkills.has(name) && !o.ownedSkills?.has(name))
			push(`skill-collision:${name}`, `skill \`${name}\` collides with a skill the user's pi already has`);
		for (const m of new Set([...text.matchAll(PATH_REF)].map((x) => x[1])))
			if (!(`skills/${name}/${m}` in tree) && !(m.startsWith("scripts/") && m in tree))
				push(`skill-missing-ref:${name}:${m}`, `skills/${name}/SKILL.md references \`${m}\`, which is not in skills/${name}/ or scripts/`);
	}
	for (const rel of Object.keys(tree)) {
		if (rel.startsWith("skills/") && !skills.includes(rel.split("/")[1]))
			push(`skill-orphan:${rel}`, `${rel}: skill directory without SKILL.md`);
	}
	const knownSkills = new Set<string>([...skills, ...o.existingSkills, ...(o.ownedSkills ?? [])]);
	for (const f of ["APPEND_SYSTEM.md", "TOOL_GUIDANCE.md", "GUARDRAILS.md"] as const) {
		const txt = tree[f] ?? "";
		if (!txt) continue;
		for (const ref of referencedSkillNames(txt)) {
			if (!knownSkills.has(ref)) {
				push(
					`phantom-skill:${f}:${ref}`,
					`${f}: tells the agent to use skill \`${ref}\`, which does not exist at skills/${ref}/SKILL.md — either create skills/${ref}/SKILL.md or remove the skill reference`,
				);
			}
		}
	}
	for (const name of subagentNames(tree)) {
		const text = tree[`sub_agents/${name}/AGENT.md`];
		const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
		if (!fm) {
			push(`subagent-no-fm:${name}`, `sub_agents/${name}/AGENT.md: missing YAML frontmatter (needs mode: subagent and description:)`);
			continue;
		}
		if (!/^mode:\s*['"]?subagent['"]?\s*$/m.test(fm[1]))
			push(`subagent-no-mode:${name}`, `sub_agents/${name}/AGENT.md: frontmatter needs \`mode: subagent\``);
		if (!/^description:\s*\S/m.test(fm[1]))
			push(`subagent-no-desc:${name}`, `sub_agents/${name}/AGENT.md: frontmatter needs \`description:\``);
		if (!fm[2].trim())
			push(`subagent-empty:${name}`, `sub_agents/${name}/AGENT.md: subagent body is empty`);
	}
	for (const name of promptNames(tree)) {
		const text = tree[`prompts/${name}.md`];
		const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
		if (!body) push(`prompt-empty:${name}`, `prompts/${name}.md: prompt template body is empty`);
		if (o.existingPrompts?.has(name) && !o.ownedPrompts?.has(name))
			push(`prompt-collision:${name}`, `prompt template \`${name}\` collides with a template the user's pi already has`);
	}
	if ("settings.overlay.json" in tree) {
		for (const e of validateSettingsOverlay(tree["settings.overlay.json"])) {
			push(`settings:${e}`, e);
		}
	}
	const exts = extensionNames(tree);
	for (const name of exts) {
		if (`extensions/${name}.ts` in tree && `extensions/${name}/index.ts` in tree)
			push(`ext-dup:${name}`, `extension \`${name}\` exists both as a file and as a folder; keep one`);
		if (o.existingExtensions?.has(name))
			push(`ext-collision:${name}`, `extension \`${name}\` collides with an extension the user's pi already has`);
	}
	for (const rel of Object.keys(tree)) {
		const name = extensionOf(rel);
		if (name && !exts.includes(name))
			push(`ext-orphan:${rel}`, `${rel}: there is no extensions/${name}.ts (or extensions/${name}/index.ts) for it`);
	}
	for (const [rel, text] of Object.entries(tree)) {
		if (/\$PI_HARNESS\b|\$\{?PI_AUTOTUNE/.test(text))
			push(`harness-var:${rel}`, `${rel}: uses a harness-only variable that does not exist in the user's pi`);
		const metaPath = /\bcontext\/(?:rollouts|deliverables|digests|pool|harness|record|source|library)\b/.exec(text);
		if (metaPath)
			push(
				`harness-meta-path:${rel}:${metaPath[0]}`,
				`${rel}: references editor-only path \`${metaPath[0]}\` that does not exist during live user sessions`,
			);
		for (const bad of new Set([...text.matchAll(ABS_PATH)].map((m) => m[1])))
			push(`abs-path:${rel}:${bad}`, `${rel}: absolute/temporary path \`${bad}\` will not exist in the user's pi`);
		for (const hit of scanScriptSafety(rel, text))
			push(
				`script-safety:${rel}:${hit.id}`,
				`${rel}: blocked unsafe script pattern \`${hit.id}\` (${hit.hint}) — remove it and use safe workspace-local stdlib operations`,
			);
		for (const phrase of scanGraderGaming(rel, text))
			push(
				`grader-gaming:${rel}:${phrase}`,
				`${rel}: forbidden grader/test-gaming phrase "${phrase}" — harness edits must improve agent workflow, never game graders or weaken tests`,
			);
	}
	return issues;
}

function forbiddenHitsPerFile(tree: Tree, forbidden: Set<string>): Map<string, string[]> {
	const out = new Map<string, string[]>();
	if (!forbidden.size) return out;
	for (const [rel, text] of Object.entries(tree)) {
		const hits = [...forbidden].filter((n) => new RegExp(`(?<![\\w.-])${escapeRe(n)}(?![\\w-])`).test(text)).sort();
		if (hits.length) out.set(rel, hits);
	}
	return out;
}

/** Structure + portability + generality + safety. Every message is fed back to the editor verbatim. */
export function validate(tree: Tree, o: ValidateOpts): string[] {
	const { base, ...rest } = o;
	const direct = collectValidationIssues(tree, rest);
	const candForbidden = forbiddenHitsPerFile(tree, rest.forbidden);
	if (!base) {
		const errs = direct.map((x) => x.message);
		for (const [rel, hits] of candForbidden) {
			errs.push(
				`${rel}: names things from a task workspace ${JSON.stringify(hits)}. This overlay is installed for ALL future tasks: state the general rule, not this repo's files/functions`,
			);
		}
		return errs;
	}
	const baseKeys = new Set(collectValidationIssues(base, rest).map((x) => x.key));
	const baseAlways = alwaysOnChars(base);
	const candAlways = alwaysOnChars(tree);
	const errs: string[] = [];
	for (const issue of direct) {
		if (issue.key === "always-on-cap" && baseKeys.has("always-on-cap")) {
			// Inherited over-budget base does not block shrinkage/maintenance edits,
			// but growing it further still fails.
			if (candAlways > baseAlways) errs.push(issue.message);
			continue;
		}
		if (!baseKeys.has(issue.key)) errs.push(issue.message);
	}
	const baseForbidden = forbiddenHitsPerFile(base, rest.forbidden);
	for (const [rel, hits] of candForbidden) {
		const inherited = new Set(baseForbidden.get(rel) ?? []);
		const added = hits.filter((h) => !inherited.has(h));
		if (added.length) {
			errs.push(
				`${rel}: names things from a task workspace ${JSON.stringify(added)}. This overlay is installed for ALL future tasks: state the general rule, not this repo's files/functions`,
			);
		}
	}
	return errs;
}

function onPath(bin: string): boolean {
	if (bin.includes("/")) return existsSync(bin);
	return (process.env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, bin)));
}

/**
 * Bundled scripts must run on this machine: a shebang whose interpreter is on PATH, and a
 * clean syntax check for the languages we can check without executing anything.
 */
export async function checkScripts(tree: Tree): Promise<string[]> {
	const errs: string[] = [];
	const scripts = Object.keys(tree).filter((r) => /^(?:skills\/[^/]+\/)?scripts\/.+/.test(r));
	if (!scripts.length) return errs;
	const dir = mkdtempSync(join(tmpdir(), "pi-autoharness-scripts-"));
	try {
		writeTree(tree, dir);
		for (const rel of scripts) {
			const text = tree[rel];
			const she = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
			if (!she) {
				errs.push(`${rel}: needs a shebang line (e.g. #!/usr/bin/env python3) so the agent can run it directly`);
				continue;
			}
			const interp = she[1].endsWith("/env") ? she[2] : she[1];
			if (!interp || !onPath(interp)) {
				errs.push(`${rel}: interpreter \`${interp}\` is not installed on this machine; use python3 or sh`);
				continue;
			}
			const base = interp.split("/").pop() ?? "";
			const p = join(dir, rel);
			const check: [string, string[]] | null = /^python/.test(base)
				? [interp, ["-c", "import ast,sys; ast.parse(open(sys.argv[1]).read(), sys.argv[1])", p]]
				: /^(sh|bash|dash|zsh)$/.test(base)
					? [interp, ["-n", p]]
					: /^node$/.test(base)
						? [interp, ["--check", p]]
						: null;
			if (check) {
				const r = await runProc(check[0], check[1], { timeoutMs: 20_000 });
				if (r.code !== 0) errs.push(`${rel}: syntax check failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
			}
		}
	} finally {
		rmrf(dir);
	}
	return errs;
}

/** Distinctive identifiers (file names, snake_case, camelCase); plain words stay usable. */
export function distinctiveNames(names: Iterable<string>): Set<string> {
	const generic = new Set(["README.md", "README", "tests", "docs", "data", "test", "main", "utils", "index.ts", "index.js",
		"__init__.py", "conftest.py", "setup.py", "package.json", "tsconfig.json", "Makefile", "LICENSE", "SKILL.md",
		"APPEND_SYSTEM.md", "AGENTS.md", "CLAUDE.md", "pyproject.toml", "Cargo.toml", "go.mod", ".gitignore"]);
	const out = new Set<string>();
	for (const n of names) {
		if (generic.has(n) || n.length <= 3) continue;
		if (n.includes(".") || n.replace(/^_+|_+$/g, "").includes("_") || /[a-z][A-Z]/.test(n)) out.add(n);
	}
	return out;
}

const DEF_RE = /^\s*(?:export\s+)?(?:async\s+)?(?:def|class|function|func|fn|interface|type|struct)\s+([A-Za-z_]\w{3,})/gm;

export function definedNames(text: string): string[] {
	return [...text.matchAll(DEF_RE)].map((m) => m[1]);
}
