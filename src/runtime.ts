import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { runProc } from "./util.ts";

/** Upstream Pi bare editor flags (no extensions, skills, prompts, MCP, or context files). */
export const PI_EDITOR_FLAGS = ["-na", "-nc", "--no-mcp", "-ne", "-ns", "-np"];
/** Upstream Pi read-only harness-blind selector flags. */
export const PI_SELECTOR_FLAGS = [...PI_EDITOR_FLAGS, "--tools", "read,grep,find,ls"];

/** Oh My Pi (`omp`) bare editor flags. */
export const OMP_EDITOR_FLAGS = [
	"--no-extensions",
	"--no-skills",
	"--no-rules",
	"--no-context-files",
	"--no-lsp",
	"--no-title",
	"--tools",
	"read,grep,glob,bash,edit,write",
];
/** Oh My Pi (`omp`) read-only harness-blind selector flags. */
export const OMP_SELECTOR_FLAGS = [
	"--no-extensions",
	"--no-skills",
	"--no-rules",
	"--no-context-files",
	"--no-lsp",
	"--no-title",
	"--tools",
	"read,grep,glob",
];

/** True when `cmd` invokes Oh My Pi (`omp`) rather than upstream Pi (`pi`). */
export function isOmpCommand(cmd: string[]): boolean {
	if (!cmd.length) return false;
	for (const tok of cmd.slice(0, 2)) {
		const base = basename(tok).toLowerCase().replace(/\.exe$/, "");
		if (base === "omp" || base.startsWith("omp-") || base.includes("oh-my-pi")) return true;
	}
	return false;
}

/** Editor/selector CLI flags matched to the active Pi/OMP command. */
export function editorFlagsFor(cmd: string[], opts?: { blindSelector?: boolean }): string[] {
	if (isOmpCommand(cmd)) return opts?.blindSelector ? [...OMP_SELECTOR_FLAGS] : [...OMP_EDITOR_FLAGS];
	return opts?.blindSelector ? [...PI_SELECTOR_FLAGS] : [...PI_EDITOR_FLAGS];
}

export interface ToolSummary {
	name: string;
	summary: string;
}

export interface SkillSummary {
	name: string;
	description: string;
}

/** Parse `# Tool: <name>` sections from `omp render-system --tool-prompts` into compact one-liners. */
export function parseOmpToolPrompts(text: string): ToolSummary[] {
	const out: ToolSummary[] = [];
	const sections = text.split(/^#\s+Tool:\s+/m).slice(1);
	for (const sec of sections) {
		const lines = sec.split(/\r?\n/);
		const name = (lines[0] ?? "").trim();
		if (!name) continue;
		const firstLine = lines
			.slice(1)
			.map((l) => l.trim())
			.find((l) => l && !l.startsWith("#") && !l.startsWith("```"));
		const summary = (firstLine ?? "").replace(/\s+/g, " ").slice(0, 140);
		out.push({ name, summary });
	}
	return out;
}

/**
 * Parse `omp render-system -p` to capture BOTH top-level built-in tools (`# Tool Inventory`)
 * AND bash-mounted extension/MCP/IDE tools (`# Tool Commands`, e.g. `lsp`, `debug`, `ast_edit`,
 * custom extension tools, and MCP tools that `--tool-prompts` omits).
 */
export function parseOmpRenderSystem(text: string): ToolSummary[] {
	const seen = new Map<string, string>();
	const invMatch = /^#\s+Tool Inventory\s*\r?\n([^\n#]+)/m.exec(text);
	if (invMatch) {
		for (const raw of invMatch[1].split(",")) {
			const name = raw.trim();
			if (name && !seen.has(name)) seen.set(name, "built-in tool");
		}
	}
	const parseCommandBlock = (block: string) => {
		for (const m of block.matchAll(/^-\s+`([A-Za-z0-9_.:-]+)`(?:\s*\(([^)\n]*)\))?\s*(?:—|--|-|:)\s*(.+)$/gm)) {
			const name = m[1].trim();
			const tag = m[2]?.trim();
			const desc = m[3].replace(/\s+/g, " ").trim().slice(0, 160);
			const prefix = tag ? `bash tool command (${tag}, \`${name} --help\`): ` : `bash tool command (\`${name} --help\`): `;
			seen.set(name, `${prefix}${desc}`);
		}
	};
	const cmdIdx = text.search(/^#\s+Tool Commands\b/m);
	if (cmdIdx >= 0) {
		const tail = text.slice(cmdIdx);
		const nextTop = tail.slice(1).search(/\n#\s+/);
		parseCommandBlock(nextTop >= 0 ? tail.slice(0, nextTop + 1) : tail);
	}
	const mcpIdx = text.search(/^#{1,2}\s+MCP Tool Commands\b/m);
	if (mcpIdx >= 0) {
		const tail = text.slice(mcpIdx);
		const nextSec = tail.slice(1).search(/\n#{1,2}\s+/);
		parseCommandBlock(nextSec >= 0 ? tail.slice(0, nextSec + 1) : tail);
	}
	return [...seen.entries()].map(([name, summary]) => ({ name, summary }));
}

/** Query `omp render-system` once (best-effort, zero LLM cost) for built-in, extension, and MCP tools. */
export async function discoverOmpToolCatalog(
	cmd: string[],
	agentDir: string,
	cwd: string,
	model?: string,
): Promise<ToolSummary[]> {
	if (!isOmpCommand(cmd)) return [];
	const [exe, ...pre] = cmd;
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("PI_")) env[k] = v;
	env.PI_CODING_AGENT_DIR = agentDir;
	env.PI_SKIP_VERSION_CHECK = "1";
	try {
		const r = await runProc(
			exe,
			[...pre, "render-system", "-p", "--no-project", ...(model ? ["--model", model] : [])],
			{ cwd, env, timeoutMs: 15_000, maxCapture: 256_000 },
		);
		if (r.code === 0 && r.stdout.trim()) {
			const parsed = parseOmpRenderSystem(r.stdout);
			if (parsed.length) return parsed;
		}
	} catch {
		/* fall back to --tool-prompts */
	}
	try {
		const r = await runProc(
			exe,
			[...pre, "render-system", "--tool-prompts", ...(model ? ["--model", model] : [])],
			{ cwd, env, timeoutMs: 15_000, maxCapture: 256_000 },
		);
		if (r.code !== 0 || !r.stdout.trim()) return [];
		return parseOmpToolPrompts(r.stdout);
	} catch {
		return [];
	}
}

function readSkillDescription(skillMd: string): string {
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
	if (fm) {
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
			val = val.replace(/\s+/g, " ").trim();
			if (val) return val.slice(0, 160);
		}
	}
	const body = skillMd.replace(/^---[\s\S]*?---\s*/, "").trim();
	const first = body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#")) ?? "";
	return first.replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Discover user-installed skills with their frontmatter descriptions from one or more skill directories. */
export function discoverSkillCatalog(dirs: string[], excludeNames = new Set<string>()): SkillSummary[] {
	const seen = new Map<string, string>();
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of entries) {
			if (excludeNames.has(name) || seen.has(name)) continue;
			const full = join(dir, name);
			const md = join(full, "SKILL.md");
			try {
				if (existsSync(md)) {
					seen.set(name, readSkillDescription(readFileSync(md, "utf8")));
				} else if (statSync(full).isDirectory()) {
					seen.set(name, "");
				}
			} catch {
				/* ignore unreadable skill */
			}
		}
	}
	return [...seen.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, description]) => ({ name, description }));
}

