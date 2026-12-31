import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./util.ts";

/**
 * Split "provider/id" into its parts. A doubled "provider/provider/id" (configs written
 * before model ids were normalized) splits into provider + "provider/id" as the rest.
 */
export function splitModelId(m: string): [string, string] {
	const i = m.indexOf("/");
	return i < 0 ? [m, ""] : [m.slice(0, i), m.slice(i + 1)];
}

export interface RegistryModel {
	provider: string;
	id: string;
	baseUrl?: string;
}

export interface ModelLookupRegistry<M extends RegistryModel = RegistryModel> {
	find(provider: string, id: string): M | undefined;
	getAvailable?(): M[];
	hasConfiguredAuth?(model: M): boolean;
}

/**
 * Resolve a model string ("provider/id", or a doubled "provider/provider/id" from old
 * configs) through the registry. Registry entries can store a slash inside the id itself
 * (e.g. OpenRouter or custom gateways with ids like "org/model-name"), so find() must be
 * tried with every split, and the true provider comes from the matched model, not the string.
 */
export function resolveModelId<M extends RegistryModel>(registry: ModelLookupRegistry<M>, m: string): M | undefined {
	const tries: Array<[string, string]> = [];
	const i = m.indexOf("/");
	if (i > 0) {
		const head = m.slice(0, i);
		const rest = m.slice(i + 1);
		// Registry entries can carry a slash inside the model id itself (e.g. provider
		// "openrouter", id "anthropic/claude-…", or provider "acme", id "acme/model").
		// Try both split readings and fall back to scanning available models.
		tries.push([head, rest]); // provider + bare/slash id
		tries.push([head, m]); // id itself carries the provider prefix
		const j = rest.indexOf("/");
		if (j > 0) tries.push([head, rest.slice(j + 1)]); // doubled provider in an old config
	}
	for (const [provider, id] of tries) {
		const found = registry.find(provider, id);
		if (found) return found;
	}
	try {
		const all = registry.getAvailable?.() ?? [];
		const hit = all.find((x) => `${x.provider}/${x.id}` === m || x.id === m);
		if (hit) return hit;
	} catch {
		/* a registry without getAvailable: nothing more to try */
	}
	return undefined;
}

export type ModelCheckResult<M extends RegistryModel = RegistryModel> =
	| { ok: true; model: M; qualified: string }
	| { ok: false; reason: "not_found" | "no_auth"; message: string };

/**
 * Verify that a chosen model exists in Pi's registry AND has configured auth before
 * starting a background /learn job (avoids failing on the first request mid-run).
 */
export function validateModelChoice<M extends RegistryModel>(
	registry: ModelLookupRegistry<M>,
	ref: string,
	configHint?: string,
): ModelCheckResult<M> {
	const model = resolveModelId(registry, ref);
	if (!model) {
		let diag = "";
		try {
			const av = registry.getAvailable?.().map((x) => `${x.provider}/${x.id}`) ?? [];
			if (av.length) diag = ` [available: ${av.slice(0, 12).join(", ")}${av.length > 12 ? `, … +${av.length - 12} more` : ""}]`;
		} catch {
			/* diagnostics must not mask the real error */
		}
		const hint = configHint ? ` Check /model, /learn model, or edit ${configHint}.` : " Check /model or /learn model.";
		return { ok: false, reason: "not_found", message: `Model ${ref} is not available${diag}.${hint}` };
	}
	const qualified = `${model.provider}/${model.id}`;
	if (registry.hasConfiguredAuth && !registry.hasConfiguredAuth(model)) {
		return {
			ok: false,
			reason: "no_auth",
			message: `Pi has no sign-in for ${model.provider}, so ${qualified} cannot answer a run. Pick another with /learn model or /model.`,
		};
	}
	return { ok: true, model, qualified };
}

const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/i;

/**
 * Strip a trailing Pi thinking-level suffix (`:high`, `:low`, etc.) while preserving
 * provider model tags/variants such as OpenRouter `:free` / `:tee` / `:batch` or Ollama `:32b`.
 */
export function stripThinkingSuffix(id: string): string {
	return id.replace(THINKING_SUFFIX, "");
}

/**
 * Normalize a model reference to "provider/id". Session files and message events store
 * `provider` alongside `model`: `model` may be bare (`q`), already start with `${provider}/`
 * (`arc-inference/qwen4-…`), or carry an org slash under a gateway provider (`openrouter` +
 * `z-ai/glm-5.3:free`). Prefix `provider/` unless `model` already starts with `${provider}/`,
 * and strip only trailing Pi thinking suffixes (preserving `:free`, `:tee`, `:batch`, `:32b`, etc.).
 */
export function normalizeModelId(provider: string | undefined, model: string | undefined): string | null {
	if (!model) return null;
	const id = stripThinkingSuffix(model);
	if (!id) return null;
	if (!provider) return id.includes("/") ? id : null;
	if (id.startsWith(`${provider}/`)) return id;
	return `${provider}/${id}`;
}

/**
 * The models this user actually uses, best first: their default model, their scoped
 * models, then the models that answered most in their recent sessions.
 */
export function familiarModels(agentDir: string, scoped: string[], recentFiles = 30): string[] {
	const out: string[] = [];
	const add = (m: string | undefined) => {
		if (m && !out.includes(m)) out.push(m);
	};
	const s = readJson<{ defaultProvider?: string; defaultModel?: string }>(join(agentDir, "settings.json"), {});
	if (s.defaultProvider && s.defaultModel) add(`${s.defaultProvider}/${s.defaultModel}`);
	for (const m of scoped) add(m);
	const counts = new Map<string, number>();
	const root = join(agentDir, "sessions");
	if (existsSync(root)) {
		const files: Array<{ f: string; t: number }> = [];
		for (const d of readdirSync(root)) {
			const dd = join(root, d);
			if (!statSync(dd).isDirectory()) continue;
			for (const f of readdirSync(dd)) if (f.endsWith(".jsonl")) files.push({ f: join(dd, f), t: statSync(join(dd, f)).mtimeMs });
		}
		for (const { f } of files.sort((a, b) => b.t - a.t).slice(0, recentFiles)) {
			for (const line of readFileSync(f, "utf8").split("\n")) {
				if (!line.includes('"assistant"')) continue;
				try {
					const m = JSON.parse(line).message as { role?: string; provider?: string; model?: string } | undefined;
					if (m?.role === "assistant" && m.provider && m.model) {
						const ref = normalizeModelId(m.provider, m.model);
						if (ref) counts.set(ref, (counts.get(ref) ?? 0) + 1);
					}
				} catch {
					/* partial line */
				}
			}
		}
	}
	for (const [m] of [...counts].sort((a, b) => b[1] - a[1])) add(m);
	return out;
}

/** Models whose "provider/id" contains every word of the query (case-insensitive). */
export function searchModels(available: string[], query: string): string[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return [];
	const hits = available.filter((m) => words.every((w) => m.toLowerCase().includes(w)));
	const exact = hits.find((m) => m.toLowerCase() === query.trim().toLowerCase());
	return exact ? [exact] : hits;
}
