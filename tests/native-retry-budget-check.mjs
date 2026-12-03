import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "multi-pass-retry-budget-"));
try {
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }));
	writeFileSync(join(dir, "multi-pass.json"), JSON.stringify({ pools: [{ name: "accounts", baseProvider: "alpha", enabled: true,
		members: ["alpha", "bravo", "charlie"], cooldownMs: 0 }] }));
	const run = spawnSync("pi", ["--offline", "--mode", "json", "-p", "--no-session", "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
		"-e", path("./stubs/native-retry-provider.ts"), "-e", path("../extensions/multi-sub.ts"), "--model", "alpha/fixture", "Answer once"], {
		cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir }, encoding: "utf8", timeout: 15_000,
	});
	assert.ifError(run.error);
	const events = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
	assert.deepEqual(events.filter(e => e.type === "extension_error"), [], run.stderr);
	const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).provider);
	const retries = events.filter(e => e.type === "auto_retry_start").map(e => e.attempt);
	assert.deepEqual(retries, [1]);
	assert.ok(events.some(e => e.type === "auto_retry_end" && !e.success));
	const answer = events.filter(e => e.type === "message_end" && e.message.stopReason === "stop").map(e => e.message.content[0].text);
	assert.deepEqual(answer, ["answer from charlie"], `native retry exhausted; calls=${calls}; answers=${JSON.stringify(answer)}`);
	assert.deepEqual(calls, ["alpha", "bravo", "charlie"]);
	assert.equal(run.status, 0, run.stderr);
	console.log(`native retry exhausted; calls=${calls}; answers=${JSON.stringify(answer)}`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
