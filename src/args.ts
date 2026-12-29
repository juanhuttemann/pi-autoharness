export const USAGE = `/learn                       learn from this session in the background; asks before applying
/learn undo                  restore your pi as it was before the last apply
/learn stop                  cancel a running /learn, /solve, or /adapt
/learn model                 change the improved model or the improver
/learn <task-folder>...      learn from task folders instead (task.md + workspace/)
/learn ... --verify <dir>    also measure the result on held-out task folders with checks
/learn ... --k <n>           task-level recursion budget (default 1; >1 enables selector/chaining)
/learn ... --mode <m>        recursion mode when k > 1: parallel (default) or sequential
/learn ... --probes <n>      probe executions per candidate/reference (default 1)

/solve [flags] <prompt>      True Harness² test-time solver on this folder (asks before applying)
/adapt [flags] <prompt>      Fast zero-probe library adaptation on this folder (asks before applying)`;

export const SOLVE_USAGE = `/solve [flags] <prompt>      run True Harness² (propose -> probe -> compose + F10 safeguard) on this folder
  --k <n>                    task-level recursion budget (default 1; 2 enables parallel selector/chaining)
  --mode <m>                 parallel (default) or sequential when k > 1
  --probes <n>               probe executions per candidate (default 1)
  --no-library               ignore and do not update the Experience Library
  --yes                      skip the upfront confirmation prompt
  --help                     show this help`;

export const ADAPT_USAGE = `/adapt [flags] <prompt>      fast Figure 7 adaptation: 1 editor picks matching library skills/scripts, then runs once
  --yes                      skip confirmation
  --help                     show this help`;

export interface Args {
	sub?: "undo" | "stop" | "help" | "model";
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
	prompt: string;
	k?: number;
	mode?: "parallel" | "sequential";
	probes?: number;
	noLibrary?: boolean;
	yes?: boolean;
}

export function parseArgs(raw: string): Args {
	const toks = raw.match(/"[^"]*"|'[^']*'|\S+/g)?.map((t) => t.replace(/^["']|["']$/g, "")) ?? [];
	const a: Args = { folders: [] };
	// A flag's value is the next token, and it must exist and not be another flag or a subcommand.
	const value = (flag: string, i: number): string => {
		const v = toks[i + 1];
		if (v === undefined || v.startsWith("--") || v === "undo" || v === "stop" || v === "help" || v === "model") {
			const want = flag === "--verify" ? "a directory" : flag === "--mode" ? "parallel or sequential" : "a number >= 1";
			throw new Error(`${flag} needs ${want}\n\n${USAGE}`);
		}
		return v;
	};
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i];
		if (i === 0 && (t === "undo" || t === "stop" || t === "help" || t === "model")) a.sub = t;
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

export function parseSolveArgs(raw: string, usage = SOLVE_USAGE): SolveArgs {
	const toks = raw.match(/"[^"]*"|'[^']*'|\S+/g)?.map((t) => t.replace(/^["']|["']$/g, "")) ?? [];
	const out: SolveArgs = { prompt: "" };
	const words: string[] = [];
	let parsingFlags = true;
	const value = (flag: string, i: number): string => {
		const v = toks[i + 1];
		if (v === undefined || v.startsWith("--")) {
			const want = flag === "--mode" ? "parallel or sequential" : "an integer >= 1";
			throw new Error(`${flag} needs ${want}\n\n${usage}`);
		}
		return v;
	};
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i];
		if (parsingFlags && t === "--") {
			parsingFlags = false;
			continue;
		}
		if (parsingFlags && (t === "--help" || (i === 0 && t === "help"))) {
			out.help = true;
			return out;
		}
		if (parsingFlags && t === "--k") {
			const n = Number(value("--k", i++));
			if (!Number.isInteger(n) || n < 1) throw new Error(`--k needs an integer >= 1\n\n${usage}`);
			out.k = n;
		} else if (parsingFlags && t === "--mode") {
			const m = value("--mode", i++);
			if (m !== "parallel" && m !== "sequential") throw new Error(`--mode needs parallel or sequential\n\n${usage}`);
			out.mode = m;
		} else if (parsingFlags && t === "--probes") {
			const n = Number(value("--probes", i++));
			if (!Number.isInteger(n) || n < 1) throw new Error(`--probes needs an integer >= 1\n\n${usage}`);
			out.probes = n;
		} else if (parsingFlags && t === "--no-library") {
			out.noLibrary = true;
		} else if (parsingFlags && t === "--yes") {
			out.yes = true;
		} else if (parsingFlags && t.startsWith("--")) {
			throw new Error(`unknown option ${t}\n\n${usage}`);
		} else {
			parsingFlags = false;
			words.push(t);
		}
	}
	out.prompt = words.join(" ").trim();
	return out;
}
