import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { configHash } from "./agentdir.ts";
import { type Args, parseArgs, USAGE } from "./args.ts";
import { type Config, loadConfig, loadInstalled, migrateLegacyStateDir, paths, saveConfig } from "./config.ts";
import { EDITOR_MAX_TOKENS, Job, REFLECT_MAX_TOKENS, SCOPES, STAGES, type TaskSummary } from "./engine.ts";
import { activeOverlay, commitLibrary, lastLibraryBackup, undo, undoLibrary } from "./install.ts";
import { familiarModels, resolveModelId, searchModels, validateModelChoice } from "./pick.ts";
import { type PickerState, rankModels, renderPicker, stepPickerInput } from "./picker.ts";
import { CHILD_ENV } from "./pi.ts";
import { Library } from "./library.ts";
import { LibraryExtensionHost } from "./libext.ts";
import { acquireJobLock, activeJobLock, clearStopSentinel, writeStopSentinel } from "./lock.ts";
import { Limiter, looksLocal } from "./proxy.ts";
import { applyPromptInjection, formatPromptInjectionBlock, type PromptInjection, retrieveForPrompt } from "./retrieve.ts";
import { sandboxName, sandboxProblem } from "./sandbox.ts";
import { captureStart, loadSnap, reconstructStart } from "./snapshot.ts";
import { learnTask, loadFolderTasks, readSession, type Task } from "./tasks.ts";
import { type Tree } from "./tree.ts";
import { rmrf, stamp, writeText } from "./util.ts";
import { clock, type Progress, renderProgress } from "./widget.ts";
import { type AblationResult, ablateLibrary, ablationTable } from "./verify.ts";

