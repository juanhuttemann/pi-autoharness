import { cpSync, existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { isSurfacePath } from "./surface.ts";
import { readTree, type Tree, writeTree } from "./tree.ts";
import { escapeRe, mkdirp, readJson, rmrf, writeJson, writeText } from "./util.ts";

/*
 * The experience library R of the improvement harness (Harness², §2.3, Eq. 4):
 *
 *     R_{t+1} = Update(R_t, H*_t, D_t)
 *
 * Each entry is the full adopted harness of a task plus an EXPERIENCE.md (situation,
 * lessons, supporting evidence), added only when an execution contrast supports it, and
 * listed in an index that later sessions inspect on demand. Later editors reuse entries
 * selectively, through Propose, and re-verify them.
 *
 * Beyond the paper (its Appendix G names these as next steps: "revise outdated
 * experience", "consolidate overlapping components", "refine retrieval"):
 *   - every reuse of an entry is recorded: which task, whether an editor cited it, how much
 *     of the new harness came from it (the paper's provenance/containment measure, App. E.2),
 *     and whether that material survived the probes into the adopted harness;
 *   - the reflector revises the EXPERIENCE.md of entries a task reused, with that task's
 *     rollout evidence, and retires entries that the evidence contradicts or supersedes;
 *   - the index shows that history, so later editors can weigh entries by how they held up.
 * None of this uses a score: it is all behavioral evidence from runs.
 */

export interface Use {
	job: string;
	task: string;
	at: string;
	/** An editor or the composer named this entry in its notes. */
	cited: boolean;
	/** Share of the new harness's added lines found in this entry (max over candidates). */
	containment: number;
	/** That material is still in the adopted harness after probe and compose. */
	kept: boolean;
}

/** Observable behavioral telemetry from injecting an entry during an everyday live Pi turn (no synthetic score). */
export interface LiveUse {
	at: string;
	sessionId?: string;
	toolCalls: number;
	toolErrors: number;
	/** Optional per-tool error breakdown from the live turn (observable telemetry only). */
	toolErrorsByTool?: Record<string, number>;
	aborted: boolean;
	/** Whether the assistant read a skill belonging to this entry during the turn. */
	skillRead: boolean;
}

/** Observable reference-run baseline recorded when a library entry is learned (never a grader score). */
export interface LiveBaseline {
	toolCalls: number;
	toolErrors: number;
	tools?: Record<string, number>;
}

export interface LiveOutcomeSummary {
	samples: number;
	improved: number;
	neutral: number;
	regressed: number;
	consecutiveRegressed: number;
}

export interface LiveFlag {
	entry: string;
	total: number;
	aborted: number;
	erroredRuns: number;
	totalToolErrors: number;
	consecutiveRegressed?: number;
	reason: string;
}

export interface EntryStats {
	domain: string;
	created: string;
	job: string;
	task: string;
	uses: Use[];
	liveUses?: LiveUse[];
	baseline?: LiveBaseline;
	revisions: Array<{ job: string; task: string; at: string; summary: string }>;
	status: "active" | "retired";
	retiredReason?: string;
}

export interface ReflectEditRow {
	component: string;
	candidates: string;
	change: string;
	observed: string;
	verdict: "helped" | "hurt" | "no observed effect" | "confounded";
}

export interface ComponentEditSummary {
	component: string;
	helped: number;
	hurt: number;
	noEffect: number;
	confounded: number;
	total: number;
	tasks: string[];
}

export interface ExportOpts {
	exclude?: string[];
	/** Task prompt/title used to rank entries when the library exceeds `maxEntries`. */
	query?: string;
	/** Maximum number of full entry trees to export (INDEX.md still lists all active entries). */
	maxEntries?: number;
	/** Optional total character budget across mounted entries; excess entries stay index-only (never mid-file sliced). */
	maxChars?: number;
}

export interface RetrievedEntry {
	entry: string;
	score: number;
	/** Query-length-normalized TF-IDF lexical relevance before behavioral track-record adjustments. */
	lexical: number;
	/** TF-IDF cosine similarity in [0, 1], invariant to prompt and entry length. */
	similarity: number;
	/** Count of distinct query tokens matched in this entry. */
	matchedTokens: number;
}

export interface OverlapPair {
	kept: string;
	retired: string;
	overlap: number;
	sharedComponents: string[];
}

export interface UpkeepReport {
	activeBefore: number;
	activeAfter: number;
	pruned: Array<{ entry: string; reason: string }>;
	consolidated: OverlapPair[];
}

const STOP_WORDS = new Set([
	"the", "and", "for", "with", "that", "this", "from", "into", "have", "your", "when", "what",
	"only", "must", "will", "not", "are", "was", "were", "has", "had", "can", "use", "using",
	"all", "any", "each", "also", "more", "than", "then", "them", "they", "their", "there",
	"here", "where", "which", "should", "would", "could", "about", "after", "before", "under",
	"file", "files", "code", "task", "tasks", "work", "make", "need", "needs", "keep", "run",
	// Generic reflection / engineering boilerplate that causes false positives across unrelated domains.
	"situation", "domain", "lesson", "lessons", "evidence", "rollout", "rollouts", "unsupported",
	"harness", "candidate", "candidates", "probe", "probes", "verify", "verified", "check", "checks",
	"test", "tests", "testing", "error", "errors", "fail", "fails", "failed", "failure",
	"fix", "fixed", "bug", "bugs", "issue", "issues", "handle", "handling", "edge", "case", "cases",
	"input", "output", "return", "returns", "value", "values", "state", "data", "line", "lines",
	"change", "changes", "changed", "update", "updated", "ensure", "always", "never", "without",
	"instead", "first", "last", "next", "same", "other", "current", "existing", "missing", "empty",
	"valid", "invalid", "expected", "actual", "correct", "wrong", "still", "just", "even", "onto",
	"over", "between", "through", "used", "makes", "made", "write", "read", "runs", "running",
	"call", "calls", "called", "step", "steps", "turn", "turns", "tool", "tools", "path", "paths",
	"name", "names", "type", "types", "string", "number", "list", "item", "items", "field", "fields",
	"entry", "entries", "section", "block", "script", "scripts", "skill", "skills", "rule", "rules",
	"prompt", "prompts", "session", "workspace", "repo", "project", "folder", "directory",
	"command", "commands", "flag", "flags", "option", "options", "config", "default",
	"result", "results", "status", "message", "messages", "report", "log", "logs", "print", "show",
	"pass", "passing", "passed", "crash", "crashes", "broken", "working", "works",
]);

function normalizeToken(w: string): string {
	if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
	if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) {
		return w.slice(0, -1);
	}
	return w;
}

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

