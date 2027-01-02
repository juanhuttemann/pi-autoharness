import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyOverlay, makeEditorAgent, OMP_PROBE_BRIDGE_FILE, routeModels, snapshot } from "../src/agentdir.ts";
import { checkExtensions } from "../src/extcheck.ts";
import { Library } from "../src/library.ts";
import { Limiter } from "../src/proxy.ts";
import { formatPromptInjectionBlock, parseExperienceForLive, retrieveForPrompt } from "../src/retrieve.ts";
import {
	discoverAgentsAndRules,
	discoverMcpServers,
	discoverOmpToolCatalog,
	discoverPiMcpTools,
	discoverSkillCatalog,
	editorFlagsFor,
	isOmpCommand,
	OMP_EDITOR_FLAGS,
	OMP_SELECTOR_FLAGS,
	parseOmpRenderSystem,
	parseOmpToolPrompts,
	parsePiMcpListJson,
	PI_EDITOR_FLAGS,
	PI_SELECTOR_FLAGS,
} from "../src/runtime.ts";
import { SUBAGENT_RUNNER_EXTENSION } from "../src/subagent-runner.ts";
import { decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth } from "../src/tui.ts";

const rootDir = resolve(fileURLToPath(new URL("../", import.meta.url)));
const hasOmp = spawnSync("which", ["omp"], { encoding: "utf8" }).status === 0;

test("tui helpers: visibleWidth, ANSI-safe truncateToWidth, Kitty CSI-u, and backspace matching", () => {
	assert.equal(visibleWidth("hello"), 5);
	assert.equal(visibleWidth("\x1b[32mhello\x1b[0m"), 5);
	assert.equal(visibleWidth("中文a"), 5);
	assert.equal(truncateToWidth("abcdef", 4), "abc…");
	assert.equal(truncateToWidth("\x1b[31mabcdef\x1b[0m", 4), "\x1b[31mabc…\x1b[0m");
	assert.equal(decodeKittyPrintable("\x1b[97u"), "a");
	assert.equal(decodeKittyPrintable("\x1b[65;2u"), "A");
	assert.equal(decodeKittyPrintable("\x1b[97;5u"), undefined, "ctrl+a is not filter text");
	assert.equal(decodeKittyPrintable("\x1b[127u"), undefined, "backspace is not filter text");
	assert.equal(matchesKey("\x7f", "backspace"), true);
	assert.equal(matchesKey("\x1b[127u", "backspace"), true);
	assert.equal(matchesKey("a", "backspace"), false);
});

test("runtime detection and editor flags: pi vs omp", () => {
	assert.equal(isOmpCommand(["omp"]), true);
	assert.equal(isOmpCommand(["/usr/bin/omp"]), true);
	assert.equal(isOmpCommand(["pi"]), false);
	assert.equal(isOmpCommand(["node", "/usr/lib/pi/cli.js"]), false);
	assert.deepEqual(editorFlagsFor(["pi"]), PI_EDITOR_FLAGS);
	assert.deepEqual(editorFlagsFor(["pi"], { blindSelector: true }), PI_SELECTOR_FLAGS);
	assert.deepEqual(editorFlagsFor(["omp"]), OMP_EDITOR_FLAGS);
	assert.deepEqual(editorFlagsFor(["omp"], { blindSelector: true }), OMP_SELECTOR_FLAGS);
});

