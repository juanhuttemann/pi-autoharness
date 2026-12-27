import assert from "node:assert/strict";
import { test } from "node:test";
import { SCOPES } from "../src/engine.ts";

test("default propose scopes use a single unified editor", () => {
	assert.deepEqual([...SCOPES], ["inv"]);
});
