import assert from "node:assert/strict";
import { test } from "node:test";
import { SCOPES } from "../src/engine.ts";

test("default propose scopes omit mech editor", () => {
	assert.deepEqual([...SCOPES], ["inv", "dom"]);
});