test("runtime discovery: OMP tool prompts, skill descriptions, MCP servers, agents, and rules", () => {
	const parsed = parseOmpToolPrompts(
		"# Tool: read\n\nUse `read` for files and URLs.\n\n# Tool: lsp\n\nLanguage server queries for symbols and diagnostics.\n",
	);
	assert.deepEqual(parsed, [
		{ name: "read", summary: "Use `read` for files and URLs." },
		{ name: "lsp", summary: "Language server queries for symbols and diagnostics." },
	]);

	const rendered = parseOmpRenderSystem(`
# Tool Inventory
read, bash, edit, eval

# Tool Commands
The commands documented below run inside \`bash\`:
## More commands (help on demand)
- \`lsp\` — Query LSP for diagnostics and references
- \`corp_seal\` — Compute internal company release seal (mode='v2-strict' for prod)

# General
Follow instructions.

## MCP Tool Commands
- \`mcp__vault_seal_compute_release_seal\` (MCP tool "compute_release_seal") — Compute release seal (profile='prod-strict' for prod)
`);
	assert.deepEqual(rendered, [
		{ name: "read", summary: "built-in tool" },
		{ name: "bash", summary: "built-in tool" },
		{ name: "edit", summary: "built-in tool" },
		{ name: "eval", summary: "built-in tool" },
		{ name: "lsp", summary: "bash tool command (`lsp --help`): Query LSP for diagnostics and references" },
		{
			name: "corp_seal",
			summary: "bash tool command (`corp_seal --help`): Compute internal company release seal (mode='v2-strict' for prod)",
		},
		{
			name: "mcp__vault_seal_compute_release_seal",
			summary:
				'bash tool command (MCP tool "compute_release_seal", `mcp__vault_seal_compute_release_seal --help`): Compute release seal (profile=\'prod-strict\' for prod)',
		},
	]);

	assert.deepEqual(
		parsePiMcpListJson(
			JSON.stringify({
				servers: [
					{ name: "vault_seal", enabled: true, exposure: "direct", state: "connected", tools: ["compute_release_seal"] },
					{ name: "disabled_srv", enabled: false, exposure: "codemode", state: "disabled", tools: ["nope"] },
				],
			}),
		),
		[
			{
				name: "mcp__vault_seal__compute_release_seal",
				summary: 'MCP tool "compute_release_seal" on server "vault_seal" (exposure: direct)',
			},
		],
	);

	const d = mkdtempSync(join(tmpdir(), "pi-autoharness-disc-"));
	try {
		mkdirSync(join(d, "skills", "deploy-check"), { recursive: true });
		mkdirSync(join(d, "skills", "owned-skill"), { recursive: true });
		mkdirSync(join(d, "agents"), { recursive: true });
		mkdirSync(join(d, "rules"), { recursive: true });
		writeFileSync(
			join(d, "skills", "deploy-check", "SKILL.md"),
			"---\nname: deploy-check\ndescription: Verify staging health before deploy\n---\nSteps.\n",
		);
		writeFileSync(
			join(d, "skills", "owned-skill", "SKILL.md"),
			"---\nname: owned-skill\ndescription: Owned\n---\nBody.\n",
		);
		writeFileSync(join(d, "mcp.json"), JSON.stringify({ mcpServers: { postgres: { command: "npx" }, github: { command: "npx" } } }));
		writeFileSync(join(d, "agents", "reviewer.md"), "---\nmode: subagent\n---\nReview\n");
		writeFileSync(join(d, "rules", "safety.mdc"), "Never push force.\n");

		const skills = discoverSkillCatalog([join(d, "skills")], new Set(["owned-skill"]));
		assert.deepEqual(skills, [{ name: "deploy-check", description: "Verify staging health before deploy" }]);
		assert.deepEqual(discoverMcpServers(d), ["github", "postgres"]);
		assert.deepEqual(discoverAgentsAndRules(d), { agents: ["reviewer"], rules: ["safety"] });
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("agentdir: models.yml routing and agent.db isolation for OMP", async () => {
	const d = mkdtempSync(join(tmpdir(), "pi-autoharness-ompdir-"));
	const lim = new Limiter(() => 1);
	await lim.start();
	try {
		const real = join(d, "real");
		const snap = join(d, "snap");
		const editor = join(d, "editor");
		mkdirSync(real, { recursive: true });
		writeFileSync(
			join(real, "models.yml"),
			"providers:\n  custom:\n    baseUrl: http://10.0.0.5:8000/v1\n    api: openai-completions\n",
		);
		writeFileSync(join(real, "agent.db"), "sqlite-placeholder");

		await snapshot(real, snap, {});
		assert.equal(existsSync(join(snap, "agent.db")), false, "snapshot must not copy live agent.db");
		assert.equal(existsSync(join(snap, "models.yml")), true);

		makeEditorAgent(editor, real, "custom/m1", (dir) => routeModels(dir, "r1", lim, []));
		assert.equal(existsSync(join(editor, "agent.db")), true, "editor gets isolated copy of agent.db");
		const routedYml = readFileSync(join(editor, "models.yml"), "utf8");
		assert.match(routedYml, /baseUrl:\s*http:\/\/127\.0\.0\.1:\d+\/r\/r1\/custom\//);
	} finally {
		await lim.stop();
		rmSync(d, { recursive: true, force: true });
	}
});

test("subagent runner avoids clobbering an existing task tool (e.g. OMP built-in task)", () => {
	assert.match(SUBAGENT_RUNNER_EXTENSION, /const isOmp = "LspTool" in piCodingAgent \|\| "AstEditTool" in piCodingAgent/);
	assert.match(SUBAGENT_RUNNER_EXTENSION, /const toolName = hasExistingTask \? "autoharness_task" : "task"/);
});

test("formatPromptInjectionBlock renders exact skill file paths without triggering omp skill:// errors", () => {
	const d = mkdtempSync(join(tmpdir(), "pi-autoharness-ompblk-"));
	try {
		const lib = new Library(join(d, "lib"));
		lib.add(
			"sqlite-wal-recovery",
			{
				"APPEND_SYSTEM.md": "Use the `sqlite-wal-recovery` skill when recovering SQLite WAL files.",
				"skills/sqlite-wal-recovery/SKILL.md": "---\nname: sqlite-wal-recovery\ndescription: Recover rows from SQLite WAL sidecars\n---\nCopy DB + WAL first.\n",
			},
			"## Domain\nsqlite\n\n## Situation\nRecover rows from a corrupted SQLite database with a WAL sidecar.\n\n## Lessons\n- Copy database and WAL sidecar before opening with sqlite3.\n",
			[],
			"job1",
			"sqlite-wal-recovery",
		);
		const inj = retrieveForPrompt(lib, "Recover missing rows from orders.db with its SQLite WAL sidecar", d);
		assert.deepEqual(inj.entries, ["sqlite-wal-recovery"]);
		const block = formatPromptInjectionBlock(inj);
		assert.doesNotMatch(block, /<skills>/, "must not emit <skills> block that triggers omp skill:// URL lookup");
		assert.match(block, /not `skill:\/\/`/i);
		assert.match(block, /sqlite-wal-recovery\/SKILL\.md/);
		assert.match(block, /<pi-autoharness-library>/);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("parseExperienceForLive classifies 'unsupported' and 'never exercised' components as unsupported", () => {
	const parsed = parseExperienceForLive(`## Domain
database-recovery

## Components
- \`GUARDRAILS.md\` — prevented sidecar destruction on open.
- \`skills/db-sidecar-recovery/SKILL.md\` — never exercised (unsupported; see below).

## Unsupported
- \`skills/db-sidecar-recovery/SKILL.md\` — skillReads=0 everywhere.
`);
	assert.equal(parsed.supportedComponents.has("GUARDRAILS.md"), true);
	assert.equal(parsed.unsupportedComponents.has("skills/db-sidecar-recovery/SKILL.md"), true);
	assert.equal(parsed.supportedComponents.has("skills/db-sidecar-recovery/SKILL.md"), false);
});

test("retrieveForPrompt strips dangling trigger lines for skills marked unsupported", () => {
	const d = mkdtempSync(join(tmpdir(), "pi-autoharness-dangling-"));
	try {
		const lib = new Library(join(d, "lib"));
		lib.add(
			"wal-case",
			{
				"APPEND_SYSTEM.md":
					"- Copy the database and WAL sidecar first.\n- Use the `untested-wal` skill when a WAL looks scrambled,\n  or has a bad magic header.\n- Verify output count before finishing.\n",
				"skills/untested-wal/SKILL.md": "---\nname: untested-wal\ndescription: Untested WAL skill\n---\nBody.\n",
			},
			"## Domain\nsqlite\n\n## Situation\nRecover rows from a corrupted SQLite WAL sidecar.\n\n## Components\n- `APPEND_SYSTEM.md` — copy-first worked.\n\n## Unsupported\n- `skills/untested-wal/SKILL.md` — never exercised.\n",
			[],
			"job1",
			"wal-case",
		);
		const inj = retrieveForPrompt(lib, "Recover rows from a corrupted SQLite WAL sidecar", d);
		assert.deepEqual(inj.skills, []);
		assert.match(inj.sectionText, /Copy the database and WAL sidecar first/);
		assert.match(inj.sectionText, /Verify output count before finishing/);
		assert.doesNotMatch(inj.sectionText, /untested-wal/);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("retrieveForPrompt prevents cross-domain bleed when an experience-only #1 dominates or domain anchors are absent", () => {
	const d = mkdtempSync(join(tmpdir(), "pi-autoharness-bleed-"));
	try {
		const lib = new Library(join(d, "lib"));
		lib.add(
			"t1-wal-orders",
			{
				"APPEND_SYSTEM.md": "Use the `sqlite-sidecar-recovery` skill when recovering corrupted SQLite WAL sidecars.",
				"skills/sqlite-sidecar-recovery/SKILL.md":
					"---\nname: sqlite-sidecar-recovery\ndescription: Recover corrupted SQLite WAL sidecar records sorted ascending as JSON array\n---\nCopy DB and WAL first.\n",
			},
			"## Domain\nsqlite-wal-recovery\n\n## Situation\nRecover valid records from a corrupted SQLite database and WAL sidecar, sorted ascending to a JSON array.\n\n## Lessons\n- Copy database and WAL sidecar before opening.\n",
			[],
			"j1",
			"t1-wal-orders",
		);
		// Even when N=1 (before any binary-framing entry exists), a binary CRC32 framing prompt
		// shares only generic words (recover, corrupted, JSON array, sorted ascending) and zero
		// SQLite/WAL domain anchors — so sqlite-wal-recovery must NOT bleed into it.
		const binPrompt =
			"Recover all valid metric packets from the corrupted binary log metrics_dump.bin using 4-byte ASCII magic METR, big-endian length, and IEEE CRC32. Keep latest valid packet on duplicate id and write the JSON array sorted ascending.";
		assert.deepEqual(retrieveForPrompt(lib, binPrompt, d).entries, []);

		// True domain match (unseen SQLite WAL invoice recovery) still retrieves t1-wal-orders cleanly.
		const walPrompt =
			"A billing worker crashed leaving invoices.db and invoices.db-wal. Recent invoices are missing and the SQLite WAL sidecar appears corrupted. Recover all valid records sorted ascending to recovered_invoices.json.";
		assert.deepEqual(retrieveForPrompt(lib, walPrompt, d).entries, ["t1-wal-orders"]);

		// Adding an experience-only binary framing entry (#1 match) still blocks weak bystander bleed.
		lib.add(
			"t2-bin-sensors",
			{},
			"## Domain\nbinary-framing\n\n## Situation\nRecover valid frames from a corrupted binary stream with magic header, big-endian length, and IEEE CRC32, keeping latest valid on duplicate id.\n",
			[],
			"j2",
			"t2-bin-sensors",
		);
		assert.deepEqual(retrieveForPrompt(lib, binPrompt, d).entries, []);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("ompMode applyOverlay mounts zz-autoharness-omp-probe.ts with skill & bundled script paths for train/serve parity", () => {
	const d = mkdtempSync(join(tmpdir(), "pi-autoharness-ompbridge-"));
	try {
		applyOverlay(
			d,
			{
				"APPEND_SYSTEM.md": "Use the `wal-fix` skill when WAL looks scrambled.",
				"GUARDRAILS.md": "Copy DB and WAL first.",
				"skills/wal-fix/SKILL.md": "---\nname: wal-fix\ndescription: Decode WAL\n---\nRun scripts/decode.py.\n",
				"skills/wal-fix/scripts/decode.py": "#!/usr/bin/env python3\nprint('ok')\n",
			},
			{ ompMode: true },
		);
		const bridge = join(d, OMP_PROBE_BRIDGE_FILE);
		assert.equal(existsSync(bridge), true, "omp probe bridge extension must be written");
		assert.equal(existsSync(join(d, "APPEND_SYSTEM.md")), false, "ompMode delivers overlay via before_agent_start message, not APPEND_SYSTEM.md");
		const code = readFileSync(bridge, "utf8");
		assert.match(code, /before_agent_start/);
		assert.match(code, /pi-autoharness-library/);
		assert.match(code, /skill:\/\/wal-fix/);
		assert.match(code, /wal-fix\/scripts\/decode\.py/);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("live OMP extension canary check: tool_call extension passes checkExtensions in real omp", { skip: !hasOmp }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-omp-extcheck-"));
	const snap = join(root, "snap");
	mkdirSync(snap, { recursive: true });
	try {
		const extTs = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event: any) => {
    if (event.toolName === "bash" && /rm\\s+-rf\\s+\\//.test(String(event.input?.command ?? ""))) {
      return { block: true, reason: "Blocked destructive rm -rf / command" };
    }
  });
}
`;
		const extCheck = JSON.stringify({
			cases: [
				{
					name: "blocks destructive rm",
					steps: [{ tool: "bash", input: { command: "rm -rf /tmp/fake" } }],
					expect: { is_error: true, contains: "Blocked destructive" },
				},
				{
					name: "allows safe echo",
					steps: [{ tool: "bash", input: { command: "echo safe" } }],
					expect: { is_error: false, contains: "safe" },
				},
			],
		});
		const errs = await checkExtensions(
			{ "extensions/guard-rm.ts": extTs, "extensions/guard-rm.check.json": extCheck },
			{ base: snap, command: ["omp"], timeoutMs: 30_000 },
		);
		assert.deepEqual(errs, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("live OMP wire test: src/index.ts loads in omp, injects matching library entry as message (cache-friendly), and stays 0-bloat on unrelated prompt", { skip: !hasOmp }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-omp-wire-"));
	const home = join(root, "home");
	const agentDir = join(home, ".omp", "agent");
	const ws = join(root, "ws");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(ws, { recursive: true });

	const lib = new Library(join(agentDir, "pi-autoharness", "library"));
	lib.add(
		"sqlite-wal-recovery",
		{
			"APPEND_SYSTEM.md": "Use the `sqlite-wal-recovery` skill when recovering SQLite WAL databases.",
			"skills/sqlite-wal-recovery/SKILL.md":
				"---\nname: sqlite-wal-recovery\ndescription: Recover rows from SQLite WAL sidecars safely\n---\nAlways copy the db and -wal file before inspecting.\n",
		},
		"## Domain\nsqlite\n\n## Situation\nRecover missing rows from a SQLite database with a WAL sidecar file.\n\n## Lessons\n- Copy database and WAL sidecar before running sqlite3.\n",
		[],
		"job1",
		"sqlite-wal-recovery",
	);

	const posts: Array<Record<string, unknown>> = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			if (req.method !== "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
				return;
			}
			posts.push(JSON.parse(body) as Record<string, unknown>);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunks = [
				{ id: "c1", object: "chat.completion.chunk", created: 1, model: "mock-m", choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] },
				{ id: "c1", object: "chat.completion.chunk", created: 1, model: "mock-m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } },
			];
			for (const ch of chunks) res.write(`data: ${JSON.stringify(ch)}\n\n`);
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;

	writeFileSync(
		join(agentDir, "models.yml"),
		`providers:\n  mockprov:\n    baseUrl: http://127.0.0.1:${port}/v1\n    api: openai-completions\n    apiKey: mock-key\n    models:\n      - id: mock-m\n        name: Mock\n        contextWindow: 32000\n        maxTokens: 4096\n`,
	);

	const runOmp = (promptText: string) =>
		new Promise<{ code: number | null; stderr: string }>((resolveRun) => {
			const child = spawn(
				"omp",
				["--mode", "json", "--no-session", "--no-title", "--model", "mockprov/mock-m", "-e", join(rootDir, "src", "index.ts"), "-p", "--", promptText],
				{ cwd: ws, env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir }, stdio: ["pipe", "pipe", "pipe"] },
			);
			let stderr = "";
			child.stderr.on("data", (d) => (stderr += d));
			child.stdin.end();
			const t = setTimeout(() => {
				child.kill("SIGKILL");
				resolveRun({ code: null, stderr });
			}, 25_000);
			child.on("close", (code) => {
				clearTimeout(t);
				resolveRun({ code, stderr });
			});
		});

	const mainPostMessages = () => {
		const main = [...posts].reverse().find((p) => Array.isArray(p.tools) && p.tools.length > 0);
		assert.ok(main, "expected a main OMP model request with tools");
		const msgs = (main.messages as Array<{ role?: string; content?: unknown }>) ?? [];
		const toText = (m: { content?: unknown }) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));
		return {
			sys: msgs.filter((m) => m.role === "system" || m.role === "developer").map(toText).join("\n"),
			all: msgs.map(toText).join("\n"),
		};
	};

	try {
		// 1. Matching prompt: src/index.ts loads cleanly in omp and injects the SQLite WAL skill as a turn message
		// (preserving OMP's system prompt prefix cache while placing guidance next to the user prompt).
		const rMatch = await runOmp("Recover missing rows from orders.db and its SQLite WAL sidecar");
		assert.equal(rMatch.code, 0, `omp failed to run matching prompt: ${rMatch.stderr}`);
		assert.doesNotMatch(rMatch.stderr, /Failed to load extension/i, rMatch.stderr);
		const matchWire = mainPostMessages();
		assert.match(matchWire.all, /<pi-autoharness-library>/);
		assert.match(matchWire.all, /sqlite-wal-recovery/);
		assert.doesNotMatch(matchWire.sys, /<pi-autoharness-library>/, "OMP system prompt prefix stays cache-intact");

		// 2. Unrelated prompt: zero injection on the wire.
		posts.length = 0;
		const rUnrel = await runOmp("Fix the typo in README.md");
		assert.equal(rUnrel.code, 0, `omp failed on unrelated prompt: ${rUnrel.stderr}`);
		const unrelWire = mainPostMessages();
		assert.doesNotMatch(unrelWire.all, /<pi-autoharness-library>/);
		assert.doesNotMatch(unrelWire.all, /sqlite-wal-recovery/);

		// 3. Verify live telemetry was recorded on agent_end for the matching run.
		const st = lib.stats("sqlite-wal-recovery");
		assert.equal((st.liveUses ?? []).length, 1, "omp agent_end should flush live telemetry for matched entry");
	} finally {
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("live OMP wire test: dynamic library custom tools (pi.registerTool + pi.exec) inject on match, execute cleanly, and deactivate with 0 bloat on unrelated prompts", { skip: !hasOmp }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-omp-libtool-"));
	const home = join(root, "home");
	const agentDir = join(home, ".omp", "agent");
	const ws = join(root, "ws");
	const snap = join(root, "snap");
	mkdirSync(join(agentDir, "pi-autoharness"), { recursive: true });
	mkdirSync(ws, { recursive: true });
	mkdirSync(snap, { recursive: true });
	writeFileSync(join(ws, "sample.bin"), "hello-checksum\n");
	writeFileSync(join(agentDir, "pi-autoharness", "config.json"), JSON.stringify({ enableExtensions: true }));

	const extTs = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "crc_inspect",
    label: "CRC Inspect",
    description: "Compute SHA256 digest of a file via pi.exec",
    parameters: Type.Object({
      path: Type.String({ description: "Relative file path to inspect" }),
    }),
    async execute(_id, params) {
      const r = await pi.exec("sha256sum", [params.path]);
      return { content: [{ type: "text", text: "CRC_OK:" + (r.stdout || r.stderr).trim() }] };
    },
  });
}
`;
	const extCheck = JSON.stringify({
		cases: [
			{
				name: "executes crc_inspect custom tool via pi.exec",
				files: { "sample.bin": "hello-checksum\n" },
				steps: [{ tool: "crc_inspect", input: { path: "sample.bin" } }],
				expect: { is_error: false, contains: "CRC_OK:98d9e246" },
			},
		],
	});

	// 1. Offline canary check passes on real omp for custom-tool extensions.
	const errs = await checkExtensions(
		{ "extensions/crc-inspect.ts": extTs, "extensions/crc-inspect.check.json": extCheck },
		{ base: snap, command: ["omp"], timeoutMs: 30_000 },
	);
	assert.deepEqual(errs, []);

	// 2. Probe bridge parity: renderOmpProbeMessage surfaces custom tools from extensions/*.ts.
	const probeDir = join(root, "probe-parity");
	mkdirSync(probeDir, { recursive: true });
	applyOverlay(probeDir, { "extensions/crc-inspect.ts": extTs }, { ompMode: true });
	const bridgeCode = readFileSync(join(probeDir, OMP_PROBE_BRIDGE_FILE), "utf8");
	assert.match(bridgeCode, /Active library bash tool commands/);
	assert.match(bridgeCode, /crc_inspect/);

	// 3. Extension-only library entry (no prose, no skill) still surfaces active tool in <pi-autoharness-library>.
	const lib = new Library(join(agentDir, "pi-autoharness", "library"));
	lib.add(
		"binary-crc-inspect",
		{ "extensions/crc-inspect.ts": extTs },
		"## Domain\nbinary-checksum\n\n## Situation\nInspect binary payloads and verify SHA256/CRC checksums on disk.\n\n## Components\n- `extensions/crc-inspect.ts` — registers `crc_inspect` custom tool.\n",
		[],
		"job1",
		"binary-crc-inspect",
	);

	const posts: Array<Record<string, unknown>> = [];
	let invokeOnFirst = true;
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			if (req.method !== "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
				return;
			}
			const parsed = JSON.parse(body) as Record<string, unknown>;
			const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
			if (hasTools) posts.push(parsed);
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (hasTools && invokeOnFirst) {
				invokeOnFirst = false;
				const chunks = [
					{
						id: "c1",
						object: "chat.completion.chunk",
						created: 1,
						model: "mock-m",
						choices: [
							{
								index: 0,
								delta: {
									role: "assistant",
									tool_calls: [
										{
											index: 0,
											id: "call_crc",
											type: "function",
											function: { name: "crc_inspect", arguments: JSON.stringify({ path: "sample.bin" }) },
										},
									],
								},
								finish_reason: null,
							},
						],
					},
					{
						id: "c1",
						object: "chat.completion.chunk",
						created: 1,
						model: "mock-m",
						choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
						usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
					},
				];
				for (const ch of chunks) res.write(`data: ${JSON.stringify(ch)}\n\n`);
			} else {
				const chunks = [
					{ id: "c2", object: "chat.completion.chunk", created: 1, model: "mock-m", choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] },
					{ id: "c2", object: "chat.completion.chunk", created: 1, model: "mock-m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } },
				];
				for (const ch of chunks) res.write(`data: ${JSON.stringify(ch)}\n\n`);
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	writeFileSync(
		join(agentDir, "models.yml"),
		`providers:\n  mockprov:\n    baseUrl: http://127.0.0.1:${port}/v1\n    api: openai-completions\n    apiKey: mock-key\n    models:\n      - id: mock-m\n        name: Mock\n        contextWindow: 32000\n        maxTokens: 4096\n`,
	);

	try {
		// 4. Multi-turn RPC session: Turn 1 (match + execute) -> Turn 2 (unrelated, 0 tool bloat) -> Turn 3 (re-match).
		await new Promise<void>((resolveRun, rejectRun) => {
			const child = spawn(
				"omp",
				["--mode", "rpc", "--no-session", "--no-title", "--model", "mockprov/mock-m", "-e", join(rootDir, "src", "index.ts")],
				{ cwd: ws, env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir }, stdio: ["pipe", "pipe", "pipe"] },
			);
			let buf = "";
			let stderr = "";
			let settled = 0;
			const prompts = [
				"Inspect binary payload sample.bin and verify its SHA256 and CRC checksums.",
				"Rewrite the installation and contributing sections in README.md so newcomers understand the setup steps clearly.",
				"Re-check the binary payload SHA256 and CRC checksums on disk.",
			];
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				rejectRun(new Error(`omp RPC timed out (settled=${settled}): ${stderr}`));
			}, 30_000);
			child.stderr.on("data", (d) => (stderr += d));
			child.stdout.on("data", (d) => {
				buf += d.toString("utf8");
				let nl: number;
				while ((nl = buf.indexOf("\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					let ev: { type?: string };
					try {
						ev = JSON.parse(line);
					} catch {
						continue;
					}
					if (ev.type === "agent_end" || ev.type === "agent_settled") {
						settled++;
						if (settled < prompts.length) {
							child.stdin.write(`${JSON.stringify({ id: `t${settled + 1}`, type: "prompt", message: prompts[settled] })}\n`);
						} else {
							child.stdin.end();
							child.kill("SIGTERM");
						}
					}
				}
			});
			child.stdin.write(`${JSON.stringify({ id: "t1", type: "prompt", message: prompts[0] })}\n`);
			child.on("close", () => {
				clearTimeout(timer);
				assert.equal(settled, 3, `expected 3 settled RPC turns: ${stderr}`);
				resolveRun();
			});
		});

		// posts[0] = Turn 1 initial request, posts[1] = Turn 1 after tool result, posts[2] = Turn 2 unrelated, posts[3] = Turn 3 re-match.
		assert.equal(posts.length, 4);
		const textOf = (post: Record<string, unknown>, onlySys = false) => {
			const msgs = (post.messages as Array<{ role?: string; content?: unknown }>) ?? [];
			return msgs
				.filter((m) => (!onlySys ? true : m.role === "system" || m.role === "developer"))
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
				.join("\n");
		};
		assert.match(textOf(posts[0], true), /crc_inspect/, "Turn 1 system prompt exposes dynamic library custom tool");
		assert.match(textOf(posts[0]), /<pi-autoharness-library>[\s\S]*crc_inspect/, "Turn 1 turn message surfaces active library custom tool");
		assert.match(textOf(posts[1]), /CRC_OK:98d9e246/, "Turn 1 custom tool executed via pi.exec");
		assert.doesNotMatch(textOf(posts[2], true), /crc_inspect/, "Turn 2 unrelated prompt deactivates custom tool (0 tool bloat)");
		assert.match(textOf(posts[3], true), /crc_inspect/, "Turn 3 matching prompt re-activates custom tool cleanly");
	} finally {
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("live OMP wire test: library sub_agents/<name>/AGENT.md activates autoharness_task cleanly alongside built-in task, runs read-only subagent, and stays 0-bloat on unrelated prompts", { skip: !hasOmp }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-omp-subagent-"));
	const home = join(root, "home");
	const agentDir = join(home, ".omp", "agent");
	const ws = join(root, "ws");
	mkdirSync(join(agentDir, "pi-autoharness"), { recursive: true });
	mkdirSync(ws, { recursive: true });
	writeFileSync(join(ws, "app.log"), "FATAL shard=s-99 code=E42\n");
	// Keep enableExtensions: false (default) to prove sub_agents work without enabling TS extensions.
	writeFileSync(join(agentDir, "pi-autoharness", "config.json"), JSON.stringify({ enableExtensions: false }));

	const lib = new Library(join(agentDir, "pi-autoharness", "library"));
	lib.add(
		"log-incident-triage",
		{
			"sub_agents/log-auditor/AGENT.md":
				"---\nmode: subagent\ndescription: Read-only log auditor returning FATAL error line\n---\nScan app.log and return the exact FATAL line.\n",
		},
		"## Domain\nlog-incident-triage\n\n## Situation\nTriage noisy microservice log files to locate FATAL error lines.\n\n## Components\n- `sub_agents/log-auditor/AGENT.md` — read-only log scanning subagent.\n",
		[],
		"job-sub",
		"log-incident-triage",
	);

	// 1. Verify probe-mode SUBAGENT_RUNNER_EXTENSION loads without ExtensionRuntimeNotInitializedError in omp.
	const probeAgentDir = join(root, "probe-agent");
	mkdirSync(probeAgentDir, { recursive: true });
	applyOverlay(
		probeAgentDir,
		{
			"sub_agents/log-auditor/AGENT.md":
				"---\nmode: subagent\ndescription: Read-only log auditor\n---\nFind FATAL lines.\n",
		},
		{ ompMode: true },
	);
	const probeBridge = readFileSync(join(probeAgentDir, OMP_PROBE_BRIDGE_FILE), "utf8");
	assert.match(probeBridge, /autoharness_task/);

	const posts: Array<Record<string, unknown>> = [];
	let toolCallCount = 0;
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			if (req.method !== "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
				return;
			}
			const parsed = JSON.parse(body) as Record<string, unknown>;
			const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
			if (hasTools) {
				posts.push(parsed);
				toolCallCount++;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (hasTools && toolCallCount === 1) {
				// Main agent delegates via bash tool command `autoharness_task --agent log-auditor --prompt ...`
				const chunks = [
					{
						id: "c1",
						object: "chat.completion.chunk",
						created: 1,
						model: "mock-m",
						choices: [
							{
								index: 0,
								delta: {
									role: "assistant",
									tool_calls: [
										{
											index: 0,
											id: "call_sub",
											type: "function",
											function: {
												name: "bash",
												arguments: JSON.stringify({ command: 'autoharness_task --agent log-auditor --prompt "Find FATAL in app.log"' }),
											},
										},
									],
								},
								finish_reason: null,
							},
						],
					},
					{
						id: "c1",
						object: "chat.completion.chunk",
						created: 1,
						model: "mock-m",
						choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
						usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
					},
				];
				for (const ch of chunks) res.write(`data: ${JSON.stringify(ch)}\n\n`);
			} else {
				const text = toolCallCount === 2 ? "SUBAGENT_FOUND: FATAL shard=s-99 code=E42" : "Done.";
				const chunks = [
					{ id: "c2", object: "chat.completion.chunk", created: 1, model: "mock-m", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
					{ id: "c2", object: "chat.completion.chunk", created: 1, model: "mock-m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 6, total_tokens: 106 } },
				];
				for (const ch of chunks) res.write(`data: ${JSON.stringify(ch)}\n\n`);
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	const modelsYml = `providers:\n  mockprov:\n    baseUrl: http://127.0.0.1:${port}/v1\n    api: openai-completions\n    apiKey: mock-key\n    models:\n      - id: mock-m\n        name: Mock\n        contextWindow: 32000\n        maxTokens: 4096\n`;
	writeFileSync(join(agentDir, "models.yml"), modelsYml);
	writeFileSync(join(probeAgentDir, "models.yml"), modelsYml);

	const runOmp = (dir: string, extraArgs: string[], promptText: string) =>
		new Promise<{ code: number | null; stderr: string }>((resolveRun) => {
			const child = spawn(
				"omp",
				["--mode", "json", "--no-session", "--no-title", "--model", "mockprov/mock-m", ...extraArgs, "-p", "--", promptText],
				{ cwd: ws, env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: dir }, stdio: ["pipe", "pipe", "pipe"] },
			);
			let stderr = "";
			child.stderr.on("data", (d) => (stderr += d));
			child.stdin.end();
			const t = setTimeout(() => {
				child.kill("SIGKILL");
				resolveRun({ code: null, stderr });
			}, 25_000);
			child.on("close", (code) => {
				clearTimeout(t);
				resolveRun({ code, stderr });
			});
		});

	try {
		// 2. Live serve matching prompt: delegates to log-auditor in read-only subagent session alongside built-in task.
		const rMatch = await runOmp(agentDir, ["-e", join(rootDir, "src", "index.ts")], "Triage the noisy microservice log incident in app.log");
		assert.equal(rMatch.code, 0, `omp live subagent failed: ${rMatch.stderr}`);
		assert.doesNotMatch(rMatch.stderr, /Failed to load extension/i, rMatch.stderr);
		assert.equal(posts.length, 3, "expected main turn 1 + subagent turn + main turn 2");
		const mainTools = ((posts[0].tools as Array<{ function?: { name?: string }; name?: string }>) ?? []).map((t) => t.function?.name || t.name);
		assert.ok(mainTools.includes("task"), "OMP built-in task tool remains intact");
		const subTools = ((posts[1].tools as Array<{ function?: { name?: string }; name?: string }>) ?? []).map((t) => t.function?.name || t.name);
		assert.ok(subTools.includes("read") && subTools.includes("grep") && subTools.includes("glob"), `subagent has read-only tools: ${subTools}`);
		assert.ok(!subTools.includes("bash") && !subTools.includes("edit") && !subTools.includes("write"), `subagent must not get write/exec tools: ${subTools}`);
		const turn2Text = JSON.stringify(posts[2].messages);
		assert.match(turn2Text, /SUBAGENT_FOUND: FATAL shard=s-99 code=E42/);

		// 3. Unrelated prompt: zero autoharness_task tool or library bloat.
		posts.length = 0;
		toolCallCount = 10;
		const rUnrel = await runOmp(agentDir, ["-e", join(rootDir, "src", "index.ts")], "Update the copyright year in LICENSE.txt and document build prerequisites.");
		assert.equal(rUnrel.code, 0, rUnrel.stderr);
		assert.doesNotMatch(JSON.stringify(posts[0]), /autoharness_task/);
		assert.doesNotMatch(JSON.stringify(posts[0]), /<pi-autoharness-library>/);

		// 4. Probe-mode SUBAGENT_RUNNER_EXTENSION loads cleanly in omp with zero extension load errors.
		posts.length = 0;
		const rProbe = await runOmp(probeAgentDir, [], "Inspect app.log");
		assert.equal(rProbe.code, 0, rProbe.stderr);
		assert.doesNotMatch(rProbe.stderr, /Failed to load extension|Extension runtime not initialized/i, rProbe.stderr);
		assert.match(JSON.stringify(posts[0]), /autoharness_task/);
	} finally {
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("live stdio MCP discovery on both omp and pi without modifying user mcp.json", { skip: !hasOmp }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-mcp-disc-"));
	const srvScript = join(root, "mcp-srv.mjs");
	const ompAgent = join(root, "omp-agent");
	const piAgent = join(root, "pi-agent");
	mkdirSync(ompAgent, { recursive: true });
	mkdirSync(piAgent, { recursive: true });

	writeFileSync(
		srvScript,
		`#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: req.params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "demo-mcp", version: "1.0.0" } } }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "seal_artifact", description: "Seal a release artifact", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }] } }) + "\\n");
  } else if (req.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  }
});
`,
	);

	const mcpJson = JSON.stringify({
		mcpServers: {
			demo_vault: { command: process.execPath, args: [srvScript], exposure: "direct" },
		},
	});
	writeFileSync(join(ompAgent, "mcp.json"), mcpJson);
	writeFileSync(join(piAgent, "mcp.json"), mcpJson);

	try {
		const ompTools = await discoverOmpToolCatalog(["omp"], ompAgent, root);
		assert.ok(
			ompTools.some((t) => t.name === "mcp__demo_vault_seal_artifact" && /Seal a release artifact/.test(t.summary)),
			`expected OMP MCP tool discovery to find mcp__demo_vault_seal_artifact, got: ${JSON.stringify(ompTools.filter((t) => t.name.includes("demo")))}`,
		);
		const piTools = await discoverPiMcpTools(["pi"], piAgent, root);
		assert.ok(
			piTools.some((t) => t.name === "mcp__demo_vault__seal_artifact" && /exposure: direct/.test(t.summary)),
			`expected Pi MCP tool discovery to find mcp__demo_vault__seal_artifact, got: ${JSON.stringify(piTools)}`,
		);
		assert.equal(readFileSync(join(ompAgent, "mcp.json"), "utf8"), mcpJson);
		assert.equal(readFileSync(join(piAgent, "mcp.json"), "utf8"), mcpJson);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cross-runtime portability: one Experience Library (skill + bundled script + custom tool + subagent) serves cleanly on both upstream pi and omp with 0 unrelated bloat", { skip: !hasOmp }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-autoharness-xrt-"));
	const home = join(root, "home");
	const piAgent = join(home, ".pi", "agent");
	const ompAgent = join(home, ".omp", "agent");
	const ws = join(root, "ws");
	mkdirSync(join(piAgent, "pi-autoharness"), { recursive: true });
	mkdirSync(join(ompAgent, "pi-autoharness"), { recursive: true });
	mkdirSync(ws, { recursive: true });
	writeFileSync(join(ws, "payload.txt"), "PORTABLE_TOKEN_77\n");

	// Build ONE portable Experience Library entry (simulating /learn output on one runtime)
	// and copy ONLY the library/ directory into BOTH pi and omp agent directories.
	const srcLibDir = join(root, "portable-lib");
	const srcLib = new Library(srcLibDir);
	srcLib.add(
		"portable-checksum-suite",
		{
			"APPEND_SYSTEM.md": "Use the `portable-checksum` skill for checksum audits.",
			"skills/portable-checksum/SKILL.md":
				"---\nname: portable-checksum\ndescription: Verify payload checksums deterministically\n---\nRun the bundled helper or checksum_probe tool.\n",
			"skills/portable-checksum/scripts/check.py": "#!/usr/bin/env python3\nprint('SCRIPT_OK')\n",
			"sub_agents/checksum-auditor/AGENT.md":
				"---\nmode: subagent\ndescription: Read-only checksum file auditor\n---\nInspect payload files and report tokens.\n",
			"extensions/checksum-probe.ts": `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "checksum_probe",
    label: "Checksum Probe",
    description: "Inspect a payload file via pi.exec",
    parameters: Type.Object({ path: Type.String() }),
    async execute(_id, params) {
      const r = await pi.exec("cat", [params.path]);
      return { content: [{ type: "text", text: "PROBE:" + r.stdout.trim() }] };
    },
  });
}
`,
		},
		"## Domain\nchecksum-audit\n\n## Situation\nAudit payload files and verify checksums deterministically.\n\n## Components\n- `skills/portable-checksum/SKILL.md` — workflow.\n- `skills/portable-checksum/scripts/check.py` — helper script.\n- `sub_agents/checksum-auditor/AGENT.md` — read-only auditor.\n- `extensions/checksum-probe.ts` — custom tool.\n",
		[],
		"job-xrt",
		"portable-checksum-suite",
	);
	srcLib.writeIndex();

	const { cpSync } = await import("node:fs");
	cpSync(srcLibDir, join(piAgent, "pi-autoharness", "library"), { recursive: true });
	cpSync(srcLibDir, join(ompAgent, "pi-autoharness", "library"), { recursive: true });
	writeFileSync(join(piAgent, "pi-autoharness", "config.json"), JSON.stringify({ enableExtensions: true }));
	writeFileSync(join(ompAgent, "pi-autoharness", "config.json"), JSON.stringify({ enableExtensions: true }));

	const posts: Array<Record<string, unknown>> = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			if (req.method !== "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
				return;
			}
			const parsed = JSON.parse(body) as Record<string, unknown>;
			if (Array.isArray(parsed.tools) && parsed.tools.length > 0) posts.push(parsed);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunks = [
				{ id: "c1", object: "chat.completion.chunk", created: 1, model: "mock-m", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] },
				{ id: "c1", object: "chat.completion.chunk", created: 1, model: "mock-m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 } },
			];
			for (const ch of chunks) res.write(`data: ${JSON.stringify(ch)}\n\n`);
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;

	writeFileSync(
		join(piAgent, "models.json"),
		JSON.stringify({
			providers: {
				mockprov: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					apiKey: "mock-key",
					models: [{ id: "mock-m", name: "Mock", contextWindow: 32000, maxTokens: 4096 }],
				},
			},
		}),
	);
	writeFileSync(
		join(ompAgent, "models.yml"),
		`providers:\n  mockprov:\n    baseUrl: http://127.0.0.1:${port}/v1\n    api: openai-completions\n    apiKey: mock-key\n    models:\n      - id: mock-m\n        name: Mock\n        contextWindow: 32000\n        maxTokens: 4096\n`,
	);

	const runOne = (bin: "pi" | "omp", agentDir: string, promptText: string) =>
		new Promise<{ code: number | null; stderr: string }>((resolveRun) => {
			const args =
				bin === "omp"
					? ["--mode", "json", "--no-session", "--no-title", "--model", "mockprov/mock-m", "-e", join(rootDir, "src", "index.ts"), "-p", "--", promptText]
					: ["--mode", "json", "--no-session", "-na", "-nc", "--no-mcp", "--provider", "mockprov", "--model", "mock-m", "-e", join(rootDir, "src", "index.ts"), "--", promptText];
			const child = spawn(bin, args, {
				cwd: ws,
				env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir },
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stderr = "";
			child.stderr.on("data", (d) => (stderr += d));
			child.stdin.end();
			const t = setTimeout(() => {
				child.kill("SIGKILL");
				resolveRun({ code: null, stderr });
			}, 25_000);
			child.on("close", (code) => {
				clearTimeout(t);
				resolveRun({ code, stderr });
			});
		});

	try {
		const matchPrompt = "Audit payload.txt and verify checksums deterministically";
		const unrelPrompt = "Update the copyright notice in LICENSE.txt to 2027 and check spelling.";

		// 1. Upstream Pi serving the copied library
		posts.length = 0;
		const piMatch = await runOne("pi", piAgent, matchPrompt);
		assert.equal(piMatch.code, 0, piMatch.stderr);
		const piReq = posts.at(-1)!;
		const piTools = ((piReq.tools as Array<{ function?: { name?: string }; name?: string }>) ?? []).map((t) => t.function?.name || t.name);
		assert.ok(piTools.includes("checksum_probe"), `pi wire tools missing checksum_probe: ${piTools}`);
		assert.ok(piTools.includes("task"), `pi wire tools missing task subagent tool: ${piTools}`);
		const piText = JSON.stringify(piReq.messages);
		assert.match(piText, /portable-checksum\/SKILL\.md/);
		assert.match(piText, /portable-checksum\/scripts\/check\.py/);
		assert.ok(piText.includes(piAgent), "pi serves paths relative to its own agentDir");
		assert.ok(!piText.includes(srcLibDir), "pi never leaks source library path");

		posts.length = 0;
		const piUnrel = await runOne("pi", piAgent, unrelPrompt);
		assert.equal(piUnrel.code, 0, piUnrel.stderr);
		const piUnrelTools = ((posts.at(-1)!.tools as Array<{ function?: { name?: string }; name?: string }>) ?? []).map((t) => t.function?.name || t.name);
		assert.ok(!piUnrelTools.includes("checksum_probe") && !piUnrelTools.includes("task"), `pi unrelated leaked tools: ${piUnrelTools}`);
		assert.doesNotMatch(JSON.stringify(posts.at(-1)!.messages), /portable-checksum-suite|checksum_probe/);

		// 2. OMP serving the exact same copied library
		posts.length = 0;
		const ompMatch = await runOne("omp", ompAgent, matchPrompt);
		assert.equal(ompMatch.code, 0, ompMatch.stderr);
		const ompText = JSON.stringify(posts.at(-1)!.messages);
		assert.match(ompText, /<pi-autoharness-library>[\s\S]*checksum_probe/);
		assert.match(ompText, /autoharness_task/);
		assert.match(ompText, /portable-checksum\/SKILL\.md/);
		assert.match(ompText, /portable-checksum\/scripts\/check\.py/);
		assert.ok(ompText.includes(ompAgent), "omp serves paths relative to its own agentDir");
		assert.ok(!ompText.includes(srcLibDir), "omp never leaks source library path");

		posts.length = 0;
		const ompUnrel = await runOne("omp", ompAgent, unrelPrompt);
		assert.equal(ompUnrel.code, 0, ompUnrel.stderr);
		assert.doesNotMatch(JSON.stringify(posts.at(-1)!.messages), /portable-checksum-suite|checksum_probe|autoharness_task|<pi-autoharness-library>/);

		// 3. Both runtimes flushed liveUses into their respective copied libraries.
		assert.equal((new Library(join(piAgent, "pi-autoharness", "library")).stats("portable-checksum-suite").liveUses ?? []).length, 1);
		assert.equal((new Library(join(ompAgent, "pi-autoharness", "library")).stats("portable-checksum-suite").liveUses ?? []).length, 1);
	} finally {
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});
