import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runPi } from "../src/pi.ts";
import { loadFolderTasks } from "../src/tasks.ts";
import { rmrf } from "../src/util.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => mkdtempSync(join(tmpdir(), "pi-h2-m8-"));

test("M8.1: multi-turn folder benchmark b40 loads ordered turns, session.jsonl original trajectory, and clean hiddenMarkers", () => {
	const [t] = loadFolderTasks([join(REPO, "review", "bench", "b40-multiturn-api-evolution")]);
	assert.equal(t.id, "b40-multiturn-api-evolution");
	assert.equal(t.suite, "hard");
	assert.equal(t.turns?.length, 3);
	assert.match(t.turns![0], /Turn 1:/);
	assert.match(t.turns![1], /Turn 2:/);
	assert.match(t.turns![2], /Turn 3:/);
	assert.ok(t.original && t.original.includes("Turn 3:"), "session.jsonl trajectory mounted as original");
	assert.equal(t.hiddenMarkers.includes("session.jsonl"), false, "session.jsonl input is not a hidden grader marker");
	assert.ok(t.check, "grader is attached");
});

test("M8.2: runPi RPC replays multi-turn prompts sequentially and supports forkSession branching without touching original session", async () => {
	const root = tmp();
	const agentDir = join(root, "agent");
	const ws = join(root, "ws");
	const fakePi = join(root, "fake-rpc-fork.mjs");
	const logMulti = join(root, "multi.log");
	const logFork = join(root, "fork.log");
	const origSession = join(root, "orig-session.jsonl");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(ws, { recursive: true });
	const origContent = '{"type":"session","id":"s1","cwd":"/ws"}\n{"type":"message","id":"e1","message":{"role":"user","content":[{"type":"text","text":"T1"}]}}\n{"type":"message","id":"e2","message":{"role":"user","content":[{"type":"text","text":"T2"}]}}\n';
	writeFileSync(origSession, origContent);

	writeFileSync(
		fakePi,
		`import { appendFileSync } from "node:fs";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const argv = process.argv.slice(2);
const hasSession = argv.includes("--session");
const logPath = hasSession ? ${JSON.stringify(logFork)} : ${JSON.stringify(logMulti)};
if (hasSession) {
  appendFileSync(logPath, "ARGS:" + argv[argv.indexOf("--session") + 1] + "\\n");
}
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "get_fork_messages") {
      appendFileSync(logPath, "GET_FORK\\n");
      out({ id: cmd.id, type: "response", command: "get_fork_messages", success: true, data: { messages: [{ entryId: "e1", text: "T1" }, { entryId: "e2", text: "T2" }, { entryId: "e3", text: "T3" }] } });
    } else if (cmd.type === "fork") {
      appendFileSync(logPath, "FORK:" + cmd.entryId + "\\n");
      out({ id: cmd.id, type: "response", command: "fork", success: true, data: { text: "T2", cancelled: false } });
    } else if (cmd.type === "prompt") {
      appendFileSync(logPath, "PROMPT:" + cmd.message + "\\n");
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok:" + cmd.message }], usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0 } } } });
      out({ type: "agent_settled" });
    }
  }
});
`,
	);

	try {
		// 1. Standard 3-turn RPC replay
		const r1 = await runPi({
			agentDir,
			cwd: ws,
			prompt: "fallback",
			turns: ["Turn A", "Turn B", "Turn C"],
			model: "fake/m",
			eventsPath: join(root, "ev1.jsonl"),
			timeoutSec: 30,
			command: [process.execPath, fakePi],
		});
		assert.equal(r1.rc, 0);
		assert.deepEqual(readFileSync(logMulti, "utf8").trim().split("\n"), [
			"PROMPT:Turn A",
			"PROMPT:Turn B",
			"PROMPT:Turn C",
		]);

		// 2. Fork from turn 2: copies origSession, sends get_fork_messages -> fork(e2) -> replays only Turn B & Turn C
		const r2 = await runPi({
			agentDir,
			cwd: ws,
			prompt: "fallback",
			turns: ["Turn A", "Turn B", "Turn C"],
			forkSession: { sessionFile: origSession, fromTurn: 2 },
			model: "fake/m",
			eventsPath: join(root, "ev2.jsonl"),
			timeoutSec: 30,
			command: [process.execPath, fakePi],
		});
		assert.equal(r2.rc, 0);
		const lines = readFileSync(logFork, "utf8").trim().split("\n");
		assert.ok(lines[0].startsWith("ARGS:") && !lines[0].includes(origSession), "fork must run on a scratch copy, never origSession");
		assert.deepEqual(lines.slice(1), ["GET_FORK", "FORK:e2", "PROMPT:Turn B", "PROMPT:Turn C"]);
		assert.equal(readFileSync(origSession, "utf8"), origContent, "original session file remains untouched");
		assert.equal(existsSync(lines[0].slice(5)), false, "fork scratch copy cleaned up after run");
	} finally {
		rmrf(root);
	}
});
