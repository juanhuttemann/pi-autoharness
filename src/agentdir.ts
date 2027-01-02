import { chmodSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve as resolvePath, sep } from "node:path";
import type { Limiter } from "./proxy.ts";
import { bwrapSupportsOverlay } from "./sandbox.ts";
import { SUBAGENT_RUNNER_EXTENSION, SUBAGENT_RUNNER_FILE } from "./subagent-runner.ts";
import { ALWAYS_ON_FILES, skillNames, standaloneScripts, subagentNames } from "./surface.ts";
import { type Tree, writeTree } from "./tree.ts";
import { mkdirp, rmrf, runProc, sha256, writeJson } from "./util.ts";

const ALWAYS_ON_SET = new Set<string>(ALWAYS_ON_FILES);
export const OMP_PROBE_BRIDGE_FILE = "extensions/zz-autoharness-omp-probe.ts";

export const STATE_DIR_NAME = "pi-autoharness";
export const LEGACY_STATE_DIR_NAME = "pi-autotune";
export const BEGIN = "<!-- pi-autoharness:begin -->";
export const END = "<!-- pi-autoharness:end -->";
export const LEGACY_BEGIN = "<!-- pi-autotune:begin -->";
export const LEGACY_END = "<!-- pi-autotune:end -->";

/** Entries of the real agent dir that never go into a copy. */
const SKIP = (name: string) =>
	name === "sessions" ||
	name === "auth.json" ||
	name === "agent.db" ||
	name === "agent.db-wal" ||
	name === "agent.db-shm" ||
	name === "models.db" ||
	name === "models.db-wal" ||
	name === "models.db-shm" ||
	name === STATE_DIR_NAME ||
	name === LEGACY_STATE_DIR_NAME ||
	/\.bak/.test(name) ||
	name === ".DS_Store";

export async function cloneDir(src: string, dst: string, allowHardlinks: boolean): Promise<void> {
	// Copy-on-write when the filesystem supports it (btrfs, xfs, APFS): near-free and safe.
	const attempts: Array<[string, string[]]> =
		process.platform === "darwin"
			? [["cp", ["-ac", src, dst]], ["cp", ["-a", src, dst]]]
			: [["cp", ["-a", "--reflink=always", src, dst]]];
	if (allowHardlinks && process.platform !== "darwin") attempts.push(["cp", ["-al", src, dst]]);
	for (const [cmd, args] of attempts) {
		const r = await runProc(cmd, args, { timeoutMs: 600_000 });
		if (r.code === 0) return;
		rmrf(dst);
	}
	cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
}

/** The text inside our marked block in this agent dir's APPEND_SYSTEM.md, or null. */
export function liveBlock(dir: string): string | null {
	const ap = join(dir, "APPEND_SYSTEM.md");
	if (!existsSync(ap)) return null;
	const text = readFileSync(ap, "utf8");
	const m =
		new RegExp(`${BEGIN}\\n?([\\s\\S]*?)\\n?${END}`).exec(text) ??
		new RegExp(`${LEGACY_BEGIN}\\n?([\\s\\S]*?)\\n?${LEGACY_END}`).exec(text);
	return m ? m[1] : null;
}

