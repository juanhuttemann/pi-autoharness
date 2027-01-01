import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULTS, type Paths } from "../src/config.ts";
import { EDITOR_MAX_TOKENS, EDITOR_MAX_TURNS, Job } from "../src/engine.ts";
import { Limiter } from "../src/proxy.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-pi.mjs");

test("per-editor turn and token bounds are finite and piContext is skipped without extensions", async () => {
	assert.ok(EDITOR_MAX_TURNS > 0 && EDITOR_MAX_TURNS <= 20);
	assert.ok(EDITOR_MAX_TOKENS > 0 && EDITOR_MAX_TOKENS <= 1_500_000);
	const agent = mkdtempSync(join(tmpdir(), "pi-autoharness-edbud-"));
	writeFileSync(join(agent, "settings.json"), "{}");
	const paths: Paths = { agentDir: agent, state: join(agent, "pi-autoharness"), work: mkdtempSync(join(tmpdir(), "pi-autoharness-edbudw-")) };
	const limiter = new Limiter(() => 1);
	await limiter.start();
	let sawPiDir = false;
	const job = new Job("edbud", {
		paths,
		config: { ...DEFAULTS, concurrency: { fake: 1 }, sandbox: false, piCommand: [process.execPath, FAKE] },
		worker: "fake/worker",
		improver: "fake/improver",
		limiter,
		routes: [],
		owned: {},
		log: () => {},
		signal: new AbortController().signal,
	});
	await job.init();
	try {
		await job.editor(
			"test",
			"no-ext",
			"INVARIANT editor",
			async (ctx) => {
				mkdirSync(join(ctx, "harness"), { recursive: true });
				sawPiDir = existsSync(join(ctx, "pi"));
			},
			{},
			[],
		);
		assert.equal(sawPiDir, false);
	} finally {
		await limiter.stop();
	}
});
