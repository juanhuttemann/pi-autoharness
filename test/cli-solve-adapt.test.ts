import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseSolveArgs } from "../src/args.ts";
import { captureStart } from "../src/snapshot.ts";
import { applyWorkspaceChanges, promptTask } from "../src/tasks.ts";
import { rmrf } from "../src/util.ts";

test("parseSolveArgs keeps end-user CLI minimal (--deep only on /solve, zero flags on /adapt)", () => {
	const a = parseSolveArgs("Fix the race condition in scheduler.go");
	assert.equal(a.deep, undefined);
	assert.equal(a.prompt, "Fix the race condition in scheduler.go");

	const deep = parseSolveArgs("--deep Fix the race condition in scheduler.go");
	assert.equal(deep.deep, true);
	assert.equal(deep.prompt, "Fix the race condition in scheduler.go");

	const b = parseSolveArgs("--help");
	assert.equal(b.help, true);

	const c = parseSolveArgs("-- --deep is literal text");
	assert.equal(c.deep, undefined);
	assert.equal(c.prompt, "--deep is literal text");

	assert.throws(() => parseSolveArgs("--k 2 fix bug"));
	assert.throws(() => parseSolveArgs("--deep fix bug", { allowDeep: false }));
});

test("promptTask snapshots workspace and applyWorkspaceChanges copies only non-heavy diffs", async () => {
	const root = join(tmpdir(), `pi-solve-cli-${Date.now()}`);
	const userDir = join(root, "proj");
	const workDir = join(root, "work");
	const baseCopy = join(root, "base");
	const finalCopy = join(root, "final");
	mkdirSync(join(userDir, "src"), { recursive: true });
	mkdirSync(join(userDir, "node_modules", "pkg"), { recursive: true });
	writeFileSync(join(userDir, "src", "app.py"), "v = 1\n");
	writeFileSync(join(userDir, "old.txt"), "remove me\n");
	writeFileSync(join(userDir, "node_modules", "pkg", "index.js"), "keep me\n");

	try {
		const snap = await captureStart(workDir, "solve-1", userDir, { timeoutMs: 10_000 });
		assert.ok(snap, "snapshot should succeed");
		const task = promptTask("solve-1", "Update app.py to v = 2", snap, workDir);
		await task.prepareWorkspace(baseCopy);
		await task.prepareWorkspace(finalCopy);

		// Simulate winning run edits: modify src/app.py, add src/new.py, delete old.txt
		writeFileSync(join(finalCopy, "src", "app.py"), "v = 2\n");
		writeFileSync(join(finalCopy, "src", "new.py"), "x = 42\n");
		rmrf(join(finalCopy, "old.txt"));

		const diff = await task.deliverable(finalCopy);
		assert.match(diff, /\+v = 2/);
		assert.match(diff, /new\.py/);

		const applied = applyWorkspaceChanges(baseCopy, finalCopy, userDir);
		assert.deepEqual(applied.added, ["src/new.py"]);
		assert.deepEqual(applied.modified, ["src/app.py"]);
		assert.deepEqual(applied.removed, ["old.txt"]);
		assert.equal(readFileSync(join(userDir, "src", "app.py"), "utf8"), "v = 2\n");
		assert.equal(readFileSync(join(userDir, "src", "new.py"), "utf8"), "x = 42\n");
		assert.equal(existsSync(join(userDir, "old.txt")), false);
		// Heavy dir in userDir must stay untouched!
		assert.equal(readFileSync(join(userDir, "node_modules", "pkg", "index.js"), "utf8"), "keep me\n");
	} finally {
		rmrf(root);
	}
});