/** Remove the overlay this tool installed earlier, so candidates replace it instead of stacking. */
export function stripOwned(dir: string, owned: Tree): void {
	const ap = join(dir, "APPEND_SYSTEM.md");
	if (existsSync(ap)) {
		const cur = readFileSync(ap, "utf8");
		const re = new RegExp(`\\n*(?:${BEGIN}[\\s\\S]*?${END}|${LEGACY_BEGIN}[\\s\\S]*?${LEGACY_END})\\n?`, "g");
		const next = cur.replace(re, "\n").replace(/\n{3,}/g, "\n\n");
		if (next !== cur) {
			if (next.trim()) writeFileSync(ap, next.replace(/^\n+/, ""));
			else unlinkSync(ap);
		}
	}
	const skillDirs = new Set<string>();
	const subagentDirs = new Set<string>();
	let hadSubagents = false;
	for (const rel of Object.keys(owned)) {
		if (ALWAYS_ON_SET.has(rel)) continue;
		if (rel === "settings.overlay.json") {
			stripSettingsOverlay(dir, owned[rel]);
			rmrf(join(dir, rel));
			continue;
		}
		const m = /^skills\/([^/]+)\//.exec(rel);
		if (m) {
			skillDirs.add(m[1]);
			continue;
		}
		const sm = /^sub_agents\/([^/]+)\//.exec(rel);
		if (sm) {
			subagentDirs.add(sm[1]);
			hadSubagents = true;
			continue;
		}
		rmrf(join(dir, rel));
		// extensions/<name>/ folders: drop the folder once nothing of the user's is left in it.
		const parent = dirname(join(dir, rel));
		if (/^(?:extensions|scripts)\/[^/]+\//.test(rel) && existsSync(parent) && !readdirSync(parent).length) rmrf(parent);
	}
	for (const s of skillDirs) rmrf(join(dir, "skills", s));
	for (const sa of subagentDirs) rmrf(join(dir, "sub_agents", sa));
	if (hadSubagents) rmrf(join(dir, SUBAGENT_RUNNER_FILE));
	rmrf(join(dir, OMP_PROBE_BRIDGE_FILE));
	if (existsSync(join(dir, "scripts")) && !readdirSync(join(dir, "scripts")).length) rmrf(join(dir, "scripts"));
	if (existsSync(join(dir, "sub_agents")) && !readdirSync(join(dir, "sub_agents")).length) rmrf(join(dir, "sub_agents"));
}

function stripSettingsOverlay(dir: string, raw: string): void {
	const p = join(dir, "settings.json");
	if (!existsSync(p)) return;
	let ov: Record<string, unknown>;
	let cur: Record<string, unknown>;
	try {
		ov = JSON.parse(raw) as Record<string, unknown>;
		cur = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
	} catch {
		return;
	}
	if (Array.isArray(ov.defaultTools) && Array.isArray(cur.defaultTools)) {
		const drop = new Set(ov.defaultTools as string[]);
		const next = (cur.defaultTools as unknown[]).filter((x) => typeof x !== "string" || !drop.has(x));
		if (next.length) cur.defaultTools = next;
		else delete cur.defaultTools;
	}
	if (typeof ov.defaultThinkingLevel === "string" && cur.defaultThinkingLevel === ov.defaultThinkingLevel) {
		delete cur.defaultThinkingLevel;
	}
	for (const objKey of ["codemode", "compaction"] as const) {
		const ovObj = ov[objKey];
		const curObj = cur[objKey];
		if (ovObj && typeof ovObj === "object" && !Array.isArray(ovObj) && curObj && typeof curObj === "object" && !Array.isArray(curObj)) {
			const next = { ...(curObj as Record<string, unknown>) };
			for (const [k, v] of Object.entries(ovObj as Record<string, unknown>)) {
				if (next[k] === v) delete next[k];
			}
			if (Object.keys(next).length) cur[objKey] = next;
			else delete cur[objKey];
		}
	}
	unlinkSync(p);
	writeFileSync(p, JSON.stringify(cur, null, 2));
}

function mergeSettingsOverlay(dir: string, raw: string): void {
	const ov = JSON.parse(raw) as Record<string, unknown>;
	const p = join(dir, "settings.json");
	const cur: Record<string, unknown> = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>) : {};
	if (Array.isArray(ov.defaultTools)) {
		const base = Array.isArray(cur.defaultTools) ? [...(cur.defaultTools as string[])] : [];
		for (const item of ov.defaultTools as string[]) if (!base.includes(item)) base.push(item);
		cur.defaultTools = base;
	}
	if (typeof ov.defaultThinkingLevel === "string") cur.defaultThinkingLevel = ov.defaultThinkingLevel;
	if (ov.codemode && typeof ov.codemode === "object")
		cur.codemode = { ...((cur.codemode as Record<string, unknown> | undefined) ?? {}), ...(ov.codemode as Record<string, unknown>) };
	if (ov.compaction && typeof ov.compaction === "object")
		cur.compaction = { ...((cur.compaction as Record<string, unknown> | undefined) ?? {}), ...(ov.compaction as Record<string, unknown>) };
	if (existsSync(p)) unlinkSync(p);
	writeFileSync(p, JSON.stringify(cur, null, 2));
}