export default function (pi: ExtensionAPI) {
	// Inside the pi processes /learn starts (probes, editors) this extension does nothing.
	if (process.env[CHILD_ENV] || process.env.AUTOTUNE_CHILD) return;

	let ui: ExtensionContext | undefined; // the newest context; old ones go stale on session switch
	let running: { job: string; abort: AbortController } | undefined;
	let starting = false;
	let snapping: Promise<unknown> | undefined;
	let activeInjection: PromptInjection | null = null;
	let pendingLiveTurn: {
		entries: string[];
		skillPathsByEntry: Map<string, string[]>;
		sessionId?: string;
		toolCalls: number;
		toolErrors: number;
		toolErrorsByTool: Record<string, number>;
		readPaths: string[];
	} | null = null;
	let lastLiveStats: LiveMessageSummary | null = null;
	let frictionHintShown = false;
	let sawStructuredPromptOpts = false;
	let sawAgentSettled = false;
	const libExtHost = new LibraryExtensionHost(pi);
	const getAgentDir = () => piCodingAgent.getAgentDir();
	const getPiReference = () => {
		const mod = piCodingAgent as { getDocsPath?: () => string; getExamplesPath?: () => string };
		if (typeof mod.getDocsPath === "function" && typeof mod.getExamplesPath === "function") {
			return { docs: mod.getDocsPath(), examples: mod.getExamplesPath() };
		}
		return undefined;
	};
	const flushLiveTurn = (aborted: boolean, ctx: ExtensionContext) => {
		const stats = lastLiveStats;
		lastLiveStats = null;
		if (pendingLiveTurn) {
			const turn = pendingLiveTurn;
			pendingLiveTurn = null;
			try {
				const lib = new Library(join(paths(getAgentDir()).state, "library"));
				const at = new Date().toISOString();
				for (const entry of turn.entries) {
					const pathsForEntry = turn.skillPathsByEntry.get(entry) ?? [];
					const skillRead = pathsForEntry.some((sp) => {
					const m = /\/skills\/([^/]+)\/SKILL\.md$/.exec(sp);
					const skillUri = m ? `skill://${m[1]}` : "";
					return turn.readPaths.some((rp) => rp === sp || rp.endsWith(sp.slice(-40)) || (skillUri && rp.startsWith(skillUri)));
				});
					lib.recordLiveUse(entry, {
						at,
						sessionId: turn.sessionId,
						toolCalls: turn.toolCalls,
						toolErrors: turn.toolErrors,
						...(Object.keys(turn.toolErrorsByTool).length ? { toolErrorsByTool: turn.toolErrorsByTool } : {}),
						aborted,
						skillRead,
					});
				}
				lib.writeIndex();
			} catch {
				/* never disrupt the user's session */
			}
		}
		if (!running && !frictionHintShown && !aborted && stats && ctx?.hasUI) {
			try {
				const cfg = loadConfig(paths(getAgentDir()));
				if (cfg.frictionHints !== false) {
					const hint = detectLiveFriction(stats);
					if (hint) {
						frictionHintShown = true;
						ctx.ui.notify(
							`Repeated tool friction detected (${hint}) — run "/learn" after this session to capture a reusable fix.`,
							"info",
						);
					}
				}
			} catch {
				/* never disrupt the user's session */
			}
		}
	};
	const prog: Progress = { task: "", taskNo: 0, tasks: 0, steps: [], stage: "", detail: "", started: 0, stageStarted: 0, state: "running" };
	let ticker: ReturnType<typeof setInterval> | undefined;

	pi.on("session_start", (_e, ctx) => {
		ui = ctx;
		activeInjection = null;
		libExtHost.clear();
		pendingLiveTurn = null;
		lastLiveStats = null;
		frictionHintShown = false;
		try {
			migrateLegacyStateDir(paths(getAgentDir()));
		} catch {
			/* ignore */
		}
		try {
			ctx.ui.setStatus("autoharness-lib", undefined);
		} catch {
			/* ignore */
		}
		if (running) mountWidget();
		// Remember how the folder looked before this session touched it, so /learn can
		// replay the work from the same starting point.
		const sm = ctx.sessionManager;
		const fresh = !sm.getEntries().some((e) => e.type === "message");
		const id = sm.getSessionId();
		if (fresh && id && sm.getSessionFile()) {
			// A budget so the first request never waits longer than ~5s for a snapshot that may
			// never finish (huge folders, slow disks); /learn falls back to rebuilding the start.
			snapping = captureStart(paths(getAgentDir()).work, id, ctx.cwd, { timeoutMs: 5_000 }).catch(() => undefined);
		}
	});
	pi.on("before_agent_start", async (event, ctx) => {
		ui = ctx;
		// The first request must not change files before the starting state is saved, but only
		// briefly: the capture runs under the same budget and gives up past it.
		if (snapping) await Promise.race([snapping, new Promise((r) => setTimeout(r, 6_000))]);
		snapping = undefined;

		if (event.messageType !== undefined && event.messageType !== "user") return;
		const evAny = event as unknown as {
			prompt: string;
			systemPromptOptions?: NormalizedBuildSystemPromptOptions;
			systemPrompt?: string | string[];
		};
		const hasPromptOpts = Boolean(evAny.systemPromptOptions);
		if (hasPromptOpts) sawStructuredPromptOpts = true;
		const p = paths(getAgentDir());
		const cfg = loadConfig(p);
		if (cfg.autoRetrieve === false) {
			activeInjection = null;
			libExtHost.clear(event);
			try {
				ctx.ui.setStatus("autoharness-lib", undefined);
			} catch {
				/* ignore */
			}
			return;
		}
		const lib = new Library(join(p.state, "library"));
		const hostSkills = evAny.systemPromptOptions?.skills ?? (ctx as unknown as { skills?: Array<{ name: string }> }).skills ?? [];
		const existingSkillNames = new Set(hostSkills.map((s) => s.name));
		const fresh = retrieveForPrompt(lib, event.prompt, ctx.cwd, {
			maxEntries: cfg.autoRetrieveMax,
			minLexicalScore: cfg.autoRetrieveMinScore,
			maxChars: cfg.autoRetrieveMaxChars,
			existingSkillNames,
			enableExtensions: Boolean(cfg.enableExtensions),
		});
		if (fresh.entries.length > 0) {
			activeInjection = fresh;
		} else if (activeInjection && event.prompt.trim().length < 80) {
			// Keep session-active lessons on short follow-ups ("now run tests") unless retired.
			const activeSet = new Set(lib.entries());
			if (!activeInjection.entries.every((e) => activeSet.has(e))) activeInjection = null;
		} else {
			activeInjection = null;
		}
		if (activeInjection && activeInjection.entries.length > 0) {
			let ompInjectedMessage: { customType: string; content: string; display: boolean } | undefined;
			let updatedSystemPrompt: string | string[] | undefined;
			if (evAny.systemPromptOptions) {
				applyPromptInjection(evAny.systemPromptOptions, activeInjection);
			}
			const extStartRes = await libExtHost.activate(
				cfg.enableExtensions ? activeInjection.extensions : [],
				event,
				ctx,
				activeInjection.subagents,
				getAgentDir(),
			);
			if (!evAny.systemPromptOptions) {
				const block = formatPromptInjectionBlock(activeInjection, libExtHost.activeToolSummaries());
				if (block) {
					// On Oh My Pi (`omp`), injecting via `message` keeps OMP's ~20 KB system prompt
					// prefix cache intact AND places retrieved lessons/tools right next to the user turn
					// instead of burying them at the tail of a long system prompt.
					ompInjectedMessage = {
						customType: "pi-autoharness-library",
						content: block,
						display: false,
					};
				}
			}
			if (ompInjectedMessage && extStartRes?.message !== undefined) {
				// If a matched library extension already returned a message, put the library block
				// in systemPrompt so neither payload is dropped.
				const block = ompInjectedMessage.content;
				updatedSystemPrompt = Array.isArray(evAny.systemPrompt)
					? [...evAny.systemPrompt, block]
					: evAny.systemPrompt
						? `${evAny.systemPrompt.trimEnd()}\n\n${block}`
						: block;
				ompInjectedMessage = undefined;
			}
			// Record which library entries were injected as a non-LLM session entry so a later
			// chained `/learn` knows `original-session.md` ran with these entries active (while ref1 runs bare).
			try {
				pi.appendEntry?.("pi-autoharness-injected", {
					entries: activeInjection.entries,
					skills: activeInjection.skills.map((s) => s.name),
					...(activeInjection.extensions.length
						? { extensions: activeInjection.extensions.map((e) => e.name) }
						: {}),
					...(libExtHost.activeToolNames().length ? { tools: libExtHost.activeToolNames() } : {}),
				});
			} catch {
				/* ignore */
			}
			const skillPathsByEntry = new Map<string, string[]>();
			for (const e of activeInjection.entries) {
				const prefix = join(lib.dir, e, "harness");
				skillPathsByEntry.set(
					e,
					activeInjection.skills.map((s) => s.filePath).filter((fp) => fp.startsWith(prefix)),
				);
			}
			pendingLiveTurn = {
				entries: [...activeInjection.entries],
				skillPathsByEntry,
				sessionId: ctx.sessionManager.getSessionId() || undefined,
				toolCalls: 0,
				toolErrors: 0,
				toolErrorsByTool: {},
				readPaths: [],
			};
			try {
				ctx.ui.setStatus("autoharness-lib", `library: ${activeInjection.entries.join(", ")}`);
			} catch {
				/* ignore */
			}
			const returnMsg = extStartRes?.message !== undefined ? extStartRes.message : ompInjectedMessage;
			if (updatedSystemPrompt !== undefined || returnMsg !== undefined) {
				return {
					...(updatedSystemPrompt !== undefined ? { systemPrompt: updatedSystemPrompt as never } : {}),
					...(returnMsg !== undefined ? { message: returnMsg as never } : {}),
				} as never;
			}
		} else {
			libExtHost.clear(event);
			pendingLiveTurn = null;
			try {
				ctx.ui.setStatus("autoharness-lib", undefined);
			} catch {
				/* ignore */
			}
		}
	});
	pi.on("context", async (event, ctx) => {
		return (await libExtHost.dispatchContext(event as unknown as Record<string, unknown>, ctx)) as never;
	});
	pi.on("session_before_compact", async (event, ctx) => {
		return (await libExtHost.dispatchSessionBeforeCompact(event as unknown as Record<string, unknown>, ctx)) as never;
	});
	pi.on("turn_start", async (event, ctx) => {
		await libExtHost.dispatchNotify("turn_start", event, ctx);
	});
	pi.on("tool_call", async (event, ctx) => {
		return (await libExtHost.dispatchToolCall(event, ctx)) as never;
	});
	pi.on("tool_result", async (event, ctx) => {
		return (await libExtHost.dispatchToolResult(event as unknown as Record<string, unknown>, ctx)) as never;
	});
	pi.on("turn_end", async (event, ctx) => {
		return (await libExtHost.dispatchActionableBoundary("turn_end", event as unknown as Record<string, unknown>, ctx)) as never;
	});
	pi.on("agent_before_settle", async (event, ctx) => {
		return (await libExtHost.dispatchActionableBoundary("agent_before_settle", event as unknown as Record<string, unknown>, ctx)) as never;
	});
	pi.on("agent_end", async (event, ctx) => {
		await libExtHost.dispatchNotify("agent_end", event, ctx);
		const stats = summarizeLiveMessages(event.messages as Array<Record<string, unknown>>);
		lastLiveStats = stats;
		if (pendingLiveTurn) {
			pendingLiveTurn.toolCalls = stats.toolCalls;
			pendingLiveTurn.toolErrors = stats.toolErrors;
			pendingLiveTurn.toolErrorsByTool = stats.toolErrorsByTool;
			pendingLiveTurn.readPaths = stats.readPaths;
		}
		// Hosts without agent_settled (e.g. Oh My Pi) settle at agent_end; flush telemetry here.
		if (!sawStructuredPromptOpts && !sawAgentSettled) {
			flushLiveTurn(false, ctx);
		}
	});
	pi.on("agent_settled", async (event, ctx) => {
		sawAgentSettled = true;
		await libExtHost.dispatchNotify("agent_settled", event, ctx);
		flushLiveTurn(Boolean(event.aborted), ctx);
	});

	/**
	 * In the terminal UI the widget is a live component: it reads `prog` on every frame and
	 * animates itself (spinner, shimmering bar) only while a job runs. Other modes get the
	 * same lines as plain text.
	 */
	const mountWidget = () => {
		try {
			if (!ui) return;
			if (ui.mode === "tui") {
				ui.ui.setWidget("learn", (tui, theme) => {
					let frame = 0;
					const paint = (c: string, t: string) => {
						try {
							return theme.fg(c as never, t);
						} catch {
							return t;
						}
					};
					const timer = setInterval(() => {
						frame++;
						if (prog.state === "running" || frame % 12 === 0) tui.requestRender();
					}, 80);
					timer.unref?.();
					return {
						render: (width: number) => renderProgress(prog, width, frame, Date.now(), paint),
						invalidate() {},
						dispose() {
							clearInterval(timer);
						},
					};
				});
			} else ui.ui.setWidget("learn", renderProgress(prog, 100, 0, Date.now()));
		} catch {
			/* stale context during a session switch */
		}
	};
	const unmountWidget = () => {
		try {
			ui?.ui.setWidget("learn", undefined);
			ui?.ui.setStatus("learn", undefined);
		} catch {
			/* stale */
		}
	};
	/** Footer status (once a second) and, outside the TUI, the text widget. */
	const show = () => {
		try {
			if (!running) return;
			ui?.ui.setStatus("learn", `learn ${clock(Date.now() - prog.started)} · /learn stop`);
			if (ui && ui.mode !== "tui") ui.ui.setWidget("learn", renderProgress(prog, 100, 0, Date.now()));
		} catch {
			/* stale */
		}
	};
	const say = (msg: string, level: "info" | "warning" | "error" = "info", targetCtx?: ExtensionContext) => {
		const c = targetCtx ?? ui;
		try {
			if (c?.hasUI) c.ui.notify(msg, level);
			else if (level === "error") console.error(msg);
			else console.log(msg);
		} catch {
			/* stale */
		}
	};

	pi.registerCommand("learn", {
		description: "Learn reusable lessons from this session into your Experience Library (asks before saving)",
		getArgumentCompletions: (prefix) => {
			const items = ["undo", "stop", "model", "library", "help"].filter((x) => x.startsWith(prefix));
			return items.length ? items.map((v) => ({ value: v, label: v })) : null;
		},
		handler: async (raw, ctx) => {
			ui = ctx;
			const headless = !ctx.hasUI;
			const emit = (msg: string, level: "info" | "warning" | "error" = "info") => say(msg, level, ctx);
			let args: Args;
			try {
				args = parseArgs(raw);
			} catch (e) {
				emit(String((e as Error).message), "error");
				return;
			}
			const p = paths(getAgentDir());
			if (args.sub === "help") return void emit(USAGE, "info");
			if (args.sub === "stop") {
				if (running) {
					running.abort.abort();
					writeStopSentinel(p.state, "stopped in-session");
					return void emit("Stopping after the current step…", "info");
				}
				const foreign = activeJobLock(p.state);
				if (foreign) {
					writeStopSentinel(p.state, `stop requested for ${foreign.jobId}`);
					return void emit(
						`Signaled ${foreign.jobId} (pid ${foreign.pid}) to stop at its next step.`,
						"info",
					);
				}
				return void emit("Nothing is running.", "info");
			}
			if (args.sub === "undo") {
				const foreign = activeJobLock(p.state);
				if (running || foreign)
					return void emit('Learning is still running. Stop it first with "/learn stop".', "info");
				const libBak = lastLibraryBackup(p);
				const inst = loadInstalled(p);
				if (!libBak && !inst) return void emit("Nothing to undo: no saved library or Pi change backup found.", "info");
				const undoLibFirst = !!libBak && (!inst || libBak.created >= inst.installedAt);
				if (undoLibFirst) {
					const ok = headless
						? Boolean(args.yes)
						: await ctx.ui.confirm("Undo the last library save?", "Your Experience Library will be restored from the backup taken before it was saved.");
					if (headless && !ok) return void emit('Headless "/learn undo" requires --yes to confirm.', "warning");
					if (ok) {
						activeInjection = null;
						emit(undoLibrary(p) ?? "Nothing to undo.", "info");
					}
					return;
				}
				const ok = headless
					? Boolean(args.yes)
					: await ctx.ui.confirm("Undo the last applied Pi config change?", "Your pi files are restored from the backup taken before it was applied.");
				if (headless && !ok) return void emit('Headless "/learn undo" requires --yes to confirm.', "warning");
				if (ok) emit(`${undo(p)} Run /reload to load it.`, "info");
				return;
			}
			if (args.sub === "library") {
				const lib = new Library(join(p.state, "library"));
				if (args.libraryAction === "retire") {
					const target = args.libraryTarget!;
					if (!lib.entries().includes(target)) {
						return void emit(`No active library entry named "${target}". Run "/learn library" to see active entries.`, "warning");
					}
					const ok = headless
						? Boolean(args.yes)
						: await ctx.ui.confirm(`Retire library entry "${target}"?`, "It will move to _archive/ and stop appearing in future runs (nothing is deleted).");
					if (headless && !ok) return void emit(`Headless "/learn library retire ${target}" requires --yes.`, "warning");
					if (ok) {
						lib.retire(target, "retired manually via /learn library");
						lib.writeIndex();
						emit(`Retired "${target}" to _archive/.`, "info");
					}
					return;
				}
				if (args.libraryAction === "prune") {
					const preview = lib.upkeep({ dryRun: true });
					if (!preview.pruned.length && !preview.consolidated.length) {
						return void emit(`Library is clean (${preview.activeBefore} active entr${preview.activeBefore === 1 ? "y" : "ies"}; nothing to prune or consolidate).`, "info");
					}
					const lines = [
						...preview.pruned.map((x) => `- prune ${x.entry}: ${x.reason}`),
						...preview.consolidated.map((x) => `- consolidate ${x.retired} -> ${x.kept} (${Math.round(x.overlap * 100)}% overlap)`),
					];
					const ok = headless
						? Boolean(args.yes)
						: await ctx.ui.confirm(`Clean up ${preview.pruned.length + preview.consolidated.length} library entr${preview.pruned.length + preview.consolidated.length === 1 ? "y" : "ies"}?`, lines.join("\n"));
					if (headless && !ok) return void emit(`Headless "/learn library prune" requires --yes.\n${lines.join("\n")}`, "warning");
					if (ok) {
						const done = lib.upkeep({ job: "manual-prune" });
						emit(
							`Library upkeep complete: pruned ${done.pruned.length}, consolidated ${done.consolidated.length} (${done.activeBefore} -> ${done.activeAfter} active).`,
							"info",
						);
					}
					return;
				}
				const active = lib.entries();
				const archived = lib.archived();
				if (!active.length) {
					return void emit(
						`Experience Library is empty${archived.length ? ` (${archived.length} archived in _archive/)` : ""}. Run "/learn" to build it.`,
						"info",
					);
				}
				const preview = lib.upkeep({ dryRun: true });
				const liveFlags = lib.flaggedLiveEntries();
				const header = `Experience Library: ${active.length} active${archived.length ? `, ${archived.length} archived` : ""}`;
				const flagHint = liveFlags.length
					? `\nFlagged from everyday use:\n${liveFlags.map((f) => `- ${f.entry}: ${f.reason} — consider "/learn library retire ${f.entry}"`).join("\n")}`
					: "";
				const hint =
					preview.pruned.length || preview.consolidated.length
						? `\nUpkeep available: ${preview.pruned.length} prunable, ${preview.consolidated.length} overlapping — run "/learn library prune".`
						: "";
				return void emit(`${header}\n\n${lib.indexText().trim()}${flagHint}${hint}`, "info");
			}
			if (args.sub === "model") {
				if (headless) {
					return void emit(`"/learn model" needs the interactive UI. Set "worker" and "improver" in ${join(p.state, "config.json")} instead.`, "error");
				}
				const config = loadConfig(p);
				const sessionModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "?";
				const improvedNow = config.worker ?? `session model (${sessionModel})`;
				const IMPROVED = `Improved: ${improvedNow}`;
				const role = await ctx.ui.select("Change which model?", [IMPROVED, `Improver: ${config.improver ?? "not set"}`]);
				if (!role) return;
				const later = running ? " (from the next run)" : "";
				if (role === IMPROVED) {
					const pick = await pickModel(ctx, p.agentDir, "Model to improve", config.worker ?? AUTO, true);
					if (!pick) return;
					if (pick === AUTO) delete config.worker;
					else config.worker = pick;
					saveConfig(p, config);
					return void emit(`Improved model: ${pick === AUTO ? "session model (whichever model the session used)" : pick}${later}.`, "info");
				}
				const pick = await pickModel(ctx, p.agentDir, "Improver model", config.improver);
				if (!pick) return;
				config.improver = pick;
				saveConfig(p, config);
				return void emit(`Improver: ${pick}${later}.`, "info");
			}
			if (running || starting) return void emit('Already running a job in the background.\nTo cancel: "/learn stop"', "info");
			const existingLock = activeJobLock(p.state);
			if (existingLock) {
				return void emit(
					`Another /learn job (${existingLock.jobId}, pid ${existingLock.pid}) is already running for this Pi config.\nWait for it or run "/learn stop".`,
					"warning",
				);
			}
			if (headless && !args.yes) {
				return void emit(
					'Headless /learn requires "--yes" to start (and optional "--commit" to save staged library updates automatically).',
					"warning",
				);
			}

			starting = true;
			let lockRelease: (() => void) | undefined;
			try {
				// ---------------------------------------------------------------- what to learn from
				let tasks: Task[];
				let notes: string[] = [];
				let sessionModel: string | null = null;
				try {
					if (args.folders.length) tasks = loadFolderTasks(args.folders);
					else {
						const file = ctx.sessionManager.getSessionFile();
						if (!file) return void emit("This session isn't saved (--no-session), so there is nothing to learn from.", "warning");
						if (!existsSync(file)) return void emit("Nothing to learn yet: give pi a task first, then /learn.", "info");
						const rec = readSession(file, { leafId: ctx.sessionManager.getLeafId?.() });
						if (!rec.prompts.length) return void emit("Nothing to learn yet: give pi a task first, then /learn.", "info");
						const snap = loadSnap(p.work, rec.id) ?? (await reconstructStart(p.work, rec.id, rec.cwd, rec.started, rec.edits, rec.writes));
						notes = snap.notes;
						sessionModel = rec.model;
						tasks = [learnTask(rec, snap, p.work)];
					}
				} catch (e) {
					return void emit(`Can't learn from this session: ${(e as Error).message}`, "warning");
				}
				let verifyTasks: Task[] = [];
				if (args.verify) {
					try {
						verifyTasks = loadFolderTasks([args.verify]);
					} catch (e) {
						return void emit(String((e as Error).message), "error");
					}
					const noCheck = verifyTasks.filter((t) => !t.check).map((t) => t.id);
					if (noCheck.length) return void emit(`--verify tasks need a check: ${noCheck.join(", ")}`, "error");
					const clash = verifyTasks.filter((v) => tasks.some((t) => t.fingerprint() === v.fingerprint())).map((t) => t.id);
					if (clash.length) return void emit(`--verify tasks must be held out from training: ${clash.join(", ")}`, "error");
				}

				// ---------------------------------------------------------------- one-time setup
				const resolved = await resolveModels(ctx, p, sessionModel);
				if (!resolved) return;
				const { config, workerModel, improver, routes } = resolved;
				const runs = args.runs ?? config.verifyRuns;
				const effectiveConfig: Config = {
					...config,
					...(args.k !== undefined ? { recursionK: args.k } : {}),
					...(args.mode !== undefined ? { recursionMode: args.mode } : {}),
					...(args.probes !== undefined ? { probes: args.probes } : {}),
					...(args.maxUsd !== undefined ? { learnMaxUsd: args.maxUsd } : {}),
					...(args.maxMinutes !== undefined ? { learnMaxMinutes: args.maxMinutes } : {}),
					...(args.allowUnsandboxed ? { allowUnsandboxed: true } : {}),
				};
				const sbxProb = effectiveConfig.sandbox === false ? "disabled in config.json" : await sandboxProblem();
				const isSandboxed = effectiveConfig.sandbox !== false && !sbxProb;
				if (!isSandboxed && effectiveConfig.sandbox !== false && !effectiveConfig.allowUnsandboxed) {
					return void emit(
						[
							`Refusing to run /learn without a sandbox (${sbxProb}).`,
							"Prompts are replayed verbatim (including absolute file paths), so without sandboxing a replay can overwrite real files outside the scratch copy.",
							'On Linux, install bubblewrap (macOS uses built-in sandbox-exec). To opt in anyway, run "/learn --allow-unsandboxed" or set "allowUnsandboxed": true in ' + join(p.state, "config.json") + ".",
						].join("\n"),
						"warning",
					);
				}
				const k = effectiveConfig.recursionK ?? 1;
				const probes = effectiveConfig.probes ?? 1;
				const libEntries = new Library(join(p.state, "library")).entries().length;
				const est = estimateLearnWork(tasks.length, effectiveConfig, verifyTasks.length, runs, libEntries);
				const sandboxLine = isSandboxed
					? `Sandbox: ${sandboxName()} (writes outside scratch blocked/discarded).`
					: `WARNING: running UNSANDBOXED (${sbxProb}) — replayed prompts naming real paths may touch project files.`;
				const capParts = [
					effectiveConfig.learnMaxTokens
						? `${(effectiveConfig.learnMaxTokens / 1_000_000).toFixed(1)}M token cap`
						: `~${(est.improverTokenCap / 1_000_000).toFixed(1)}M improver token cap`,
					...(effectiveConfig.learnMaxUsd ? [`$${effectiveConfig.learnMaxUsd} USD cap`] : []),
					...(effectiveConfig.learnMaxMinutes ? [`${effectiveConfig.learnMaxMinutes}m time cap`] : []),
				];
				const capLabel = capParts.join(", ");
				const jobId = `job-${stamp()}`;
				const abort = new AbortController();
				if (!args.yes) {
					const ok = await ctx.ui.confirm(
						verifyTasks.length ? "Run /learn with held-out check?" : "Start /learn in the background?",
						[
							verifyTasks.length
								? `Worker (${workerModel}): up to ${est.workerRuns} runs (${est.learnWorkerRuns} to learn, ${est.workerRuns - est.learnWorkerRuns} to verify${libEntries ? ", including library ablation" : ""}).`
								: `Worker (${workerModel}): up to ${est.workerRuns} runs (k=${k} ${effectiveConfig.recursionMode ?? "parallel"}, probes=${probes})${tasks.length > 1 ? ` × ${tasks.length} tasks` : ""}.`,
							`Improver (${improver}): up to ${est.improverSessions} sessions (${capLabel}).`,
							sandboxLine,
							"/learn ... --yes skips this confirmation.",
						].join("\n"),
					);
					if (!ok) return;
				}
				const acquired = acquireJobLock(p.state, jobId);
				if (!acquired.ok) {
					return void emit(
						`Another /learn job (${acquired.holder.jobId}, pid ${acquired.holder.pid}) started concurrently. Wait for it or run "/learn stop".`,
						"warning",
					);
				}
				lockRelease = acquired.release;
				clearStopSentinel(p.state);
				running = { job: jobId, abort };
				emit(
					[
						verifyTasks.length
							? `Learning${headless ? "" : " in the background"}: up to ${est.workerRuns} worker runs (${workerModel}; ${est.learnWorkerRuns} to learn, ${est.workerRuns - est.learnWorkerRuns} to verify) + up to ${est.improverSessions} improver sessions (${improver}, ${capLabel}).`
							: `Learning${headless ? "" : " in the background"}: up to ${est.workerRuns} worker runs (${workerModel}; k=${k} ${effectiveConfig.recursionMode ?? "parallel"}, probes=${probes})${tasks.length > 1 ? ` × ${tasks.length} tasks` : ""} + up to ${est.improverSessions} improver sessions (${improver}, ${capLabel}).`,
						sandboxLine,
						`Requests at once: ${Object.entries(config.concurrency).map(([k, v]) => `${k} ${v}`).join(", ")} (change in ${join(p.state, "config.json")}).`,
						headless
							? args.commit
								? "Headless mode: will save staged library updates automatically (--commit)."
								: "Headless mode: staged library updates will NOT be saved automatically (pass --commit to auto-save)."
							: "Keep working. Nothing in your Experience Library changes until you say yes at the end.",
						'To cancel: "/learn stop"',
						...notes.map((n) => `Note: ${n}`),
					].join("\n"),
					isSandboxed ? "info" : "warning",
				);
				const frozen = Object.fromEntries(verifyTasks.map((t) => [t.id, t.fingerprint()]));
				const release = lockRelease;
				lockRelease = undefined;
				const jobPromise = runJob({
					jobId,
					p,
					config: effectiveConfig,
					worker: workerModel,
					improver,
					routes,
					tasks,
					verifyTasks,
					runs,
					frozen,
					abort,
					headless,
					autoCommit: Boolean(args.commit),
				}).finally(() => {
					running = undefined;
					release();
					clearStopSentinel(p.state);
					unmountWidget();
				});
				if (headless) await jobPromise;
				else void jobPromise;
			} finally {
				lockRelease?.();
				starting = false;
			}
		},
	});

	async function resolveModels(ctx: ExtensionContext, p: ReturnType<typeof paths>, sessionModel?: string | null) {
		const config = loadConfig(p);
		const resolveRole = (m: string | undefined): string | undefined => {
			if (!m) return undefined;
			const model = resolveModelId(ctx.modelRegistry, m);
			return model ? `${model.provider}/${model.id}` : m;
		};
		const worker0 = resolveRole(config.worker);
		const improver0 = resolveRole(config.improver);
		if (worker0) config.worker = worker0;
		if (improver0) config.improver = improver0;
		const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const worker = config.worker ?? sessionModel ?? current;
		if (!worker) {
			say("No model selected. Pick one with /model or /learn model first.", "error", ctx);
			return null;
		}
		if (!config.improver) {
			if (!ctx.hasUI) {
				// Headless fallback: use worker model when improver is unset (Harness² supports worker == improver).
				config.improver = worker;
			} else {
				const pick = await pickModel(ctx, p.agentDir, `Improver model (studies the runs of ${worker})`);
				if (!pick) return null;
				config.improver = pick;
			}
		}
		const cfgPath = join(p.state, "config.json");
		const workerCheck = validateModelChoice(ctx.modelRegistry, worker, cfgPath);
		if (!workerCheck.ok) {
			say(workerCheck.message, "error", ctx);
			return null;
		}
		const improverCheck = validateModelChoice(ctx.modelRegistry, config.improver, cfgPath);
		if (!improverCheck.ok) {
			say(improverCheck.message, "error", ctx);
			return null;
		}
		if (config.worker) config.worker = workerCheck.qualified;
		config.improver = improverCheck.qualified;

		const routes: Array<{ provider: string; baseUrl: string }> = [];
		for (const model of [workerCheck.model, improverCheck.model]) {
			if (model.baseUrl && !routes.some((r) => r.provider === model.provider)) routes.push({ provider: model.provider, baseUrl: model.baseUrl });
			if (config.concurrency[model.provider] === undefined) config.concurrency[model.provider] = !model.baseUrl || looksLocal(model.baseUrl) ? 1 : 4;
		}
		saveConfig(p, config);
		return { config, workerModel: workerCheck.qualified, improver: improverCheck.qualified, routes };
	}

	async function runJob(o: {
		jobId: string;
		p: ReturnType<typeof paths>;
		config: Config;
		worker: string;
		improver: string;
		routes: Array<{ provider: string; baseUrl: string }>;
		tasks: Task[];
		verifyTasks: Task[];
		runs: number;
		frozen: Record<string, string>;
		abort: AbortController;
		headless?: boolean;
		autoCommit?: boolean;
	}): Promise<void> {
		const limiter = new Limiter((prov) => o.config.concurrency[prov] ?? 1);
		const owned: Tree = activeOverlay(o.p);
		let verifying = false;
		const job = new Job(o.jobId, {
			paths: o.p,
			config: o.config,
			worker: o.worker,
			improver: o.improver,
			limiter,
			routes: o.routes,
			owned,
			piReference: getPiReference(),
			signal: o.abort.signal,
			log: () => show(), // progress lines reach the widget; every run and edit also lands in the ledger
			stage: (s, detail) => {
				// Held-out library ablation calls trainTask internally; its sub-stages must not
				// rewind the visible checklist from verify back to reference/propose.
				const shown = verifying ? "verify" : s;
				if (shown !== prog.stage) prog.stageStarted = Date.now();
				prog.stage = shown;
				prog.detail = detail;
				show();
			},
		});
		const before = configHash(o.p.agentDir);
		Object.assign(prog, {
			task: "",
			taskNo: 0,
			tasks: o.tasks.length,
			steps: STAGES.filter((st) => st !== "merge" && (st !== "verify" || o.verifyTasks.length > 0)),
			stage: "",
			detail: "",
			started: Date.now(),
			stageStarted: Date.now(),
			state: "running",
		});
		mountWidget();
		ticker = setInterval(() => show(), 1000);
		ticker.unref?.();
		try {
			await limiter.start();
			show();
			await job.init();

			// Stage library updates alongside a read-only base snapshot so commitLibrary merges
			// only this job's changes without undoing mid-job retirements or concurrent additions.
			const liveLibDir = join(o.p.state, "library");
			const baseLibDir = join(job.dir, "library_base");
			const stagingLibDir = join(job.dir, "library_staging");
			rmrf(baseLibDir);
			rmrf(stagingLibDir);
			if (existsSync(liveLibDir)) {
				cpSync(liveLibDir, baseLibDir, { recursive: true });
				cpSync(liveLibDir, stagingLibDir, { recursive: true });
			}
			const stagingLib = new Library(stagingLibDir);

			const summaries: TaskSummary[] = [];
			for (const [i, t] of o.tasks.entries()) {
				Object.assign(prog, { task: t.id.replace(/-[0-9a-f]{8}$/i, ""), taskNo: i + 1 });
				show();
				try {
					summaries.push(await job.trainTask(t, { library: stagingLib, write: true }));
				} catch (e) {
					if (o.abort.signal.aborted) throw e;
					job.ledger({ stage: "task-error", task: t.id, error: String(e) });
					summaries.push({ task: t.id, title: t.title, adoptedChanged: false, adopted: owned, notes: {}, library: false, provenance: {}, used: [], revised: [], retired: [], skipped: String((e as Error).message) });
				}
			}

			let abl: AblationResult | undefined;
			if (o.verifyTasks.length) verifying = true;
			if (o.verifyTasks.length && stagingLib.entries().length) {
				abl = await ablateLibrary(job, o.verifyTasks, o.runs, stagingLib, o.frozen, (detail) => {
					prog.stage = "verify";
					prog.detail = detail;
					show();
				});
			}

			const addedEntries = summaries.filter((s) => s.library).map((s) => s.task);
			const revisedEntries = [...new Set(summaries.flatMap((s) => s.revised))];
			const retiredEntries = [...new Set(summaries.flatMap((s) => s.retired))];
			const hasLibraryChanges = addedEntries.length > 0 || revisedEntries.length > 0 || retiredEntries.length > 0;

			const changed = job.configChanges(before);
			const report = buildReport(o, job, stagingLib, summaries, addedEntries, revisedEntries, retiredEntries, abl, changed);
			const reportPath = join(o.p.state, "reports", `${o.jobId}.md`);
			writeText(reportPath, report);
			if (o.headless) console.log(report);
			else pi.sendMessage({ customType: "pi-autoharness-report", content: report, display: true, details: { reportPath } });

			if (!hasLibraryChanges) {
				say("/learn finished: no reusable lesson is supported by the runs, so nothing was added to your library.");
				return;
			}
			prog.state = "waiting";
			prog.detail = "ready: read the report above and answer below";
			show();
			const summaryParts = [
				addedEntries.length && `${addedEntries.length} added`,
				revisedEntries.length && `${revisedEntries.length} revised`,
				retiredEntries.length && `${retiredEntries.length} retired`,
			].filter(Boolean);
			const yes = o.headless
				? Boolean(o.autoCommit)
				: await ui?.ui.confirm(
						"Save these lessons to your Experience Library?",
						`${summaryParts.join(", ")}. Matching prompts will load them automatically.\nFull report & staged text: ${reportPath}\nA backup is kept: "/learn undo" restores it.`,
					);
			if (yes) {
				const committed = commitLibrary(o.p, stagingLibDir, o.jobId, { baseDir: baseLibDir });
				const warnNote = committed.warnings?.length ? `\nNote: ${committed.warnings.join("; ")}.` : "";
				say(`Saved to your Experience Library. Matching prompts will load these lessons automatically. /learn undo reverts.${warnNote}`);
			} else if (o.headless) {
				say(`Staged library changes (${summaryParts.join(", ")}) were NOT committed (pass --commit to auto-save). Report: ${reportPath} · Staged: ${stagingLibDir}`);
			} else say("Not saved. The report stays in the transcript.");
		} catch (e) {
			say(o.abort.signal.aborted ? "/learn stopped. Nothing was changed." : `/learn failed: ${(e as Error).message}`, o.abort.signal.aborted ? "info" : "error");
			job.ledger({ stage: "job-error", error: String(e) });
		} finally {
			job.dispose();
			if (ticker) clearInterval(ticker);
			ticker = undefined;
			await limiter.stop();
			rmrf(join(job.dir, "scratch"));
		}
	}
}

