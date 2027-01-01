import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { LEGACY_BEGIN, LEGACY_END, liveBlock, stripOwned } from "../src/agentdir.ts";
import { migrateLegacyStateDir, paths } from "../src/config.ts";
import { readSession } from "../src/tasks.ts";

// Pi's "Extension Updates" notice reads the installed package's
// CHANGELOG.md and shows sections whose `## [x.y.z]` heading is newer
// than the version it last recorded. Pi does not export its parser, so
// this checks the heading pattern used by Pi's utils/changelog.js.
const rootUrl = new URL("../", import.meta.url);
const rootDir = fileURLToPath(rootUrl);
const pkg = JSON.parse(readFileSync(new URL("package.json", rootUrl), "utf8"));
const versionHeading = /^##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/;

const HOST_PACKAGES = [
	"@earendil-works/pi-ai",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"typebox",
];

test("the published package includes its runtime files and changelog", () => {
	const files: string[] = pkg.files ?? [];
	for (const req of ["CHANGELOG.md", "README.md", "LICENSE"]) {
		assert.ok(files.includes(req), `files missing ${req}: ${files.join(", ")}`);
	}
	assert.ok(files.some((f) => f === "src" || f === "src/"), `files missing src/: ${files.join(", ")}`);
	assert.ok(files.some((f) => f === "prompts" || f === "prompts/"), `files missing prompts/: ${files.join(", ")}`);
});

test("the changelog's newest section matches package.json version in a heading Pi parses", () => {
	const changelog = readFileSync(new URL("CHANGELOG.md", rootUrl), "utf8");
	const first = changelog.split("\n").find((line) => versionHeading.test(line));
	assert.ok(first, "no `## [x.y.z]` heading in CHANGELOG.md");
	const [, major, minor, patch] = first.match(versionHeading) ?? [];
	assert.equal(`${major}.${minor}.${patch}`, pkg.version, `newest heading: ${first}`);
});

test("package metadata is ready for npm and the Pi package gallery", () => {
	assert.ok((pkg.keywords ?? []).includes("pi-package"), "keywords must include pi-package");
	assert.ok(pkg.license, "license is required");
	assert.ok(pkg.repository?.url, "repository.url is required");
	assert.ok(pkg.engines?.node, "engines.node is required");
	assert.ok(Array.isArray(pkg.pi?.extensions) && pkg.pi.extensions.length > 0, "pi.extensions is required");
	for (const ext of pkg.pi.extensions) {
		assert.ok(existsSync(resolve(rootDir, ext)), `missing extension entry: ${ext}`);
	}
});

test("host-provided Pi packages are peerDependencies, never dependencies", () => {
	const deps = Object.keys(pkg.dependencies ?? {});
	for (const host of HOST_PACKAGES) {
		assert.ok(!deps.includes(host), `host package ${host} must not be in dependencies`);
	}

	const srcDir = join(rootDir, "src");
	const importedHosts = new Set<string>();
	for (const file of readdirSync(srcDir).filter((f) => f.endsWith(".ts"))) {
		const text = readFileSync(join(srcDir, file), "utf8");
		for (const m of text.matchAll(/from\s+["']([^"']+)["']/g)) {
			const spec = m[1];
			for (const host of HOST_PACKAGES) {
				if (spec === host || spec.startsWith(`${host}/`)) importedHosts.add(host);
			}
		}
	}

	for (const host of importedHosts) {
		assert.equal(pkg.peerDependencies?.[host], "*", `src/ imports ${host}; declare it in peerDependencies as "*"`);
	}
});

test("Pi's package manager resolves only the extension and does not expose internal prompts", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-autoharness-pkg-"));
	try {
		const pm = new DefaultPackageManager({
			cwd: tmp,
			agentDir: join(tmp, "agent"),
			settingsManager: SettingsManager.inMemory(),
		});
		const res = await pm.resolveExtensionSources([rootDir]);
		assert.deepEqual(
			res.extensions.map((e) => resolve(e.path)),
			[resolve(rootDir, "src/index.ts")],
		);
		assert.equal(resolve(res.extensions[0].metadata.changelogPath ?? ""), resolve(rootDir, "CHANGELOG.md"));
		assert.deepEqual(res.prompts, [], "internal prompts/ files must not be exposed as Pi slash commands");
		assert.deepEqual(res.skills, []);
		assert.deepEqual(res.themes, []);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("legacy pi-autotune state, markers, and injected session entries remain compatible", () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-autoharness-compat-"));
	try {
		const agentDir = join(tmp, "agent");
		const legacyDir = join(agentDir, "pi-autotune");
		mkdirSync(join(legacyDir, "library", "demo"), { recursive: true });
		writeFileSync(join(legacyDir, "config.json"), JSON.stringify({ worker: "mock/worker" }));
		writeFileSync(join(legacyDir, "library", "demo", "EXPERIENCE.md"), "# Demo\n");

		const p = paths(agentDir);
		assert.equal(migrateLegacyStateDir(p), true);
		assert.ok(existsSync(join(p.state, "config.json")));
		assert.ok(existsSync(join(p.state, "library", "demo", "EXPERIENCE.md")));
		// Idempotent: second call does not overwrite existing pi-autoharness state.
		writeFileSync(join(p.state, "config.json"), JSON.stringify({ worker: "new/worker" }));
		assert.equal(migrateLegacyStateDir(p), false);
		assert.match(readFileSync(join(p.state, "config.json"), "utf8"), /new\/worker/);

		// Legacy APPEND_SYSTEM.md markers are still read and stripped cleanly.
		const ap = join(agentDir, "APPEND_SYSTEM.md");
		writeFileSync(ap, `Keep me\n\n${LEGACY_BEGIN}\nOld rule\n${LEGACY_END}\n`);
		assert.equal(liveBlock(agentDir), "Old rule");
		stripOwned(agentDir, { "APPEND_SYSTEM.md": "Old rule" });
		assert.equal(readFileSync(ap, "utf8").trim(), "Keep me");

		// Legacy pi-autotune-injected session entries are still recognized on replay.
		const sess = join(tmp, "session.jsonl");
		writeFileSync(
			sess,
			[
				JSON.stringify({ type: "session", id: "s1", cwd: tmp }),
				JSON.stringify({ type: "custom", id: "c1", parentId: null, customType: "pi-autotune-injected", data: { entries: ["old-lesson"] } }),
				JSON.stringify({ type: "message", id: "m1", parentId: "c1", message: { role: "user", content: "fix bug" } }),
			].join("\n") + "\n",
		);
		const parsed = readSession(sess);
		assert.deepEqual(parsed.injectedEntries, ["old-lesson"]);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