/** Render the always-on marked block content for `APPEND_SYSTEM.md` from an overlay tree. */
export function renderAlwaysBlock(dir: string, overlay: Tree): string {
	const alwaysParts: string[] = [];
	const app = overlay["APPEND_SYSTEM.md"]?.trim();
	if (app) alwaysParts.push(app);
	const guard = overlay["GUARDRAILS.md"]?.trim();
	if (guard) alwaysParts.push(`## Guardrails\n${guard}`);
	const tools = overlay["TOOL_GUIDANCE.md"]?.trim();
	if (tools) alwaysParts.push(`## Tool Guidance\n${tools}`);
	const mem = overlay["MEMORY.md"]?.trim();
	if (mem) alwaysParts.push(`## Domain Memory\n${mem}`);
	const scripts = standaloneScripts(overlay);
	if (scripts.length) {
		const lines = scripts.map((s) => `- \`${s.replace(/^scripts\//, "")}\`: \`${join(dir, s)}\``);
		alwaysParts.push(`## Harness Scripts (run via bash with the exact absolute path; not inside the workspace)\n${lines.join("\n")}`);
	}
	return alwaysParts.join("\n\n");
}

/**
 * Render the OMP-parity `<pi-autoharness-library>` turn message for a candidate overlay so
 * `/learn` probes on `omp` deliver guidance, skill file paths, and bundled scripts via
 * `before_agent_start` `{ message }` — matching live `src/index.ts` retrieval instead of
 * burying them at the tail of `omp`'s ~20 KB system prompt.
 */