function tokenize(text: string): string[] {
	const tokens: string[] = [];
	const lower = text.toLowerCase();
	for (const m of lower.matchAll(CJK_RUN_RE)) {
		const run = m[0];
		if (run.length === 1) tokens.push(run);
		else {
			for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
		}
	}
	const nonCjk = lower.replace(CJK_RUN_RE, " ");
	for (const w of nonCjk.split(/[^\p{L}\p{N}]+/u)) {
		if (w.length < 3 || STOP_WORDS.has(w)) continue;
		tokens.push(/^[a-z0-9]+$/.test(w) ? normalizeToken(w) : w);
	}
	return tokens;
}

const VALID_VERDICTS = new Set<ReflectEditRow["verdict"]>(["helped", "hurt", "no observed effect", "confounded"]);

/**
 * Parse structured per-component edit attribution rows from the reflector's `<edits>` block
 * (Harness² Appendix H). Defaults unrecognized verdicts to `"confounded"` to avoid
 * poisoning the library with invented attributions.
 */
export function parseReflectEdits(text: string, opts?: { surfaceOnly?: boolean }): ReflectEditRow[] {
	const blocks = [...text.matchAll(/<edits>([\s\S]*?)<\/edits>/gi)].map((m) => m[1]);
	if (!blocks.length) return [];
	const rows: ReflectEditRow[] = [];
	for (const block of blocks) {
		let cur: Partial<ReflectEditRow> = {};
		const flush = () => {
			if (cur.component && (cur.change || cur.observed)) {
				const comp = cur.component
					.trim()
					.replace(/^`+|`+$/g, "")
					.replace(/^(?:\.\/)?(?:context\/)?(?:harness\/)?/, "");
				// When `surfaceOnly` is set, drop task repository files (e.g. `src/foo.ts`) and
				// extension canary check fixtures (`extensions/*.check.json`, which are validator
				// tests rather than runtime components) so they never pollute EDITS.md with bogus
				// "no observed effect" rows.
				if (opts?.surfaceOnly && (!isSurfacePath(comp) || /^extensions\/[^/]+\.check\.json$/.test(comp))) {
					cur = {};
					return;
				}
				const rawVerdict = (cur.verdict ?? "confounded").toLowerCase().trim() as ReflectEditRow["verdict"];
				rows.push({
					component: comp,
					candidates: (cur.candidates ?? "").trim(),
					change: (cur.change ?? "").trim(),
					observed: (cur.observed ?? "").trim(),
					verdict: VALID_VERDICTS.has(rawVerdict) ? rawVerdict : "confounded",
				});
			}
			cur = {};
		};
		for (const raw of block.split("\n")) {
			const line = raw.replace(/^[\s*-]+/, "").trim();
			if (!line) continue;
			const m = /^(component|candidates|change|observed|verdict)\s*:\s*(.*)$/i.exec(line);
			if (!m) continue;
			const key = m[1].toLowerCase() as keyof ReflectEditRow;
			if (key === "component" && cur.component) flush();
			(cur as Record<string, string>)[key] = m[2].trim();
		}
		flush();
	}
	return rows;
}

const ARCHIVE = "_archive";
const EDITS_DIR = "_edits";

export function domainOf(experience: string): string {
	const m = /^##\s*Domain\s*\n+\s*([^\n]+)/im.exec(experience);
	const line = (m?.[1] ?? "general").trim();
	const backticked = /`([^`]+)`/.exec(line)?.[1];
	const head = (backticked ?? line.replace(/\s*(?:\(|—|–|:\s|\s-\s).*$/, "")).trim();
	return head.replace(/[`*]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "general";
}

/** "## Status\nretired: <reason>" retires an entry. */
export function retiredReason(experience: string): string | null {
	const m = /^##\s*Status\s*\n+\s*retired\b[:\s-]*([^\n]*)/im.exec(experience);
	return m ? m[1].trim() || "retired by the reflector" : null;
}

function cueOf(experience: string): string {
	const m = /##\s*Situation\s*\n([\s\S]+?)(\n##|$)/.exec(experience);
	return (m ? m[1] : experience).replace(/\s+/g, " ").trim().slice(0, 220);
}

export class Library {
	readonly dir: string;
	constructor(dir: string) {
		this.dir = dir;
	}

