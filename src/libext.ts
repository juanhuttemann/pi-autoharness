import { discoverAndLoadExtensions, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	private hostPi: ExtensionAPI;

	constructor(hostPi: ExtensionAPI) {
		this.hostPi = hostPi;
	}

	/** Reset active extensions (e.g. on session_start or when a prompt has no matching entries). */
	clear(): void {
		this.active = [];
	}

	/** Names of currently active library extensions (for status/testing). */
	activeNames(): string[] {
		return this.active.map((e) => `${e.entry}/${e.name}`);
	}

	/**
	 * Load and activate matched library extensions for this run, forwarding `before_agent_start`
	 * so each extension initializes its per-prompt state cleanly.
	 */
	async activate(extensions: RetrievedExtension[], event: unknown, ctx: ExtensionContext): Promise<void> {
		this.active = [];
		if (!extensions.length) return;
		const loaded: LoadedLibraryExtension[] = [];
		for (const ext of extensions) {
			const inst = await this.loadOne(ext);
			if (inst) loaded.push(inst);
		}
		this.active = loaded;
		for (const inst of this.active) {
			for (const fn of inst.handlers.get("before_agent_start") ?? []) {
				try {
					await fn(event, ctx);
				} catch {
					/* isolate library extension errors */
				}
			}
		}
	}

	private async loadOne(ext: RetrievedExtension): Promise<LoadedLibraryExtension | null> {
		let mtimeMs = 0;
		let source = "";
		try {
			mtimeMs = statSync(ext.filePath).mtimeMs;
			source = readFileSync(ext.filePath, "utf8");
		} catch {
			return null;
		}
		const key = `${ext.filePath}:${mtimeMs}`;
		if (this.cache.has(key)) return this.cache.get(key) ?? null;

		// Re-run static tripwire before importing (defense in depth against tampered files).
		const errs = staticErrors({ [`extensions/${ext.name}.ts`]: source });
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
			const scopedPi = this.createScopedApi(handlers);
			mod.default(scopedPi);
			const inst: LoadedLibraryExtension = { key, entry: ext.entry, name: ext.name, handlers };
			this.cache.set(key, inst);
			return inst;
		} catch {
			// Fall back to Pi's own jiti loader (resolves @earendil-works/pi-* and typebox aliases
			// even when the library lives outside node_modules, e.g. ~/.pi/agent/pi-autoharness/library/).
			const emptyDir = mkdtempSync(join(tmpdir(), "pi-autoharness-libext-"));
			try {
				const loaded = await discoverAndLoadExtensions([ext.filePath], emptyDir, emptyDir);
				const first = loaded.extensions[0];
				if (!first) {
					this.cache.set(key, null);
					return null;
				}
				const handlers = new Map<string, AnyHandler[]>();
				for (const [ev, list] of first.handlers.entries()) {
					handlers.set(ev, list as unknown as AnyHandler[]);
				}
				const inst: LoadedLibraryExtension = { key, entry: ext.entry, name: ext.name, handlers };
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

	private createScopedApi(handlers: Map<string, AnyHandler[]>): ExtensionAPI {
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
				// Disallow library extensions from registering global commands, shortcuts, flags, or providers.
				if (
					prop === "registerCommand" ||
					prop === "registerShortcut" ||
					prop === "registerFlag" ||
					prop === "registerProvider" ||
					prop === "registerTool"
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
}