/** Harnessing-level recursion, made visible: what the library contributed and how it changed. */
function learningLines(lib: Library, summaries: TaskSummary[]): string[] {
	const lines: string[] = [];
	for (const s of summaries) {
		if (s.skipped) continue;
		const used = s.used.length
			? s.used
					.map((u) => `\`${u.entry}\` (${u.cited ? "cited" : "not cited"}, ${Math.round(u.containment * 100)}% of a candidate taken from it, ${u.kept ? "survived the probes" : "did not survive"})`)
					.join("; ")
			: "none";
		lines.push(`- **${s.task}**: reused from the library: ${used}.`);
		if (s.revised.length) lines.push(`  Revised with this task's evidence: ${s.revised.map((e) => `\`${e}\``).join(", ")}.`);
		if (s.retired.length) lines.push(`  Retired (contradicted or superseded): ${s.retired.map((e) => `\`${e}\``).join(", ")}.`);
		lines.push(`  ${s.library ? "Added its own entry to the library." : "Added no entry (no lesson the runs support)."}`);
	}
	const entries = lib.entries();
	const reusedEver = entries.filter((e) => lib.stats(e).uses.length).length;
	lines.push("", `Library after save: ${entries.length} active entr${entries.length === 1 ? "y" : "ies"}, ${reusedEver} reused by a later task at least once.`);
	return lines;
}

function buildReport(
	o: { jobId: string; worker: string; improver: string; tasks: Task[]; verifyTasks: Task[]; runs: number },
	job: Job,
	lib: Library,
	summaries: TaskSummary[],
	addedEntries: string[],
	revisedEntries: string[],
	retiredEntries: string[],
	abl: AblationResult | undefined,
	changed: string[],
): string {
	const out = [
		`# /learn report (${o.jobId})`,
		"",
		`Worker (improved): \`${o.worker}\` · Improver: \`${o.improver}\` · Tasks: ${o.tasks.length}`,
		"",
		"## What happened per task",
		"",
		...summaries.map(
			(s) =>
				`- **${s.task}**: ${s.skipped ? `skipped (${s.skipped})` : `${s.adoptedChanged ? "harness improved in replay" : "kept the base harness"}; ${s.library ? "new library entry staged" : "no supported lesson"}`}  \n  ${s.title}`,
		),
		"",
		"## Library changes",
		"",
		...learningLines(lib, summaries),
		"",
	];

	const previewEntries = [...new Set([...addedEntries, ...revisedEntries])].filter((e) => lib.entries().includes(e));
	if (previewEntries.length) {
		out.push("## Proposed library entries (full staged content)", "");
		for (const e of previewEntries) {
			const h = lib.harness(e);
			const files = Object.keys(h).sort();
			const entryDir = join(lib.dir, e);
			out.push(`### \`${e}\` (${lib.stats(e).domain})`, "");
			if (files.length) {
				out.push(`Components: ${files.map((f) => `\`${f}\``).join(", ")}`, "");
				for (const f of files) {
					const body = h[f].trim();
					if (!body) continue;
					const fence = fenceFor(body);
					const stagedFile = join(entryDir, "harness", f);
					out.push(`<details><summary><code>${f}</code> (${body.length} chars · <code>${stagedFile}</code>)</summary>`, "", fence, body, fence, "</details>", "");
				}
			} else {
				out.push("_Experience note only (no auto-injected harness components; informs future `/learn` editors)._", "");
			}
			const expBody = lib.experience(e).trim();
			const expFence = fenceFor(expBody);
			out.push(`<details><summary><code>EXPERIENCE.md</code> (${expBody.length} chars · <code>${join(entryDir, "EXPERIENCE.md")}</code>)</summary>`, "", `${expFence}markdown`, expBody, expFence, "</details>", "");
		}
	} else if (retiredEntries.length) {
		out.push("## Proposed retirements", "", ...retiredEntries.map((e) => `- \`${e}\` -> \`_archive/\``), "");
	}

	if (abl) {
		out.push(
			"## Does the library improve the improvement? (held-out ablation)",
			"",
			"Each held-out task was improved twice from the same reference run: with the library, and with an empty one. Each resulting harness was then run on that task.",
			"",
			ablationTable(abl),
			"",
		);
	}
	out.push(
		"## Cost and safety",
		"",
		`- Sandbox: ${job.sandboxed ? `${job.sandboxStatus} (writes outside scratch blocked/discarded)` : `**UNSANDBOXED** (${job.sandboxStatus}) — replayed prompts could touch files outside scratch`}.`,
		`- Improver: $${job.editorCost.toFixed(4)} (${(job.editorTokens / 1_000_000).toFixed(2)}M tokens); worker: $${job.workerCost.toFixed(4)} (${(job.workerTokens / 1_000_000).toFixed(2)}M tokens) (local models report $0).`,
		`- Your real pi config during the job: ${changed.length ? `changed outside this tool: ${changed.join(", ")} (e.g. by your own pi session)` : "unchanged"}.`,
		`- Records: \`${job.dir}\``,
	);
	return `${out.join("\n")}\n`;
}

