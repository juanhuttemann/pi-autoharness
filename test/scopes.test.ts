import assert from "node:assert/strict";
import { test } from "node:test";
import { SCOPES } from "../src/engine.ts";

test("default propose scopes use dual invariant and domain editors (Harness² §2.2)", () => {
	assert.deepEqual([...SCOPES], ["inv", "dom"]);
});
