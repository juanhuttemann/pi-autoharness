#!/usr/bin/env node
/**
 * Launch Pi or run real-Pi tests in a completely isolated agent & cache directory
 * so your real `~/.pi/agent` configuration, packages, sessions, and library are
 * never read-modified or conflicted with.
 *
 * Usage:
 *   npm run pi:isolated                      # interactive Pi with -e ./src/index.ts in a fresh temp env
 *   npm run pi:isolated -- --dir /tmp/my-pi  # reuse a specific isolated env directory
 *   npm run pi:isolated -- --clean           # delete the temp env automatically on exit
 *   npm run pi:isolated -- --cwd /path/proj  # start Pi in a specific project folder
 *   npm run pi:isolated -- --test            # run `npm test` with isolated PI_CODING_AGENT_DIR & XDG_CACHE_HOME
 *   npm run pi:isolated -- -- <pi args...>   # forward extra flags directly to `pi`
 */
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);

let customDir = "";
let sourceAgentDir = process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
let targetCwd = process.cwd();
let cleanOnExit = false;
let copyAuth = true;
let runTests = false;
const extraPiArgs = [];

for (let i = 0; i < argv.length; i++) {
	const a = argv[i];
	if (a === "--") {
		extraPiArgs.push(...argv.slice(i + 1));
		break;
	}
	if (a === "--dir" && argv[i + 1]) customDir = resolve(argv[++i]);
	else if (a === "--source-agent-dir" && argv[i + 1]) sourceAgentDir = resolve(argv[++i]);
	else if (a === "--cwd" && argv[i + 1]) targetCwd = resolve(argv[++i]);
	else if (a === "--clean") cleanOnExit = true;
	else if (a === "--no-auth") copyAuth = false;
	else if (a === "--test") runTests = true;
	else extraPiArgs.push(a);
}

const isoRoot = customDir || mkdtempSync(join(tmpdir(), "pi-autoharness-iso-"));
const agentDir = join(isoRoot, "agent");
const cacheDir = join(isoRoot, "cache");
mkdirSync(agentDir, { recursive: true });
mkdirSync(cacheDir, { recursive: true });

// Copy (never symlink) only models.json, models-store.json, and auth.json so ~/.pi/agent is strictly untouched.
for (const fname of ["models.json", "models-store.json"]) {
	const src = join(sourceAgentDir, fname);
	const dst = join(agentDir, fname);
	if (!existsSync(dst) && existsSync(src)) copyFileSync(src, dst);
}

const srcAuth = join(sourceAgentDir, "auth.json");
const dstAuth = join(agentDir, "auth.json");
if (copyAuth && !existsSync(dstAuth) && existsSync(srcAuth)) {
	copyFileSync(srcAuth, dstAuth);
	try {
		chmodSync(dstAuth, 0o600);
	} catch {
		/* ignore */
	}
}

// Clean settings.json: zero personal packages/extensions/skills loaded.
const dstSettings = join(agentDir, "settings.json");
if (!existsSync(dstSettings)) {
	let srcSettings = {};
	try {
		const sp = join(sourceAgentDir, "settings.json");
		if (existsSync(sp)) srcSettings = JSON.parse(readFileSync(sp, "utf8"));
	} catch {
		/* ignore */
	}
	const clean = {
		enableInstallTelemetry: false,
		remoteControl: { enabled: false },
		packages: [],
		...(typeof srcSettings.defaultProvider === "string" ? { defaultProvider: srcSettings.defaultProvider } : {}),
		...(typeof srcSettings.defaultModel === "string" ? { defaultModel: srcSettings.defaultModel } : {}),
		...(typeof srcSettings.defaultThinkingLevel === "string" ? { defaultThinkingLevel: srcSettings.defaultThinkingLevel } : {}),
	};
	writeFileSync(dstSettings, `${JSON.stringify(clean, null, 2)}\n`);
}

const env = { ...process.env };
for (const k of Object.keys(env)) {
	if (k.startsWith("PI_")) delete env[k];
}
env.PI_CODING_AGENT_DIR = agentDir;
env.PI_AGENT_DIR = agentDir;
env.XDG_CACHE_HOME = cacheDir;
env.PI_SKIP_VERSION_CHECK = "1";

console.error(`[pi-isolated] PI_CODING_AGENT_DIR=${agentDir}`);
console.error(`[pi-isolated] XDG_CACHE_HOME=${cacheDir}`);
console.error(`[pi-isolated] ~/.pi/agent will NOT be read or modified during this run.`);

const localPi = join(REPO_ROOT, "node_modules", ".bin", "pi");
const piBin = existsSync(localPi) ? realpathSync(localPi) : "pi";

const [cmd, args, cwd] = runTests
	? [process.execPath, ["--import", "jiti/register", "--test", "--test-reporter=spec", "test/*.test.ts"], REPO_ROOT]
	: [piBin, ["-e", join(REPO_ROOT, "src", "index.ts"), ...extraPiArgs], targetCwd];

const child = spawn(cmd, args, { cwd, env, stdio: "inherit" });
child.on("exit", (code, sig) => {
	if (cleanOnExit && !customDir) {
		rmSync(isoRoot, { recursive: true, force: true });
		console.error(`[pi-isolated] cleaned ${isoRoot}`);
	} else {
		console.error(`[pi-isolated] state kept at ${isoRoot}`);
	}
	if (sig) process.kill(process.pid, sig);
	process.exit(code ?? 1);
});
