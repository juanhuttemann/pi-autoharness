import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionContext,
	NormalizedBuildSystemPromptOptions,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { staticErrors } from "./extcheck.ts";
import type { RetrievedExtension } from "./retrieve.ts";
import { rmrf } from "./util.ts";

type AnyHandler = (event: unknown, ctx: ExtensionContext) => unknown;

interface LoadedLibraryExtension {
	key: string;
	entry: string;
	name: string;
	handlers: Map<string, AnyHandler[]>;
	tools: Map<string, ToolDefinition>;
}

interface StartEventLike {
	systemPromptOptions?: NormalizedBuildSystemPromptOptions;
}

/**
 * Scoped runtime dispatcher for `extensions/*.ts` stored inside matched Experience Library entries.
 *
 * - Only activates extensions belonging to the current prompt's matched library entries.
 * - Unrelated prompts invoke zero library extension hooks.
 * - Re-verifies `staticErrors()` before loading any file (blocks network, env, eval, dynamic imports).
 * - Reloads automatically if the file's mtime changes (no `/reload` needed after `/learn`).
 * - Isolates runtime exceptions so a library extension can never disrupt the user's Pi session.
 */
export class LibraryExtensionHost {
	private cache = new Map<string, LoadedLibraryExtension | null>();
	private active: LoadedLibraryExtension[] = [];
	private registeredTools = new Set<string>();
	private activeTools = new Map<string, ToolDefinition>();
	private hostPi: ExtensionAPI;

	constructor(hostPi: ExtensionAPI) {
		this.hostPi = hostPi;
	}

	/** Reset active extensions and deactivate any scoped library tools (e.g. on session_start or unrelated prompts). */
	clear(event?: unknown): void {
		this.active = [];
		this.syncTools(new Map(), event as StartEventLike | undefined);
	}

	/** Names of currently active library extensions (for status/testing). */
	activeNames(): string[] {
		return this.active.map((e) => `${e.entry}/${e.name}`);
	}

	/** Names of currently active custom tools registered by matched library extensions. */
	activeToolNames(): string[] {
		return [...this.activeTools.keys()].sort();
	}

	/** Compact summaries of currently active custom tools registered by matched library extensions. */
	activeToolSummaries(): Array<{ name: string; description: string }> {
		return [...this.activeTools.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([name, def]) => ({
				name,
				description: (def.promptSnippet || def.description || "").replace(/\s+/g, " ").trim().slice(0, 180),
			}));
	}

	/**
	 * Load and activate matched library extensions (and their scoped custom tools) for this run,
	 * forwarding `before_agent_start` so each extension initializes its per-prompt state cleanly.
	 */
	async activate(
		extensions: RetrievedExtension[],
		event: unknown,
		ctx: ExtensionContext,
	): Promise<{ message?: unknown } | undefined> {
		this.active = [];
		if (!extensions.length) {
			this.syncTools(new Map(), event as StartEventLike | undefined);
			return undefined;
		}
		const cwd = ctx?.cwd || process.cwd();
		const loaded: LoadedLibraryExtension[] = [];
		for (const ext of extensions) {
			const inst = await this.loadOne(ext, cwd);
			if (inst) loaded.push(inst);
		}
		this.active = loaded;
		const nextTools = new Map<string, ToolDefinition>();
		for (const inst of this.active) {
			for (const [name, def] of inst.tools.entries()) {
				if (!nextTools.has(name)) nextTools.set(name, def);
			}
		}
		this.syncTools(nextTools, event as StartEventLike | undefined);
		let firstMessage: unknown;
		for (const inst of this.active) {
			for (const fn of inst.handlers.get("before_agent_start") ?? []) {
				try {
					const res = (await fn(event, ctx)) as { message?: unknown } | undefined;
					if (firstMessage === undefined && res && typeof res === "object" && res.message !== undefined) {
						firstMessage = res.message;
					}
				} catch {
					/* isolate library extension errors */
				}
			}
		}
		return firstMessage !== undefined ? { message: firstMessage } : undefined;
	}