/** Choose a markdown code fence longer than any backtick run inside `text` so previews never break. */
export function fenceFor(text: string): string {
	let max = 2;
	for (const m of text.matchAll(/`+/g)) if (m[0].length > max) max = m[0].length;
	return "`".repeat(max + 1);
}

/** Estimate upper-bound worker runs, improver sessions, and improver token caps for a /learn job. */
export function estimateLearnWork(
	taskCount: number,
	config: Config,
	verifyTaskCount: number,
	verifyRuns: number,
	libEntries: number,
): { learnWorkerRuns: number; workerRuns: number; improverSessions: number; improverTokenCap: number } {
	const k = Math.max(1, config.recursionK ?? 1);
	const probes = Math.max(1, config.probes ?? 1);
	const mode = config.recursionMode ?? "parallel";
	const scopes = SCOPES.length + (config.enableExtensions ? 1 : 0);
	const perTaskWorker =
		k === 1
			? (1 + scopes + 1) * probes
			: mode === "parallel"
				? Math.max(probes, k) + scopes * k * probes + k * probes
				: probes + k * (scopes * probes + 1);
	const hasSelector = k > 1 || (config.finalSelectAtK1 ?? "novel") !== "off";
	const perTaskEditors = scopes * k + k + (hasSelector ? 1 : 0);
	const perTaskImprover = perTaskEditors + 1; // + reflect
	const editorCap = config.editorMaxTokens ?? EDITOR_MAX_TOKENS;
	const reflectCap = config.reflectMaxTokens ?? REFLECT_MAX_TOKENS;
	const perTaskTokenCap = perTaskEditors * editorCap + reflectCap;

	const learnWorkerRuns = taskCount * perTaskWorker;
	const verifyWorkerRuns = verifyTaskCount * (verifyRuns * 2 + (libEntries ? perTaskWorker * 2 + verifyRuns * 2 : 0));
	const verifyImprover = verifyTaskCount * (libEntries ? perTaskEditors * 2 : 0);
	const improverSessions = taskCount * perTaskImprover + verifyImprover;
	const improverTokenCap = taskCount * perTaskTokenCap + verifyImprover * editorCap;
	return { learnWorkerRuns, workerRuns: learnWorkerRuns + verifyWorkerRuns, improverSessions, improverTokenCap };
}

export interface LiveMessageSummary {
	toolCalls: number;
	toolErrors: number;
	toolErrorsByTool: Record<string, number>;
	readPaths: string[];
	maxConsecutiveDup: number;
	dupTool?: string;
}

/** Extract observable tool call counts, per-tool errors, duplicate-call runs, and read paths from a live Pi turn. */
export function summarizeLiveMessages(messages: Array<Record<string, unknown>>): LiveMessageSummary {
	let toolCalls = 0;
	let toolErrors = 0;
	const toolErrorsByTool: Record<string, number> = {};
	const readPaths: string[] = [];
	const callNameById = new Map<string, string>();
	let lastSig = "";
	let curDup = 0;
	let maxConsecutiveDup = 0;
	let dupTool: string | undefined;
	for (const m of messages ?? []) {
		if (m?.role === "assistant" && Array.isArray(m.content)) {
			for (const b of m.content as Array<{ type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>) {
				if (b?.type !== "toolCall") continue;
				toolCalls++;
				const name = b.name ?? "?";
				if (b.id) callNameById.set(b.id, name);
				if (name === "read" && typeof b.arguments?.path === "string") readPaths.push(b.arguments.path);
				else if (name === "bash" && typeof b.arguments?.command === "string") {
					for (const m of b.arguments.command.matchAll(/[^\s"'`]*\/skills\/[^\s"'`]*SKILL\.md/g)) readPaths.push(m[0]);
				}
				const sig = `${name}:${JSON.stringify(b.arguments ?? {})}`;
				if (sig === lastSig) curDup++;
				else {
					lastSig = sig;
					curDup = 1;
				}
				if (curDup > maxConsecutiveDup) {
					maxConsecutiveDup = curDup;
					dupTool = name;
				}
			}
		} else if (m?.role === "toolResult" && m.isError) {
			toolErrors++;
			const toolName =
				typeof m.toolName === "string" && m.toolName
					? m.toolName
					: typeof m.toolCallId === "string"
						? (callNameById.get(m.toolCallId) ?? "unknown")
						: "unknown";
			toolErrorsByTool[toolName] = (toolErrorsByTool[toolName] ?? 0) + 1;
		}
	}
	return { toolCalls, toolErrors, toolErrorsByTool, readPaths, maxConsecutiveDup, ...(dupTool ? { dupTool } : {}) };
}

/** Return a short human-readable friction reason when a live turn hits repeated errors or duplicate calls, else null. */
export function detectLiveFriction(stats: LiveMessageSummary): string | null {
	const repeatedTool = Object.entries(stats.toolErrorsByTool)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.find(([, n]) => n >= 2);
	if (repeatedTool) return `${repeatedTool[0]} failed ${repeatedTool[1]}×`;
	if (stats.toolErrors >= 3) return `${stats.toolErrors} tool errors`;
	if (stats.maxConsecutiveDup >= 3 && stats.dupTool) return `${stats.maxConsecutiveDup}× repeated ${stats.dupTool} calls`;
	return null;
}

/** Not a model id (it has a space): "improve whichever model the session used". */
const AUTO = "session model";

/**
 * One searchable list: your models first, type to filter (every word, anywhere in the name).
 * `withAuto` puts "session model" (whichever model the session used) on top. Outside the terminal UI it falls
 * back to a short list plus a typed search.
 */
async function pickModel(ctx: ExtensionContext, agentDir: string, heading: string, current?: string, withAuto = false): Promise<string | undefined> {
	const available = ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`);
	if (!available.length && !withAuto) {
		ctx.ui.notify("No models with configured sign-in are available in Pi. Configure a provider with /login or models.json first.", "error");
		return undefined;
	}
	const scoped = (ctx.scopedModels ?? []).map((s) => `${s.model.provider}/${s.model.id}`);
	const all = withAuto ? [AUTO, ...available] : available;
	const familiar = [...(withAuto ? [AUTO] : []), ...familiarModels(agentDir, scoped).filter((m) => available.includes(m))];
	const title = current ? `${heading} (now: ${current})` : heading;
	if (ctx.mode === "tui") {
		const mineSet = new Set(familiar.filter((m) => m !== AUTO));
		return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
			const st: PickerState = { query: "", selected: 0 };
			let matches = rankModels("", all, familiar, current);
			const paint = (c: string, t: string) => {
				try {
					return theme.fg(c as never, t);
				} catch {
					return t;
				}
			};
			const confirmKeys = keybindings.getKeys("tui.select.confirm").join("/") || "enter";
			const cancelKeys = keybindings.getKeys("tui.select.cancel").join("/") || "esc";
			const hints = `type to filter · ↑↓ move · ${confirmKeys} select · ${cancelKeys} cancel`;
			return {
				render: (width: number) => renderPicker(title, st, matches, all.length, mineSet, width, paint, 10, hints),
				invalidate() {},
				handleInput(data: string) {
					const act = stepPickerInput(st, data, matches, keybindings);
					if (act.kind === "select") {
						done(act.value);
						return;
					}
					if (act.kind === "cancel") {
						done(undefined);
						return;
					}
					if (act.kind === "redraw") {
						if (act.refilter) matches = rankModels(st.query, all, familiar, current);
						tui.requestRender();
					}
				},
			};
		});
	}
	const TYPE = "Type a model name…";
	const short = [...(current && all.includes(current) ? [current] : []), ...familiar.filter((m) => m !== current)].slice(0, 8);
	if (short.length) {
		const choice = await ctx.ui.select(title, [...short, TYPE]);
		if (choice !== TYPE) return choice;
	}
	for (let attempt = 0; attempt < 5; attempt++) {
		const q = await ctx.ui.input(`${title}: model name, or part of it`, "provider/model");
		if (q === undefined) return undefined;
		const hits = searchModels(all, q);
		if (hits.length === 1) return hits[0];
		if (hits.length > 1) return ctx.ui.select(`Models matching "${q}":`, hits);
		ctx.ui.notify(`No model matches "${q}".`, "info");
	}
	return undefined;
}