	/** Active entries, oldest first. */
	entries(): string[] {
		if (!existsSync(this.dir)) return [];
		return readdirSync(this.dir)
			.filter((e) => e !== ARCHIVE && e !== EDITS_DIR && existsSync(join(this.dir, e, "EXPERIENCE.md")))
			.filter((e) => this.stats(e).status === "active")
			.sort((a, b) => this.stats(a).created.localeCompare(this.stats(b).created));
	}

	/** Persist per-component edit attribution rows even when no durable EXPERIENCE.md is warranted (App. H). */
	recordEdits(task: string, job: string, rows: ReflectEditRow[]): void {
		if (!rows.length) return;
		const p = join(this.dir, EDITS_DIR, `${task}.json`);
		const prev = readJson<Array<{ job: string; at: string; rows: ReflectEditRow[] }>>(p, []);
		prev.push({ job, at: new Date().toISOString(), rows });
		writeJson(p, prev);
		this.writeIndex();
	}

	editsFor(task: string): Array<{ job: string; at: string; rows: ReflectEditRow[] }> {
		return readJson<Array<{ job: string; at: string; rows: ReflectEditRow[] }>>(join(this.dir, EDITS_DIR, `${task}.json`), []);
	}

	/** All persisted `<edits>` records across tasks, excluding any task IDs in `exclude` (leave-one-out safe). */
	allEdits(exclude: string[] = []): Array<{ task: string; job: string; at: string; rows: ReflectEditRow[] }> {
		const dir = join(this.dir, EDITS_DIR);
		if (!existsSync(dir)) return [];
		const out: Array<{ task: string; job: string; at: string; rows: ReflectEditRow[] }> = [];
		for (const f of readdirSync(dir).sort()) {
			if (!f.endsWith(".json")) continue;
			const task = f.slice(0, -5);
			if (exclude.includes(task)) continue;
			const records = readJson<Array<{ job: string; at: string; rows: ReflectEditRow[] }>>(join(dir, f), []);
			for (const rec of records) {
				if (Array.isArray(rec.rows) && rec.rows.length) {
					out.push({ task, job: rec.job ?? "", at: rec.at ?? "", rows: rec.rows });
				}
			}
		}
		return out.sort((a, b) => a.at.localeCompare(b.at) || a.task.localeCompare(b.task));
	}