	private syncTools(nextTools: Map<string, ToolDefinition>, event?: StartEventLike): void {
		const opts = event?.systemPromptOptions;
		const prevActive = new Set(this.activeTools.keys());
		if (!nextTools.size && !prevActive.size) return;

		const existingAll = new Set<string>();
		try {
			for (const t of this.hostPi.getAllTools?.() ?? []) existingAll.add(t.name);
		} catch {
			/* hostPi may be a minimal test double */
		}

		const activated = new Map<string, ToolDefinition>();
		for (const [name, def] of nextTools.entries()) {
			// Never overwrite a built-in or user-installed tool we did not register ourselves.
			if (existingAll.has(name) && !this.registeredTools.has(name)) continue;
			try {
				this.hostPi.registerTool?.(def);
				this.registeredTools.add(name);
				activated.set(name, def);
			} catch {
				/* isolate tool registration errors */
			}
		}

		this.activeTools = new Map(activated.entries());
		const currentSelected = opts?.selectedTools
			? [...opts.selectedTools]
			: (() => {
					try {
						return [...(this.hostPi.getActiveTools?.() ?? [])];
					} catch {
						return [];
					}
				})();
		const nextSelected = currentSelected.filter((n) => !prevActive.has(n) || activated.has(n));
		for (const name of activated.keys()) {
			if (!nextSelected.includes(name)) nextSelected.push(name);
		}

		if (opts) {
			opts.selectedTools = nextSelected;
			for (const removed of prevActive) {
				if (!activated.has(removed)) {
					delete opts.toolSnippets[removed];
					delete opts.toolGuidelines[removed];
				}
			}
			const forcedNotes: string[] = [];
			for (const [name, def] of activated.entries()) {
				if (def.promptSnippet) opts.toolSnippets[name] = def.promptSnippet;
				if (def.promptGuidelines?.length) opts.toolGuidelines[name] = [...def.promptGuidelines];
				if (opts.forceSystemPrompt !== undefined) {
					const desc = def.promptSnippet || def.description;
					forcedNotes.push(`- ${name}: ${desc}`);
					for (const g of def.promptGuidelines ?? []) forcedNotes.push(`  - ${g}`);
				}
			}
			if (opts.forceSystemPrompt !== undefined && forcedNotes.length) {
				opts.forceSystemPrompt = `${opts.forceSystemPrompt.trimEnd()}\n\n<pi-autoharness-tools>\n${forcedNotes.join("\n")}\n</pi-autoharness-tools>`;
			}
		}
		if (nextSelected.length || prevActive.size) {
			try {
				this.hostPi.setActiveTools?.(nextSelected);
			} catch {
				/* isolate runtime tool-list update errors */
			}
		}
	}