export function renderOmpProbeMessage(dir: string, overlay: Tree): string {
	const parts: string[] = [];
	const skills = skillNames(overlay).sort();
	if (skills.length) {
		const skillLines = skills.map((name) => {
			const bundled = Object.keys(overlay)
				.filter((rel) => rel.startsWith(`skills/${name}/scripts/`))
				.sort()
				.map((rel) => `\`${join(dir, rel)}\``);
			const scriptNote = bundled.length ? ` · bundled scripts: ${bundled.join(", ")}` : "";
			return `- \`${name}\`: read \`skill://${name}\` FIRST with the \`read\` tool${scriptNote}`;
		});
		parts.push(`Matched harness skills (MUST read via \`skill://<name>\` before acting):\n${skillLines.join("\n")}`);
	}
	const toolLines: string[] = [];
	const seenTools = new Set<string>();
	for (const [rel, text] of Object.entries(overlay).sort(([a], [b]) => a.localeCompare(b))) {
		if (!/^extensions\/.*\.ts$/.test(rel)) continue;
		for (const m of text.matchAll(/\bregisterTool\s*\(\s*\{([\s\S]{0,600}?)\}/g)) {
			const body = m[1];
			const nm = /\bname\s*:\s*["']([A-Za-z0-9_-]+)["']/.exec(body);
			if (!nm || seenTools.has(nm[1])) continue;
			seenTools.add(nm[1]);
			const dm = /\b(?:promptSnippet|description)\s*:\s*["']([^"'\n]{1,180})["']/.exec(body);
			toolLines.push(`- \`${nm[1]}\`${dm ? `: ${dm[1].trim()}` : ""}`);
		}
	}
	const subagents = subagentNames(overlay).sort();
	if (subagents.length) {
		toolLines.push(
			`- \`autoharness_task\`: Delegate a bounded read-only audit to a library subagent (${subagents.join(", ")}) via \`bash\`: \`autoharness_task --agent <name> --prompt "<task>"\` (not the built-in \`task\` tool)`,
		);
	}
	if (toolLines.length) {
		parts.push(
			`Active library bash tool commands (run inside \`bash\` — call \`<tool> --help\` first if unsure of flags; do NOT call as top-level JSON tools):\n${toolLines.join("\n")}`,
		);
	}
	const always = renderAlwaysBlock(dir, overlay);
	if (always) parts.push(always);
	if (!parts.length) return "";
	return `<pi-autoharness-library>\n${parts.join("\n\n")}\n</pi-autoharness-library>`;
}

function makeOmpProbeBridgeExtension(messageContent: string): string {
	return `export default function (pi: any) {
	pi.on("before_agent_start", () => ({
		message: {
			customType: "pi-autoharness-library",
			content: ${JSON.stringify(messageContent)},
			display: false,
		},
	}));
}
`;
}

/** Add an overlay exactly as a real install would: always-on surfaces + script paths go in a marked block. */
export function applyOverlay(dir: string, overlay: Tree, opts?: { ompMode?: boolean }): void {
	const ompMsg = opts?.ompMode ? renderOmpProbeMessage(dir, overlay) : "";
	if (!opts?.ompMode) {
		const block = renderAlwaysBlock(dir, overlay);
		if (block) {
			const p = join(dir, "APPEND_SYSTEM.md");
			const cur = existsSync(p) ? readFileSync(p, "utf8") : "";
			writeFileSync(p, `${cur.trim() ? `${cur.trimEnd()}\n\n` : ""}${BEGIN}\n${block}\n${END}\n`);
		}
	}
	for (const [rel, text] of Object.entries(overlay)) {
		if (ALWAYS_ON_SET.has(rel)) continue;
		if (rel === "settings.overlay.json") {
			mergeSettingsOverlay(dir, text);
		} else {
			if (existsSync(join(dir, rel))) throw new Error(`overlay would overwrite an existing file: ${rel}`);
			writeTree({ [rel]: text }, dir);
		}
	}
	if (subagentNames(overlay).length > 0) {
		writeTree({ [SUBAGENT_RUNNER_FILE]: SUBAGENT_RUNNER_EXTENSION }, dir);
	}
	if (ompMsg) {
		writeTree({ [OMP_PROBE_BRIDGE_FILE]: makeOmpProbeBridgeExtension(ompMsg) }, dir);
	}
}

/** One frozen copy of the user's real config per job, minus sessions, credentials and our own overlay. */
export async function snapshot(realDir: string, dst: string, owned: Tree): Promise<void> {
	if (existsSync(join(dst, ".complete"))) return;
	rmrf(dst);
	mkdirp(dst);
	for (const name of readdirSync(realDir)) {
		if (SKIP(name)) continue;
		const src = join(realDir, name);
		const lst = lstatSync(src);
		if (lst.isSymbolicLink() || lst.isFile()) cpSync(src, join(dst, name), { verbatimSymlinks: true });
		else await cloneDir(src, join(dst, name), false);
	}
	stripOwned(dst, owned);
	writeFileSync(join(dst, ".complete"), new Date().toISOString());
}

export interface Route {
	provider: string;
	baseUrl: string;
}

/** Rewrite `baseUrl:` entries in an OMP `models.yml` file to point at the limiter. */
function routeModelsYml(dir: string, runId: string, limiter: Limiter): void {
	const p = join(dir, "models.yml");
	if (!existsSync(p)) return;
	const lines = readFileSync(p, "utf8").split(/\r?\n/);
	let inProviders = false;
	let provIndent = -1;
	let curProvider = "";
	let changed = false;
	const out = lines.map((line) => {
		if (/^providers\s*:\s*$/.test(line)) {
			inProviders = true;
			provIndent = -1;
			curProvider = "";
			return line;
		}
		if (inProviders && /^\S/.test(line) && !line.startsWith("#")) {
			inProviders = false;
			curProvider = "";
			return line;
		}
		if (!inProviders) return line;
		const pm = /^([ \t]+)([A-Za-z0-9_.-]+)\s*:\s*(?:#.*)?$/.exec(line);
		if (pm && (provIndent === -1 || pm[1].length <= provIndent)) {
			provIndent = pm[1].length;
			curProvider = pm[2];
			return line;
		}
		if (curProvider) {
			const bm = /^([ \t]+baseUrl\s*:\s*)(["']?)(https?:\/\/[^"'\s#]+)\2(.*)$/.exec(line);
			if (bm) {
				changed = true;
				const routed = limiter.baseUrlFor(runId, curProvider, bm[3]);
				return `${bm[1]}${bm[2]}${routed}${bm[2]}${bm[4]}`;
			}
		}
		return line;
	});
	if (changed) {
		unlinkSync(p);
		writeFileSync(p, out.join("\n"));
	}
}

/** Point every provider base URL in this copy's models.json (and models.yml for OMP) at the limiter. */
export function routeModels(dir: string, runId: string, limiter: Limiter, extra: Route[]): void {
	const p = join(dir, "models.json");
	let cfg: { providers?: Record<string, { baseUrl?: string; models?: Array<{ baseUrl?: string }> }> } = {};
	if (existsSync(p)) cfg = JSON.parse(readFileSync(p, "utf8"));
	cfg.providers ??= {};
	for (const [prov, pc] of Object.entries(cfg.providers)) {
		if (pc.baseUrl) pc.baseUrl = limiter.baseUrlFor(runId, prov, pc.baseUrl);
		for (const m of pc.models ?? []) if (m.baseUrl) m.baseUrl = limiter.baseUrlFor(runId, prov, m.baseUrl);
	}
	for (const r of extra) {
		const pc = (cfg.providers[r.provider] ??= {});
		if (!pc.baseUrl) pc.baseUrl = limiter.baseUrlFor(runId, r.provider, r.baseUrl);
	}
	if (existsSync(p)) unlinkSync(p); // the copy may be a reflink/hardlink: never write through
	writeFileSync(p, JSON.stringify(cfg, null, 1));
	routeModelsYml(dir, runId, limiter);
}

/**
 * Mount `auth.json` into a probe/editor agent dir.
 * Under Linux bubblewrap, `$HOME` gets a writable `--tmp-overlay` so Pi's `auth.json.lock`
 * directory can be created next to a symlinked `~/.pi/agent/auth.json`. When `realDir` lives
 * outside `$HOME` (e.g. `/tmp` or `/var/tmp` isolated environments), its parent directory is
 * read-only inside `bwrap`, so copying `auth.json` into the writable scratch `dst` avoids
 * `EROFS: mkdir '.../auth.json.lock'`.
 */
function mountAuth(realDir: string, dst: string): void {
	const src = join(realDir, "auth.json");
	if (existsSync(src)) {
		const target = join(dst, "auth.json");
		const home = realpathSync(homedir());
		const resolved = realpathSync(src);
		if (bwrapSupportsOverlay() && (resolved === home || resolved.startsWith(`${home}${sep}`))) {
			symlinkSync(src, target);
		} else {
			cpSync(src, target);
			try {
				chmodSync(target, 0o600);
			} catch {
				/* ignore */
			}
		}
	}
	// Oh My Pi (`omp`) stores provider credentials in SQLite (`agent.db`); copy into scratch so
	// isolated runs can authenticate without touching the live SQLite database.
	for (const dbFile of ["agent.db", "agent.db-wal", "agent.db-shm"]) {
		const dbSrc = join(realDir, dbFile);
		if (!existsSync(dbSrc)) continue;
		const dbDst = join(dst, dbFile);
		cpSync(dbSrc, dbDst);
		try {
			chmodSync(dbDst, 0o600);
		} catch {
			/* ignore */
		}
	}
}

/**
 * The user's real pi + one overlay, for one worker run. Nothing else is added: whatever a run
 * measures must be exactly what an install would give the user.
 */
export async function makeProbeAgent(
	snap: string,
	dst: string,
	realDir: string,
	overlay: Tree,
	route: (dir: string) => void,
	opts?: { ompMode?: boolean },
): Promise<void> {
	rmrf(dst);
	await cloneDir(snap, dst, true);
	rmrf(join(dst, ".complete"));
	// Top-level files (settings.json, models.json, APPEND_SYSTEM.md, ...) may be rewritten by
	// pi or by us: break any hardlink to the snapshot so one run cannot affect the next.
	for (const f of readdirSync(dst)) {
		const p = join(dst, f);
		const st = lstatSync(p);
		if (st.isFile() && st.nlink > 1) {
			const text = readFileSync(p);
			unlinkSync(p);
			writeFileSync(p, text);
		}
	}
	mountAuth(realDir, dst);
	absolutizeLocalPaths(dst, realDir);
	applyOverlay(dst, overlay, opts);
	route(dst);
}

/** Editors are the improver, not the subject: a minimal config with only the improver model. */
export function makeEditorAgent(
	dst: string,
	realDir: string,
	model: string,
	route: (dir: string) => void,
	thinkingLevel?: string,
): void {
	rmrf(dst);
	mkdirp(dst);
	if (existsSync(join(realDir, "models.json"))) cpSync(join(realDir, "models.json"), join(dst, "models.json"));
	if (existsSync(join(realDir, "models.yml"))) cpSync(join(realDir, "models.yml"), join(dst, "models.yml"));
	if (existsSync(join(realDir, "models-store.json"))) cpSync(join(realDir, "models-store.json"), join(dst, "models-store.json"));
	mountAuth(realDir, dst);
	const [provider, ...rest] = model.split("/");
	writeJson(join(dst, "settings.json"), {
		defaultProvider: provider,
		defaultModel: rest.join("/"),
		...(thinkingLevel ? { defaultThinkingLevel: thinkingLevel } : {}),
	});
	route(dst);
}

/** Content hash of the real config (minus sessions and our state), to show runs never wrote to it. */
export function configHash(realDir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const p = join(d, name);
			const rel = relative(realDir, p).split(sep).join("/");
			if (
				rel === "sessions" ||
				rel === STATE_DIR_NAME ||
				rel === "npm" ||
				rel === "cache" ||
				rel === "tmp" ||
				rel === "models-store.json" ||
				rel === "codex-client-version.json" ||
				rel === "agent.db" ||
				rel === "agent.db-wal" ||
				rel === "agent.db-shm" ||
				rel === "models.db" ||
				rel === "models.db-wal" ||
				rel === "models.db-shm"
			)
				continue; // pi/omp-managed caches
			const st = lstatSync(p);
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) walk(p);
			else if (st.isFile() && statSync(p).size < 50_000_000) out[rel] = sha256(readFileSync(p)).slice(0, 16);
		}
	};
	walk(realDir);
	return out;
}

/**
 * settings.json may list local packages/extensions by a path relative to the settings file.
 * In a copy that path points somewhere else, so make it absolute against the real dir.
 */
export function absolutizeLocalPaths(dir: string, realDir: string): void {
	const p = join(dir, "settings.json");
	if (!existsSync(p)) return;
	const s = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
	let changed = false;
	const fix = (v: unknown): unknown => {
		if (typeof v === "string" && (v.startsWith("./") || v.startsWith("../"))) {
			changed = true;
			return resolvePath(realDir, v);
		}
		if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { source?: unknown }).source === "string")
			return { ...(v as object), source: fix((v as { source: string }).source) };
		return v;
	};
	for (const k of ["packages", "extensions", "skills", "prompts", "themes"]) if (Array.isArray(s[k])) s[k] = (s[k] as unknown[]).map(fix);
	if (changed) {
		unlinkSync(p);
		writeFileSync(p, JSON.stringify(s, null, 2));
	}
}
