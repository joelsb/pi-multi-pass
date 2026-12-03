// Every account switch must go through setModelKeepThinking, which restores the
// session's thinking level. A direct pi.setModel( elsewhere resets it to the default.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const code = readFileSync(join(here, "..", "extensions", "multi-sub.ts"), "utf8");

// Matches pi.setModel( and this.pi.setModel(
const calls = code.match(/\bpi\.setModel\(/g) ?? [];
assert.equal(
	calls.length,
	1,
	`found ${calls.length} pi.setModel( calls in extensions/multi-sub.ts; only the one inside setModelKeepThinking is allowed - call setModelKeepThinking instead`,
);

const helper = code.match(/async function setModelKeepThinking\([\s\S]*?\n\}/);
assert.ok(helper, "setModelKeepThinking not found in extensions/multi-sub.ts");
assert.match(helper[0], /\bpi\.setModel\(/, "the one pi.setModel( call must be inside setModelKeepThinking");

console.log("set-model guard check passed");
