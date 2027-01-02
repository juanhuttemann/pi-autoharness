/**
 * Built-in Pi SDK subagent runner extension (Harness² component C5: `sub_agents/<name>/AGENT.md`).
 *
 * Mounted automatically into an agent dir whenever an overlay defines one or more
 * `sub_agents/<name>/AGENT.md` files. Runs each delegated subagent in its own in-memory
 * `AgentSession` with bounded read-only workspace tools and returns only its final text
 * (big-in / small-out context isolation), inheriting `PI_CODING_AGENT_DIR` so all model
 * calls still route through pi-autoharness's Limiter proxy and bubblewrap sandbox.
 */
export const SUBAGENT_RUNNER_FILE = "extensions/zz-autoharness-subagents.ts";

export const SUBAGENT_RUNNER_EXTENSION = `import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface SubagentDef {
	name: string;
	description: string;
	body: string;
}

function loadSubagents(agentDir: string): Map<string, SubagentDef> {
	const out = new Map<string, SubagentDef>();
	const root = join(agentDir, "sub_agents");
	if (!existsSync(root)) return out;
	for (const name of readdirSync(root).sort()) {
		const p = join(root, name, "AGENT.md");
		if (!existsSync(p)) continue;
		const text = readFileSync(p, "utf8");
		const fm = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?([\\s\\S]*)$/.exec(text);
		if (!fm) continue;
		const desc = /^description:\\s*(.+)$/m.exec(fm[1])?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
		const body = fm[2].trim();
		if (body) out.set(name, { name, description: desc, body });
	}
	return out;
}

export default function (pi: ExtensionAPI) {
	const agentDir = dirname(dirname(fileURLToPath(import.meta.url)));
	const defs = loadSubagents(agentDir);
	if (!defs.size) return;

	const catalog = [...defs.values()].map((d) => \`- \${d.name}: \${d.description || "specialized read-only subagent"}\`).join("\\n");

	const existingTools = new Set(
		((pi.getAllTools?.() ?? []) as Array<{ name?: string }>).map((t) => t.name).filter((n): n is string => Boolean(n)),
	);
	const toolName = existingTools.has("task") ? "autoharness_task" : "task";

	pi.registerTool({
		name: toolName,
		label: "Delegate Subagent Task",
		description: \`Delegate a bounded read-only sub-task to a named subagent running in its own context window. Available subagents:\\n\${catalog}\`,
		parameters: Type.Object({
			agent: Type.String({ description: \`Subagent name: \${[...defs.keys()].join(", ")}\` }),
			prompt: Type.String({ description: "Specific question or audit task for the subagent to answer from the workspace" }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const def = defs.get(params.agent);
			if (!def) {
				throw new Error(\`Unknown subagent "\${params.agent}". Available: \${[...defs.keys()].join(", ")}\`);
			}
			const resourceLoader = new DefaultResourceLoader({
				cwd: ctx.cwd,
				agentDir,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			});
			await resourceLoader.reload();
			const { session } = await createAgentSession({
				cwd: ctx.cwd,
				agentDir,
				...(ctx.model ? { model: ctx.model } : {}),
				tools: ["read", "grep", "find", "ls"],
				resourceLoader,
				sessionManager: SessionManager.inMemory(ctx.cwd),
			});
			const onAbort = () => void session.abort();
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const fullPrompt = \`# Subagent Role (\${def.name})\\n\${def.body}\\n\\n# Task\\n\${params.prompt}\\n\\nReturn only a concise, factual result with exact file paths/lines when relevant.\`;
				await session.prompt(fullPrompt);
				const text = session.getLastAssistantText() || "(subagent returned no text)";
				return { content: [{ type: "text", text }], details: { agent: def.name } };
			} finally {
				signal?.removeEventListener("abort", onAbort);
				session.dispose();
			}
		},
	});
}
`;