	private async loadOne(ext: RetrievedExtension, cwd: string): Promise<LoadedLibraryExtension | null> {
		const isDirExt = basename(ext.filePath) === "index.ts" && basename(dirname(ext.filePath)) === ext.name;
		let mtimeMs = 0;
		const tree: Record<string, string> = {};
		try {
			if (isDirExt) {
				const dir = dirname(ext.filePath);
				for (const f of readdirSync(dir).sort()) {
					if (!f.endsWith(".ts")) continue;
					const fp = join(dir, f);
					mtimeMs = Math.max(mtimeMs, statSync(fp).mtimeMs);
					tree[`extensions/${ext.name}/${f}`] = readFileSync(fp, "utf8");
				}
			} else {
				mtimeMs = statSync(ext.filePath).mtimeMs;
				tree[`extensions/${ext.name}.ts`] = readFileSync(ext.filePath, "utf8");
			}
		} catch {
			return null;
		}
		if (!Object.keys(tree).length) return null;
		const key = `${ext.filePath}:${mtimeMs}`;
		if (this.cache.has(key)) return this.cache.get(key) ?? null;

		// Re-run static tripwire across all files of the extension before importing (defense in depth).
		const errs = staticErrors(tree);
		if (errs.length > 0) {
			this.cache.set(key, null);
			return null;
		}

		try {
			const url = `${pathToFileURL(ext.filePath).href}?t=${Math.trunc(mtimeMs)}`;
			const mod = (await import(url)) as { default?: (pi: ExtensionAPI) => void };
			if (typeof mod.default !== "function") {
				this.cache.set(key, null);
				return null;
			}
			const handlers = new Map<string, AnyHandler[]>();
			const tools = new Map<string, ToolDefinition>();
			const scopedPi = this.createScopedApi(handlers, tools);
			mod.default(scopedPi);
			const inst: LoadedLibraryExtension = { key, entry: ext.entry, name: ext.name, handlers, tools };
			this.cache.set(key, inst);
			return inst;
		} catch {
			// Fall back to Pi's own jiti loader (resolves @earendil-works/pi-* and typebox aliases
			// even when the library lives outside node_modules, e.g. ~/.pi/agent/pi-autoharness/library/).
			const emptyDir = mkdtempSync(join(tmpdir(), "pi-autoharness-libext-"));
			try {
				const loader = (piCodingAgent as { discoverAndLoadExtensions?: typeof piCodingAgent.discoverAndLoadExtensions })
					.discoverAndLoadExtensions;
				if (typeof loader !== "function") {
					this.cache.set(key, null);
					return null;
				}
				const loaded = await loader([ext.filePath], cwd || process.cwd(), emptyDir);
				const first = loaded.extensions[0];
				if (!first) {
					this.cache.set(key, null);
					return null;
				}
				// Bind the loaded extension's runtime callbacks to the live hostPi so appendEntry,
				// sendMessage, setThinkingLevel, etc. work cleanly inside jiti-loaded extensions.
				const rt = loaded.runtime as unknown as Record<string, unknown> | undefined;
				if (rt) {
					if (typeof this.hostPi.sendMessage === "function") rt.sendMessage = this.hostPi.sendMessage.bind(this.hostPi);
					if (typeof this.hostPi.appendEntry === "function") rt.appendEntry = this.hostPi.appendEntry.bind(this.hostPi);
					if (typeof this.hostPi.setThinkingLevel === "function") rt.setThinkingLevel = this.hostPi.setThinkingLevel.bind(this.hostPi);
					if (typeof this.hostPi.getThinkingLevel === "function") rt.getThinkingLevel = this.hostPi.getThinkingLevel.bind(this.hostPi);
					if (typeof this.hostPi.getActiveTools === "function") rt.getActiveTools = this.hostPi.getActiveTools.bind(this.hostPi);
					if (typeof this.hostPi.getAllTools === "function") rt.getAllTools = this.hostPi.getAllTools.bind(this.hostPi);
					if (typeof this.hostPi.setActiveTools === "function") rt.setActiveTools = this.hostPi.setActiveTools.bind(this.hostPi);
					rt.refreshTools = () => {};
				}
				const handlers = new Map<string, AnyHandler[]>();
				for (const [ev, list] of first.handlers.entries()) {
					handlers.set(ev, list as unknown as AnyHandler[]);
				}
				const tools = new Map<string, ToolDefinition>();
				for (const [name, entry] of first.tools.entries()) {
					tools.set(name, entry.definition);
				}
				const inst: LoadedLibraryExtension = { key, entry: ext.entry, name: ext.name, handlers, tools };
				this.cache.set(key, inst);
				return inst;
			} catch {
				this.cache.set(key, null);
				return null;
			} finally {
				rmrf(emptyDir);
			}
		}
	}

	private createScopedApi(handlers: Map<string, AnyHandler[]>, tools: Map<string, ToolDefinition>): ExtensionAPI {
		const host = this.hostPi;
		return new Proxy(host, {
			get(target, prop, receiver) {
				if (prop === "on") {
					return (eventName: string, fn: AnyHandler) => {
						const arr = handlers.get(eventName) ?? [];
						arr.push(fn);
						handlers.set(eventName, arr);
					};
				}
				if (prop === "registerTool") {
					return (def: ToolDefinition) => {
						if (def && typeof def.name === "string" && def.name) tools.set(def.name, def);
					};
				}
				// Disallow library extensions from registering global commands, shortcuts, flags, or providers.
				if (
					prop === "registerCommand" ||
					prop === "registerShortcut" ||
					prop === "registerFlag" ||
					prop === "registerProvider"
				) {
					return () => undefined;
				}
				return Reflect.get(target, prop, receiver);
			},
		});
	}

