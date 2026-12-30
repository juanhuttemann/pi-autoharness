export const USAGE = `/learn                  learn from this session in the background; asks before applying
/learn model            change the worker or improver model
/learn library          inspect your Experience Library (also: prune, retire <entry>)
/learn undo             restore your pi as it was before the last apply
/learn stop             cancel a running /learn, /solve, or /adapt

/solve <task>           refine a custom harness for this task and return the best result
/solve --deep <task>    deeper exploration for harder tasks
/adapt <task>           fast mode: reuse what you've learned on this task in one run`;

export const SOLVE_USAGE = `/solve <task>           refine a custom harness for this task (asks before applying)
/solve --deep <task>    deeper exploration for harder tasks`;

export const ADAPT_USAGE = `/adapt <task>           apply relevant lessons from your library to this task in one run (asks before applying)`;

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
	/** Skip the "this is a lot of runs" confirmation; --yes is for scripts and the truly determined. */
	yes?: boolean;
}

export interface SolveArgs {
	help?: boolean;
	deep?: boolean;
	prompt: string;
}

export function parseArgs(raw: string): Args {
	const toks = raw.match(/"[^"]*"|'[^']*'|\S+/g)?.map((t) => t.replace(/^["']|["']$/g, "")) ?? [];
	const a: Args = { folders: [] };
	// A flag's value is the next token, and it must exist and not be another flag or a subcommand.
	const value = (flag: string, i: number): string => {
		const v = toks[i + 1];
		if (v === undefined || v.startsWith("--") || v === "undo" || v === "stop" || v === "help" || v === "model" || v === "library") {
			const want = flag === "--verify" ? "a directory" : flag === "--mode" ? "parallel or sequential" : "a number >= 1";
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
		} else if (t === "--yes") a.yes = true;
		else if (t.startsWith("--")) throw new Error(`unknown option ${t}\n\n${USAGE}`);
		else a.folders.push(t);
	}
	return a;
}

export function parseSolveArgs(raw: string, opts: { allowDeep?: boolean; usage?: string } = {}): SolveArgs {
	const allowDeep = opts.allowDeep ?? true;
	const usage = opts.usage ?? (allowDeep ? SOLVE_USAGE : ADAPT_USAGE);
	const trimmed = raw.trim();
	if (!trimmed || trimmed === "--help" || trimmed === "help") return { help: true, prompt: "" };
	const out: SolveArgs = { prompt: "" };
	// Parse only leading flags; preserve the rest of the prompt verbatim (quotes, apostrophes, newlines).
	let pos = 0;
	const len = raw.length;
	while (pos < len) {
		while (pos < len && /\s/.test(raw[pos])) pos++;
		if (pos >= len) break;
		let end = pos;
		while (end < len && !/\s/.test(raw[end])) end++;
		const tok = raw.slice(pos, end);
		if (tok === "--") {
			pos = end;
			break;
		}
		if (tok === "--help") return { help: true, prompt: "" };
		if (allowDeep && tok === "--deep") {
			out.deep = true;
			pos = end;
			continue;
		}
		if (tok.startsWith("--")) {
			throw new Error(`unknown option ${tok}\n\n${usage}`);
		}
		break;
	}
	out.prompt = raw.slice(pos).trim();
	return out;
}
