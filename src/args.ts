export const USAGE = `/learn                  learn reusable lessons from this session into your library (asks before saving)
/learn --allow-unsandboxed  opt in to running without bubblewrap sandboxing (replayed prompts may touch real files)
/learn --yes            skip the upfront run-cost confirmation (required in headless mode)
/learn --commit         in headless mode, save staged library changes without interactive confirmation
/learn --max-usd <n>    override the job USD spend ceiling (0 disables)
/learn --max-minutes <n> override the job wall-clock ceiling in minutes (0 disables)
/learn model            change the worker or improver model
/learn library          inspect your Experience Library (also: prune, retire <entry>)
/learn undo             restore your library (or last applied Pi config) from backup
/learn stop             cancel a running /learn job (works across sessions)`;

export interface Args {
	sub?: "undo" | "stop" | "help" | "model" | "library";
	libraryAction?: "list" | "prune" | "retire";
	libraryTarget?: string;
	folders: string[];
	verify?: string;
	runs?: number;
	k?: number;
	mode?: "parallel" | "sequential";
	probes?: number;
	/** Skip the upfront run-cost confirmation; --yes is for scripts and the truly determined. */
	yes?: boolean;
	/** Auto-commit staged library changes in headless/scripted mode. */
	commit?: boolean;
	/** Override whole-job USD ceiling (0 disables). */
	maxUsd?: number;
	/** Override whole-job wall-clock ceiling in minutes (0 disables). */
	maxMinutes?: number;
	/** Explicitly opt in to running without a sandbox when bubblewrap is unavailable. */
	allowUnsandboxed?: boolean;
}

export function parseArgs(raw: string): Args {
	const toks = raw.match(/"[^"]*"|'[^']*'|\S+/g)?.map((t) => t.replace(/^["']|["']$/g, "")) ?? [];
	const a: Args = { folders: [] };
	// A flag's value is the next token, and it must exist and not be another flag or a subcommand.
	const value = (flag: string, i: number): string => {
		const v = toks[i + 1];
		if (v === undefined || v.startsWith("--") || v === "undo" || v === "stop" || v === "help" || v === "model" || v === "library") {
			const want =
				flag === "--verify"
					? "a directory"
					: flag === "--mode"
						? "parallel or sequential"
						: flag === "--max-usd" || flag === "--max-minutes"
							? "a number >= 0"
							: "a number >= 1";
			throw new Error(`${flag} needs ${want}\n\n${USAGE}`);
		}
		return v;
	};
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i];
		if (i === 0 && t === "library") {
			a.sub = "library";
			const act = toks[1];
			if (!act || act === "list") {
				a.libraryAction = "list";
				return a;
			}
			if (act === "prune") {
				a.libraryAction = "prune";
				return a;
			}
			if (act === "retire") {
				if (!toks[2]) throw new Error(`/learn library retire needs an entry name\n\n${USAGE}`);
				a.libraryAction = "retire";
				a.libraryTarget = toks[2];
				return a;
			}
			throw new Error(`unknown library action ${act} (use: list, prune, retire <entry>)\n\n${USAGE}`);
		} else if (i === 0 && (t === "undo" || t === "stop" || t === "help" || t === "model")) a.sub = t;
		else if (t === "--verify") a.verify = value("--verify", i++);
		else if (t === "--runs") {
			const n = Number(value("--runs", i++));
			if (!(n >= 1)) throw new Error(`--runs needs a number >= 1\n\n${USAGE}`);
			a.runs = n;
		} else if (t === "--k") {
			const n = Number(value("--k", i++));
			if (!Number.isInteger(n) || n < 1) throw new Error(`--k needs an integer >= 1\n\n${USAGE}`);
			a.k = n;
		} else if (t === "--mode") {
			const m = value("--mode", i++);
			if (m !== "parallel" && m !== "sequential") throw new Error(`--mode needs parallel or sequential\n\n${USAGE}`);
			a.mode = m;
		} else if (t === "--probes") {
			const n = Number(value("--probes", i++));
			if (!Number.isInteger(n) || n < 1) throw new Error(`--probes needs an integer >= 1\n\n${USAGE}`);
			a.probes = n;
		} else if (t === "--max-usd") {
			const n = Number(value("--max-usd", i++));
			if (!Number.isFinite(n) || n < 0) throw new Error(`--max-usd needs a number >= 0\n\n${USAGE}`);
			a.maxUsd = n;
		} else if (t === "--max-minutes") {
			const n = Number(value("--max-minutes", i++));
			if (!Number.isFinite(n) || n < 0) throw new Error(`--max-minutes needs a number >= 0\n\n${USAGE}`);
			a.maxMinutes = n;
		} else if (t === "--yes") a.yes = true;
		else if (t === "--commit") a.commit = true;
		else if (t === "--allow-unsandboxed") a.allowUnsandboxed = true;
		else if (t.startsWith("--")) throw new Error(`unknown option ${t}\n\n${USAGE}`);
		else a.folders.push(t);
	}
	return a;
}
