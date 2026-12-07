import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// /subs login (AuthCompat.set) and logout write auth.json under pi's own lock,
// so a keep-alive or pi refresh rotating another account is never overwritten.
const dir = mkdtempSync(join(tmpdir(), "multipass-auth-lock-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
process.env.MULTIPASS_TEST_AGENT_DIR = dir;
const authPath = join(dir, "auth.json");
writeFileSync(authPath, JSON.stringify({
	anthropic: { type: "oauth", access: "a0", refresh: "secret-old", expires: 1 },
	"anthropic-3": { type: "oauth", access: "a3", refresh: "r3", expires: 3 },
}, null, 2));

const stub = (name) => fileURLToPath(new URL(`stubs/${name}.mjs`, import.meta.url));
const jiti = createJiti(import.meta.url, { alias: {
	"@earendil-works/pi-coding-agent": stub("coding-agent"),
	"@earendil-works/pi-ai/compat": stub("pi-ai"),
	"@earendil-works/pi-ai/providers/all": stub("pi-ai"),
	"@earendil-works/pi-ai/oauth": stub("pi-ai"),
	"@earendil-works/pi-ai": stub("pi-ai"),
	"@earendil-works/pi-tui": stub("pi-tui"),
} });
const { __testHooks } = await jiti.import("../extensions/multi-sub.ts");
const auth = __testHooks.createAuthCompat({ getProviderAuthStatus: () => ({ configured: true }), refresh() {} });

const { findPiPackageDir } = await import(new URL("../scripts/keepalive.mjs", import.meta.url).href);
const { FileAuthStorageBackend } = await import(pathToFileURL(join(findPiPackageDir(), "dist/core/auth-storage.js")).href);
const backend = new FileAuthStorageBackend(authPath);

// A refresh holds the lock, rotates anthropic, and writes when done.
let rotating;
const locked = new Promise((resolve) => {
	rotating = backend.withLockAsync(async (content) => {
		resolve();
		const data = JSON.parse(content);
		await new Promise((r) => setTimeout(r, 300));
		data.anthropic = { ...data.anthropic, refresh: "secret-rotated", expires: 2 };
		return { result: undefined, next: JSON.stringify(data, null, 2) };
	});
});
await locked;
// Meanwhile /subs login saves anthropic-2 and /subs logout removes anthropic-3.
await Promise.all([
	rotating,
	auth.set("anthropic-2", { type: "oauth", access: "a2", refresh: "r2", expires: 5 }),
	auth.logout("anthropic-3"),
]);

const saved = JSON.parse(readFileSync(authPath, "utf-8"));
assert.equal(saved.anthropic.refresh, "secret-rotated", "the rotated token survives a concurrent /subs login");
assert.equal(saved["anthropic-2"]?.refresh, "r2", "the new login survives the concurrent rotation");
assert.equal("anthropic-3" in saved, false, "the logout survives the concurrent rotation");
console.log("auth-lock checks passed");