/** Best-effort discovery of configured MCP server names in Pi or OMP agent directories. */
export function discoverMcpServers(agentDir: string): string[] {
	const names = new Set<string>();
	const readJsonServers = (file: string, keys: string[]) => {
		if (!existsSync(file)) return;
		try {
			const obj = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
			for (const k of keys) {
				const v = obj[k];
				if (v && typeof v === "object" && !Array.isArray(v)) {
					for (const name of Object.keys(v as Record<string, unknown>)) names.add(name);
				}
			}
		} catch {
			/* ignore */
		}
	};
	readJsonServers(join(agentDir, "mcp.json"), ["mcpServers", "servers"]);
	readJsonServers(join(agentDir, "settings.json"), ["mcpServers", "mcp"]);
	for (const yml of ["mcp.yml", "mcp.yaml", "config.yml"]) {
		const p = join(agentDir, yml);
		if (!existsSync(p)) continue;
		try {
			const text = readFileSync(p, "utf8");
			const sec = /^(?:mcpServers|mcp|servers)\s*:\s*\n((?:[ \t]+[^\n]*\n?)*)/m.exec(text);
			if (!sec) continue;
			for (const m of sec[1].matchAll(/^[ \t]{2}([A-Za-z0-9_.-]+)\s*:/gm)) {
				if (!["enabled", "timeout", "servers", "mcpServers"].includes(m[1])) names.add(m[1]);
			}
		} catch {
			/* ignore */
		}
	}
	return [...names].sort();
}

/** Parse `pi mcp list --json` output into `ToolSummary` entries for editor tool awareness. */
export function parsePiMcpListJson(text: string): ToolSummary[] {
	let parsed: {
		servers?: Array<{
			name?: string;
			enabled?: boolean;
			exposure?: string;
			state?: string;
			tools?: string[];
		}>;
	};
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	const out: ToolSummary[] = [];
	const seen = new Set<string>();
	for (const srv of parsed.servers ?? []) {
		if (!srv || srv.enabled === false || !srv.name || !Array.isArray(srv.tools)) continue;
		const exposure = srv.exposure || "codemode";
		for (const tool of srv.tools) {
			if (typeof tool !== "string" || !tool) continue;
			const fullName = `mcp__${srv.name}__${tool}`;
			if (seen.has(fullName)) continue;
			seen.add(fullName);
			out.push({
				name: fullName,
				summary: `MCP tool "${tool}" on server "${srv.name}" (exposure: ${exposure})`,
			});
		}
	}
	return out;
}

/** Query `pi mcp list --json` once (best-effort, zero LLM cost) when upstream Pi has configured MCP servers. */
export async function discoverPiMcpTools(cmd: string[], agentDir: string, cwd: string): Promise<ToolSummary[]> {
	if (isOmpCommand(cmd)) return [];
	const [exe, ...pre] = cmd;
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("PI_")) env[k] = v;
	env.PI_CODING_AGENT_DIR = agentDir;
	env.PI_SKIP_VERSION_CHECK = "1";
	try {
		const r = await runProc(exe, [...pre, "mcp", "list", "--json"], {
			cwd,
			env,
			timeoutMs: 15_000,
			maxCapture: 256_000,
		});
		if (r.code !== 0 || !r.stdout.trim()) return [];
		return parsePiMcpListJson(r.stdout);
	} catch {
		return [];
	}
}

/** Discover OMP-style user subagent definitions (`agents/`) and rules (`rules/`) in `agentDir`. */
export function discoverAgentsAndRules(agentDir: string): { agents: string[]; rules: string[] } {
	const list = (sub: string) => {
		const d = join(agentDir, sub);
		if (!existsSync(d)) return [];
		try {
			return readdirSync(d)
				.filter((f) => !f.startsWith("."))
				.map((f) => f.replace(/\.(md|mdc|yml|yaml|json)$/, ""))
				.sort();
		} catch {
			return [];
		}
	};
	return { agents: list("agents"), rules: list("rules") };
}