	async dispatchNotify(eventName: string, event: unknown, ctx: ExtensionContext): Promise<void> {
		if (!this.active.length) return;
		for (const inst of this.active) {
			for (const fn of inst.handlers.get(eventName) ?? []) {
				try {
					await fn(event, ctx);
				} catch {
					/* isolate library extension errors */
				}
			}
		}
	}

	async dispatchToolCall(event: unknown, ctx: ExtensionContext): Promise<Record<string, unknown> | undefined> {
		if (!this.active.length) return undefined;
		for (const inst of this.active) {
			for (const fn of inst.handlers.get("tool_call") ?? []) {
				try {
					const res = (await fn(event, ctx)) as Record<string, unknown> | undefined;
					if (res && res.block === true) return res;
				} catch {
					/* isolate library extension errors */
				}
			}
		}
		return undefined;
	}

	async dispatchToolResult(event: Record<string, unknown>, ctx: ExtensionContext): Promise<Record<string, unknown> | undefined> {
		if (!this.active.length) return undefined;
		let merged: Record<string, unknown> | undefined;
		const cur = { ...event };
		for (const inst of this.active) {
			for (const fn of inst.handlers.get("tool_result") ?? []) {
				try {
					const res = (await fn(cur, ctx)) as Record<string, unknown> | undefined;
					if (res && typeof res === "object") {
						merged = { ...(merged ?? {}), ...res };
						Object.assign(cur, res);
					}
				} catch {
					/* isolate library extension errors */
				}
			}
		}
		return merged;
	}

	async dispatchActionableBoundary(
		eventName: "turn_end" | "agent_before_settle",
		event: Record<string, unknown>,
		ctx: ExtensionContext,
	): Promise<{ entries?: unknown[]; continue?: boolean } | undefined> {
		if (!this.active.length) return undefined;
		let entries = Array.isArray(event.entries) ? [...event.entries] : [];
		let shouldContinue = Boolean(event.continue);
		let changed = false;
		for (const inst of this.active) {
			for (const fn of inst.handlers.get(eventName) ?? []) {
				try {
					const res = (await fn({ ...event, entries, continue: shouldContinue }, ctx)) as
						| { entries?: unknown[]; continue?: boolean }
						| undefined;
					if (res && typeof res === "object") {
						if (Array.isArray(res.entries)) {
							entries = [...res.entries];
							changed = true;
						}
						if (typeof res.continue === "boolean") {
							shouldContinue = res.continue;
							changed = true;
						}
					}
				} catch {
					/* isolate library extension errors */
				}
			}
		}
		return changed ? { entries, continue: shouldContinue } : undefined;
	}

	async dispatchContext(
		event: Record<string, unknown>,
		ctx: ExtensionContext,
	): Promise<{ messages: unknown[] } | undefined> {
		if (!this.active.length) return undefined;
		let messages = Array.isArray(event.messages) ? [...event.messages] : [];
		let changed = false;
		for (const inst of this.active) {
			for (const fn of inst.handlers.get("context") ?? []) {
				try {
					const res = (await fn({ ...event, messages }, ctx)) as { messages?: unknown[] } | undefined;
					if (res && Array.isArray(res.messages)) {
						messages = res.messages;
						changed = true;
					}
				} catch {
					/* isolate library extension errors */
				}
			}
		}
		return changed ? { messages } : undefined;
	}

	async dispatchSessionBeforeCompact(
		event: Record<string, unknown>,
		ctx: ExtensionContext,
	): Promise<Record<string, unknown> | undefined> {
		if (!this.active.length) return undefined;
		for (const inst of this.active) {
			for (const fn of inst.handlers.get("session_before_compact") ?? []) {
				try {
					const res = (await fn(event, ctx)) as Record<string, unknown> | undefined;
					if (res && (res.cancel === true || res.compaction !== undefined)) return res;
				} catch {
					/* isolate library extension errors */
				}
			}
		}
		return undefined;
	}
}