	/** Aggregate per-component verdict counts across past reflections (Paper App. H). */
	editStats(exclude: string[] = []): ComponentEditSummary[] {
		const byComp = new Map<string, { helped: number; hurt: number; noEffect: number; confounded: number; total: number; tasks: Set<string> }>();
		for (const rec of this.allEdits(exclude)) {
			for (const row of rec.rows) {
				// Normalize trailing candidate-variant annotations like `APPEND_SYSTEM.md (dom1 variant)`.
				const comp = row.component
					.trim()
					.replace(/^`|`$/g, "")
					.replace(/\s*\([^)]*(?:variant|inv\d|dom\d|mech\d|candidate|probe|comp)[^)]*\)\s*$/i, "")
					.trim();
				if (!comp) continue;
				let agg = byComp.get(comp);
				if (!agg) {
					agg = { helped: 0, hurt: 0, noEffect: 0, confounded: 0, total: 0, tasks: new Set() };
					byComp.set(comp, agg);
				}
				agg.total++;
				agg.tasks.add(rec.task);
				if (row.verdict === "helped") agg.helped++;
				else if (row.verdict === "hurt") agg.hurt++;
				else if (row.verdict === "no observed effect") agg.noEffect++;
				else agg.confounded++;
			}
		}
		return [...byComp.entries()]
			.map(([component, agg]) => ({
				component,
				helped: agg.helped,
				hurt: agg.hurt,
				noEffect: agg.noEffect,
				confounded: agg.confounded,
				total: agg.total,
				tasks: [...agg.tasks].sort(),
			}))
			.sort(
				(a, b) =>
					b.hurt + b.helped - (a.hurt + a.helped) ||
					b.hurt - a.hurt ||
					b.total - a.total ||
					a.component.localeCompare(b.component),
			);
	}

	/** Detailed recent `<edits>` observations rendered as `EDITS.md` for on-demand inspection. */
	editsText(exclude: string[] = [], maxRows = 60): string {
		const recs = this.allEdits(exclude);
		if (!recs.length) return "";
		const flat: Array<{ task: string; at: string; row: ReflectEditRow }> = [];
		for (const rec of recs) {
			for (const row of rec.rows) flat.push({ task: rec.task, at: rec.at, row });
		}
		if (!flat.length) return "";
		const recent = flat.slice(-maxRows).reverse();
		const out = [
			"# Component edit history",
			"",
			"Per-component edit verdicts from earlier reflections (newest first). Avoid repeating edits marked `hurt` or `no observed effect` unless this task's rollouts show a distinct cause.",
			"",
		];
		for (const { task, row } of recent) {
			out.push(
				`- **${row.verdict}** \`${row.component}\` _(${task})_: ${row.change || "(no change summary)"}${row.observed ? ` — observed: ${row.observed}` : ""}`,
			);
		}
		return `${out.join("\n").trimEnd()}\n`;
	}

	experience(e: string): string {
		return readFileSync(join(this.dir, e, "EXPERIENCE.md"), "utf8");
	}

	harness(e: string): Tree {
		return readTree(join(this.dir, e, "harness"));
	}

	names(e: string): string[] {
		return readJson<string[]>(join(this.dir, e, "names.json"), []);
	}

	/** Entries written before stats existed get defaults read from their EXPERIENCE.md. */
	stats(e: string): EntryStats {
		const p = join(this.dir, e, "stats.json");
		const s = readJson<Partial<EntryStats>>(p, {});
		const exp = existsSync(join(this.dir, e, "EXPERIENCE.md")) ? this.experience(e) : "";
		return {
			domain: s.domain ?? domainOf(exp),
			created: s.created ?? "",
			job: s.job ?? "",
			task: s.task ?? e,
			uses: s.uses ?? [],
			liveUses: s.liveUses ?? [],
			...(s.baseline ? { baseline: s.baseline } : {}),
			revisions: s.revisions ?? [],
			status: s.status ?? "active",
			retiredReason: s.retiredReason,
		};
	}

	private saveStats(e: string, s: EntryStats): void {
		writeJson(join(this.dir, e, "stats.json"), s);
	}

	add(e: string, harness: Tree, experience: string, names: string[], job: string, task: string, baseline?: LiveBaseline): void {
		const d = join(this.dir, e);
		// Re-learning the same task replaces its entry but keeps the entry's track record.
		const prior = existsSync(join(d, "EXPERIENCE.md")) ? this.stats(e) : null;
		if (prior) cpSync(join(d, "EXPERIENCE.md"), join(this.dir, `${e}.EXPERIENCE.prev.md`));
		rmrf(d);
		writeTree(harness, join(d, "harness"));
		writeText(join(d, "EXPERIENCE.md"), experience);
		writeJson(join(d, "names.json"), names);
		const effBaseline = baseline ?? prior?.baseline;
		this.saveStats(e, {
			domain: domainOf(experience),
			created: prior?.created || new Date().toISOString(),
			job,
			task,
			uses: prior?.uses ?? [],
			liveUses: prior?.liveUses ?? [],
			...(effBaseline ? { baseline: effBaseline } : {}),
			revisions: [...(prior?.revisions ?? []), ...(prior ? [{ job, task, at: new Date().toISOString(), summary: "re-learned from the same task" }] : [])],
			status: "active",
		});
		this.writeIndex();
	}

	recordUse(e: string, use: Use): void {
		const s = this.stats(e);
		s.uses.push(use);
		this.saveStats(e, s);
	}

	/** Record observable behavioral telemetry from an everyday live Pi turn where `e` was injected. */
	recordLiveUse(e: string, use: LiveUse): void {
		if (!existsSync(join(this.dir, e, "EXPERIENCE.md"))) return;
		const s = this.stats(e);
		if (s.status !== "active") return;
		s.liveUses = [...(s.liveUses ?? []), use].slice(-50);
		this.saveStats(e, s);
	}

	/**
	 * Compare everyday live runs against the entry's reference baseline (purely observable
	 * tool error counts and aborts; never a score).
	 */
	liveOutcomeSummary(e: string): LiveOutcomeSummary | null {
		const st = this.stats(e);
		const live = st.liveUses ?? [];
		if (!live.length || !st.baseline) return null;
		const baseErr = st.baseline.toolErrors;
		let improved = 0;
		let neutral = 0;
		let regressed = 0;
		let consecutiveRegressed = 0;
		for (const u of live) {
			const isRegressed = u.aborted || u.toolErrors > baseErr;
			const isImproved = !u.aborted && u.toolErrors < baseErr;
			if (isRegressed) {
				regressed++;
				consecutiveRegressed++;
			} else if (isImproved) {
				improved++;
				consecutiveRegressed = 0;
			} else {
				neutral++;
				consecutiveRegressed = 0;
			}
		}
		return { samples: live.length, improved, neutral, regressed, consecutiveRegressed };
	}

	/** Active entries whose everyday live runs repeatedly coincided with user aborts, tool errors, or baseline regressions. */
	flaggedLiveEntries(minUses = 3): LiveFlag[] {
		const out: LiveFlag[] = [];
		for (const e of this.entries()) {
			const st = this.stats(e);
			const live = st.liveUses ?? [];
			const outcome = this.liveOutcomeSummary(e);
			const consecReg = outcome?.consecutiveRegressed ?? 0;
			if (live.length < minUses && consecReg < 2) continue;
			const total = live.length;
			const aborted = live.filter((u) => u.aborted).length;
			const erroredRuns = live.filter((u) => u.toolErrors > 0).length;
			const totalToolErrors = live.reduce((acc, u) => acc + u.toolErrors, 0);
			const reasons: string[] = [];
			if (total >= minUses && aborted >= 2 && aborted / total >= 0.5) reasons.push(`aborted in ${aborted}/${total} live runs`);
			if (total >= minUses && erroredRuns / total >= 0.67 && totalToolErrors >= 4) reasons.push(`tool errors in ${erroredRuns}/${total} live runs (${totalToolErrors} errors)`);
			if (consecReg >= 2 && st.baseline) {
				reasons.push(`regressed vs baseline (${st.baseline.toolErrors} base err) in ${consecReg} consecutive live runs`);
			}
			if (reasons.length) {
				out.push({
					entry: e,
					total,
					aborted,
					erroredRuns,
					totalToolErrors,
					...(consecReg > 0 ? { consecutiveRegressed: consecReg } : {}),
					reason: reasons.join("; "),
				});
			}
		}
		return out;
	}

	/** Replace an entry's EXPERIENCE.md with the reflector's revision; the old one is kept. */
	revise(e: string, experience: string, job: string, task: string, summary: string): void {
		const s = this.stats(e);
		const n = s.revisions.length + 1;
		cpSync(join(this.dir, e, "EXPERIENCE.md"), join(this.dir, e, `EXPERIENCE.v${n}.md`));
		writeText(join(this.dir, e, "EXPERIENCE.md"), experience);
		s.revisions.push({ job, task, at: new Date().toISOString(), summary });
		s.domain = domainOf(experience) === "general" ? s.domain : domainOf(experience);
		this.saveStats(e, s);
	}

	/** Retired entries leave the index and every model's context; nothing is deleted. */
	retire(e: string, reason: string): void {
		const src = join(this.dir, e);
		if (!existsSync(src)) return;
		const s = this.stats(e);
		s.status = "retired";
		s.retiredReason = reason;
		this.saveStats(e, s);
		const archRoot = join(this.dir, ARCHIVE);
		mkdirp(archRoot);
		let dst = join(archRoot, e);
		for (let n = 2; existsSync(dst); n++) dst = join(archRoot, `${e}.v${n}`);
		renameSync(src, dst);
	}

	/** One line per active entry, grouped by domain, with its reuse history and edit track record. */
	indexText(exclude: string[] = [], mounted?: Set<string>, budgetOmitted?: Set<string>): string {
		const rows = this.entries()
			.filter((e) => !exclude.includes(e))
			.map((e) => ({ e, s: this.stats(e) }));
		const domains = [...new Set(rows.map((r) => r.s.domain))].sort();
		const out = ["# Library index", ""];
		if (!rows.length) out.push("(empty)", "");
		else if (mounted && mounted.size < rows.length) {
			const budgetNote = budgetOmitted?.size
				? ` (${budgetOmitted.size} omitted whole to stay within the library char budget)`
				: "";
			out.push(
				`_${mounted.size} of ${rows.length} active entries are mounted in this directory (most relevant to this task)${budgetNote}; entries marked \`index-only\` are listed for awareness._`,
				"",
			);
		}
		const flagged = new Map(this.flaggedLiveEntries().map((f) => [f.entry, f]));
		for (const d of domains) {
			out.push(`## ${d}`, "");
			for (const { e, s } of rows.filter((r) => r.s.domain === d)) {
				const reused = s.uses.length;
				const kept = s.uses.filter((u) => u.kept).length;
				const hist = reused ? `reused ${reused}×, kept after probing ${kept}×` : "not reused yet";
				const live = s.liveUses ?? [];
				const liveErrors = live.reduce((acc, u) => acc + u.toolErrors, 0);
				const liveAborts = live.filter((u) => u.aborted).length;
				const outcome = this.liveOutcomeSummary(e);
				const trendNote = outcome ? ` [${outcome.improved}↑/${outcome.neutral}=/${outcome.regressed}↓ vs base]` : "";
				const liveNote = live.length
					? `; live ${live.length}×${liveAborts ? `, ${liveAborts} aborted` : ""}${liveErrors ? `, ${liveErrors} tool error${liveErrors === 1 ? "" : "s"}` : ""}${trendNote}`
					: "";
				const flagNote = flagged.has(e) ? `; flagged: ${flagged.get(e)!.reason}` : "";
				const mountTag =
					mounted && mounted.size < rows.length
						? mounted.has(e)
							? "mounted; "
							: budgetOmitted?.has(e)
								? "index-only (budget); "
								: "index-only; "
						: "";
				out.push(`- \`${e}/\`: ${cueOf(this.experience(e))}  _(${mountTag}${hist}${s.revisions.length ? `; revised ${s.revisions.length}×` : ""}${liveNote}${flagNote})_`);
			}
			out.push("");
		}
		const stats = this.editStats(exclude);
		if (stats.length) {
			const taskCount = new Set(stats.flatMap((s) => s.tasks)).size;
			out.push(
				"## Component edit track record",
				"",
				`Aggregated from past reflections across ${taskCount} task${taskCount === 1 ? "" : "s"} (inspect \`EDITS.md\` for rollout observations):`,
				"",
			);
			const cap = 20;
			for (const s of stats.slice(0, cap)) {
				const parts: string[] = [];
				if (s.helped) parts.push(`${s.helped} helped`);
				if (s.hurt) parts.push(`${s.hurt} hurt`);
				if (s.noEffect) parts.push(`${s.noEffect} no observed effect`);
				if (s.confounded) parts.push(`${s.confounded} confounded`);
				out.push(`- \`${s.component}\`: ${parts.join(", ")} _(${s.tasks.length} task${s.tasks.length === 1 ? "" : "s"})_`);
			}
			if (stats.length > cap) out.push(`- _...and ${stats.length - cap} more component(s) in \`EDITS.md\`_`);
			out.push("");
		}
		return `${out.join("\n").trimEnd()}\n`;
	}

	writeIndex(): void {
		mkdirp(this.dir);
		writeText(join(this.dir, "INDEX.md"), this.indexText());
	}

	/**
	 * Task-conditioned retrieval (Paper Appendix G): ranks active entries by lexical TF-IDF overlap
	 * against `query` (domain, EXPERIENCE.md, and harness paths) plus behavioral track-record boost.
	 */
	retrieve(query: string, opts: { exclude?: string[]; limit?: number } = {}): RetrievedEntry[] {
		const exclude = opts.exclude ?? [];
		const active = this.entries().filter((e) => !exclude.includes(e));
		if (!active.length) return [];

		const qFreq = new Map<string, number>();
		for (const t of tokenize(query)) qFreq.set(t, (qFreq.get(t) ?? 0) + 1);
		const qTokens = [...qFreq.keys()];
		const editByComp = new Map(this.editStats(exclude).map((s) => [s.component, s]));
		const docs = active.map((e) => {
			const s = this.stats(e);
			const h = this.harness(e);
			// Exclude `## Unsupported`, `## History`, and `## Status` from indexing so rejected notes
			// and cross-domain revision history lines never bloat doc norm or turn old entries into
			// vocabulary black holes that match unrelated future domains.
			const activeExp = this.experience(e).replace(
				/^##\s*(?:Unsupported|History|Status)\b[\s\S]*?(?=\n##\s|$(?![\s\S]))/gim,
				"",
			);
			const docText = `${e} ${s.domain} ${activeExp} ${Object.keys(h).join(" ")}`;
			const freq = new Map<string, number>();
			for (const t of tokenize(docText)) freq.set(t, (freq.get(t) ?? 0) + 1);
			return { e, s, h, freq };
		});

		// Document frequency for IDF weighting across the library.
		const df = new Map<string, number>();
		for (const d of docs) {
			for (const t of d.freq.keys()) df.set(t, (df.get(t) ?? 0) + 1);
		}
		const N = docs.length;
		const idfOf = (t: string) => Math.log(1 + (N + 1) / ((df.get(t) ?? 0) + 1));

		// Query norm for TF-IDF cosine similarity and query-length normalization.
		let normQ2 = 0;
		for (const [qt, qtf] of qFreq) {
			const wq = (1 + Math.log(qtf)) * idfOf(qt);
			normQ2 += wq * wq;
		}
		const normQ = Math.sqrt(normQ2);
		const lenNorm = Math.sqrt(Math.max(1, qTokens.length / 4));

		const ranked = docs.map((d) => {
			let rawLex = 0;
			let dot = 0;
			let matchedTokens = 0;
			let normD2 = 0;
			for (const [t, tf] of d.freq) {
				const wd = (1 + Math.log(tf)) * idfOf(t);
				normD2 += wd * wd;
			}
			const normD = Math.sqrt(normD2);
			// Pivoted document norm: preserves full query-length normalization (normQ) while
			// preventing thorough multi-paragraph EXPERIENCE.md entries from being unfairly penalized.
			const pivotedNormD = normD > 6 ? 6 + 0.35 * (normD - 6) : normD;
			for (const [qt, qtf] of qFreq) {
				const tf = d.freq.get(qt) ?? 0;
				if (!tf) continue;
				matchedTokens++;
				const idf = idfOf(qt);
				const wd = (1 + Math.log(tf)) * idf;
				const wq = (1 + Math.log(qtf)) * idf;
				rawLex += wd;
				dot += wq * wd;
			}
			const lex = rawLex / lenNorm;
			const similarity = normQ > 0 && pivotedNormD > 0 ? Math.round((dot / (normQ * pivotedNormD)) * 1000) / 1000 : 0;
			// Mild behavioral track-record boost (survival on past reuse; penalty for net-hurt components).
			const uses = d.s.uses.length;
			const kept = d.s.uses.filter((u) => u.kept).length;
			const trackBoost = uses > 0 ? 0.3 * (kept / uses) - (kept === 0 && uses >= 2 ? 0.25 : 0) : 0;
			let hurtPenalty = 0;
			for (const comp of Object.keys(d.h)) {
				if (comp === "APPEND_SYSTEM.md") continue;
				const es = editByComp.get(comp);
				if (es && es.hurt > es.helped) hurtPenalty += 0.2;
			}
			const lexical = Math.round(lex * 1000) / 1000;
			const score = Math.round((lex + trackBoost - hurtPenalty) * 1000) / 1000;
			return { entry: d.e, score, lexical, similarity, matchedTokens, created: d.s.created };
		});

		ranked.sort((a, b) => b.score - a.score || b.similarity - a.similarity || b.created.localeCompare(a.created) || a.entry.localeCompare(b.entry));
		const limit = opts.limit && opts.limit > 0 ? opts.limit : ranked.length;
		return ranked.slice(0, limit).map(({ entry, score, lexical, similarity, matchedTokens }) => ({ entry, score, lexical, similarity, matchedTokens }));
	}

	/** What a model session gets: INDEX.md, EDITS.md (when present), and active (or top-K / budget-fitted) entries. */
	exportTo(dst: string, excludeOrOpts: string[] | ExportOpts = []): void {
		const opts: ExportOpts = Array.isArray(excludeOrOpts) ? { exclude: excludeOrOpts } : excludeOrOpts;
		const exclude = opts.exclude ?? [];
		mkdirp(dst);
		const active = this.entries().filter((x) => !exclude.includes(x));
		const ranked =
			opts.query || (opts.maxEntries && opts.maxEntries > 0 && active.length > opts.maxEntries)
				? this.retrieve(opts.query ?? "", {
						exclude,
						limit: opts.maxEntries && opts.maxEntries > 0 ? opts.maxEntries : active.length,
					}).map((r) => r.entry)
				: active;
		const chosen: string[] = [];
		const budgetOmitted = new Set<string>();
		const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : Number.POSITIVE_INFINITY;
		let usedChars = 0;
		for (const e of ranked) {
			const h = this.harness(e);
			const exp = this.experience(e);
			const entryChars = exp.length + Object.values(h).reduce((sum, v) => sum + v.length, 0);
			// Drop whole entries when over budget (never silently truncate an entry mid-file);
			// always mount at least the #1 ranked entry when the budget is positive.
			if (chosen.length > 0 && usedChars + entryChars > maxChars) {
				budgetOmitted.add(e);
				continue;
			}
			chosen.push(e);
			usedChars += entryChars;
		}
		const mounted = new Set(chosen);
		writeText(join(dst, "INDEX.md"), this.indexText(exclude, mounted, budgetOmitted));
		const editsMd = this.editsText(exclude);
		if (editsMd) writeText(join(dst, "EDITS.md"), editsMd);
		for (const e of chosen) {
			writeTree(this.harness(e), join(dst, e, "harness"));
			writeText(join(dst, e, "EXPERIENCE.md"), this.experience(e));
		}
	}

	/** Retired entry names stored under `_archive/`. */
	archived(): string[] {
		const a = join(this.dir, ARCHIVE);
		if (!existsSync(a)) return [];
		return readdirSync(a)
			.filter((e) => existsSync(join(a, e, "EXPERIENCE.md")))
			.sort();
	}

	/**
	 * Evidence-driven auto-pruning (Paper Appendix G): retires entries that were repeatedly
	 * reused yet never survived probing (`uses >= minUses && kept === 0`), or whose dedicated
	 * components repeatedly hurt (`hurt >= minHurt && helped === 0`). Nothing is deleted.
	 */
	prune(opts: { minUses?: number; minHurt?: number; dryRun?: boolean } = {}): Array<{ entry: string; reason: string }> {
		const minUses = opts.minUses ?? 3;
		const minHurt = opts.minHurt ?? 2;
		const editByComp = new Map(this.editStats().map((s) => [s.component, s]));
		const pruned: Array<{ entry: string; reason: string }> = [];

		for (const e of this.entries()) {
			const s = this.stats(e);
			const reused = s.uses.length;
			const kept = s.uses.filter((u) => u.kept).length;
			let reason: string | null = null;
			if (reused >= minUses && kept === 0) {
				reason = `auto-pruned: reused ${reused}×, kept after probing 0×`;
			} else {
				const h = this.harness(e);
				const dedicated = Object.keys(h).filter((k) => k !== "APPEND_SYSTEM.md");
				if (dedicated.length > 0) {
					const bad = dedicated.filter((k) => {
						const es = editByComp.get(k);
						return es && es.hurt >= minHurt && es.helped === 0;
					});
					if (bad.length === dedicated.length) {
						reason = `auto-pruned: component(s) ${bad.join(", ")} marked hurt >=${minHurt}× with 0 helped`;
					}
				}
			}
			if (reason) {
				pruned.push({ entry: e, reason });
				if (!opts.dryRun) this.retire(e, reason);
			}
		}
		if (!opts.dryRun && pruned.length) this.writeIndex();
		return pruned;
	}

	/**
	 * Find overlapping same-domain library entries (Paper Appendix G) based on shared component
	 * paths or high line containment (>= threshold). Newer / higher-kept entry is the survivor.
	 */
	findOverlaps(threshold = 0.75): OverlapPair[] {
		const active = this.entries();
		const meta = active.map((e) => ({ e, s: this.stats(e), h: this.harness(e) }));
		const out: OverlapPair[] = [];
		const claimed = new Set<string>();

		const rankEntry = (m: (typeof meta)[number]) => {
			const kept = m.s.uses.filter((u) => u.kept).length;
			return kept * 1000 + m.s.revisions.length * 10;
		};

		for (let i = 0; i < meta.length; i++) {
			const a = meta[i];
			if (claimed.has(a.e)) continue;
			for (let j = i + 1; j < meta.length; j++) {
				const b = meta[j];
				if (claimed.has(b.e)) continue;
				if (a.s.domain !== b.s.domain) continue;
				const aText = Object.values(a.h).join("\n");
				const bText = Object.values(b.h).join("\n");
				if (!aText.trim() || !bText.trim()) continue;
				const aInB = containment(aText, "", bText);
				const bInA = containment(bText, "", aText);
				const alwaysOn = new Set(["APPEND_SYSTEM.md", "GUARDRAILS.md", "TOOL_GUIDANCE.md", "MEMORY.md"]);
				const sharedPaths = Object.keys(a.h).filter((k) => !alwaysOn.has(k) && k in b.h);
				const sharedContentOverlap = sharedPaths.length
					? Math.max(...sharedPaths.map((k) => Math.max(containment(a.h[k], "", b.h[k]), containment(b.h[k], "", a.h[k]))))
					: 0;
				const overlap = Math.max(aInB, bInA);
				const sharedComponentMatch = sharedPaths.length > 0 && sharedContentOverlap >= 0.5 && overlap >= 0.35;
				if (overlap < threshold && !sharedComponentMatch) continue;

				// Prefer higher proven survival, breaking ties in favor of the newer entry (b).
				const aWins = rankEntry(a) > rankEntry(b) || (rankEntry(a) === rankEntry(b) && bInA > aInB + 0.05);
				const survivor = aWins ? a : b;
				const retired = aWins ? b : a;
				out.push({
					kept: survivor.e,
					retired: retired.e,
					overlap: Math.round(overlap * 1000) / 1000,
					sharedComponents: sharedPaths.sort(),
				});
				claimed.add(retired.e);
				if (retired.e === a.e) break;
			}
		}
		return out;
	}

	/**
	 * Consolidate overlapping same-domain entries (Paper Appendix G): merges unique non-conflicting
	 * components (skills, scripts, MEMORY.md lines) into the surviving entry, records provenance in
	 * its EXPERIENCE.md, and retires the superseded entry into `_archive/`.
	 */
	consolidateOverlaps(opts: { threshold?: number; dryRun?: boolean; job?: string } = {}): OverlapPair[] {
		const pairs = this.findOverlaps(opts.threshold ?? 0.75);
		if (opts.dryRun || !pairs.length) return pairs;
		for (const p of pairs) {
			const keptH = { ...this.harness(p.kept) };
			const oldH = this.harness(p.retired);
			let mergedAny = false;
			for (const [rel, text] of Object.entries(oldH)) {
				if ((rel === "APPEND_SYSTEM.md" || rel === "MEMORY.md" || rel === "GUARDRAILS.md" || rel === "TOOL_GUIDANCE.md") && keptH[rel]) {
					const curLines = new Set(keptH[rel].split("\n").map(norm));
					const extra = text.split("\n").filter((l) => l.trim() && !curLines.has(norm(l)));
					if (extra.length) {
						keptH[rel] = `${keptH[rel].trimEnd()}\n${extra.join("\n")}\n`;
						mergedAny = true;
					}
				} else if (!(rel in keptH)) {
					keptH[rel] = text;
					mergedAny = true;
				}
			}
			if (mergedAny) writeTree(keptH, join(this.dir, p.kept, "harness"));
			const curExp = this.experience(p.kept).trimEnd();
			const note = `- consolidated \`${p.retired}\` (overlap ${(p.overlap * 100).toFixed(0)}%${p.sharedComponents.length ? `; shared: ${p.sharedComponents.join(", ")}` : ""})`;
			const nextExp = /^##\s*History\b/im.test(curExp) ? `${curExp}\n${note}\n` : `${curExp}\n\n## History\n${note}\n`;
			this.revise(p.kept, nextExp, opts.job ?? "upkeep", p.retired, `consolidated overlapping entry ${p.retired}`);
			this.retire(p.retired, `consolidated into ${p.kept} (overlap ${(p.overlap * 100).toFixed(0)}%)`);
		}
		this.writeIndex();
		return pairs;
	}

	/** Run both evidence-driven pruning and overlap consolidation (Paper Appendix G upkeep). */
	upkeep(opts: { dryRun?: boolean; minUses?: number; minHurt?: number; overlapThreshold?: number; job?: string } = {}): UpkeepReport {
		const activeBefore = this.entries().length;
		const pruned = this.prune({ minUses: opts.minUses, minHurt: opts.minHurt, dryRun: opts.dryRun });
		const consolidated = this.consolidateOverlaps({
			threshold: opts.overlapThreshold,
			dryRun: opts.dryRun,
			job: opts.job,
		});
		const activeAfter = opts.dryRun ? activeBefore - pruned.length - consolidated.length : this.entries().length;
		return { activeBefore, activeAfter, pruned, consolidated };
	}

	/** Entries named in editor/composer notes, as `<entry>/` or the bare entry id (ignoring negated non-reuse lines). */
	cited(notes: string): string[] {
		const negated =
			/\b(?:reused\s+(?:none|nothing)|no\s+library\s+entr(?:y|ies)\s+(?:reused|applied|copied)|did\s+not\s+(?:copy|reuse|use)|neither\s+applies|not\s+(?:reused|copied|applicable))\b/i;
		const positiveNotes = notes
			.split("\n")
			.filter((l) => !negated.test(l))
			.join("\n");
		return this.entries().filter((e) => new RegExp(`(?<![\\w-])${escapeRe(e)}(?![\\w-])`).test(positiveNotes));
	}
}

// ---------------------------------------------------------------- provenance (App. E.2)

function meaningful(line: string): boolean {
	const t = line.trim();
	if (t.length < 12) return false;
	if (/^(---|```|name:|description:|#+\s*$)/.test(t)) return false;
	return /[A-Za-z]{3}/.test(t);
}

const norm = (l: string) => l.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Containment: the share of non-boilerplate lines that `next` adds over `base` and that
 * appear in `source`. 1 = everything new was taken from the source.
 */
export function containment(next: string, base: string, source: string): number {
	const baseLines = new Set(base.split("\n").map(norm));
	const added = next.split("\n").filter((l) => meaningful(l) && !baseLines.has(norm(l)));
	if (!added.length) return 0;
	const src = new Set(source.split("\n").map(norm));
	return added.filter((l) => src.has(norm(l))).length / added.length;
}

/** Per library entry: how much of `tree` (over `base`) came from that entry, same component paths. */
export function provenance(tree: Tree, base: Tree, lib: Library, entries = lib.entries()): Record<string, number> {
	const out: Record<string, number> = {};
	for (const e of entries) {
		const h = lib.harness(e);
		let added = 0;
		let found = 0;
		for (const [path, text] of Object.entries(tree)) {
			if (text === base[path]) continue;
			const baseLines = new Set((base[path] ?? "").split("\n").map(norm));
			const lines = text.split("\n").filter((l) => meaningful(l) && !baseLines.has(norm(l)));
			added += lines.length;
			// Same component: the same path, or (for a skill copied under a new name) the same
			// file inside any of the entry's skills.
			const sub = /^skills\/[^/]+\/(.+)$/.exec(path)?.[1];
			const sources = h[path] !== undefined ? [h[path]] : sub ? Object.entries(h).filter(([q]) => q.startsWith("skills/") && q.endsWith(`/${sub}`)).map(([, t]) => t) : [];
			const srcSet = new Set(sources.join("\n").split("\n").map(norm));
			found += lines.filter((l) => srcSet.has(norm(l))).length;
		}
		out[e] = added ? Math.round((1000 * found) / added) / 1000 : 0;
	}
	return out;
}
