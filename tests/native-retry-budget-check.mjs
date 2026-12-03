import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
function runTurn(scenario) {
	const dir = mkdtempSync(join(tmpdir(), "multi-pass-retry-budget-"));
	try {
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }));
	writeFileSync(join(dir, "multi-pass.json"), JSON.stringify({ pools: [{ name: "accounts", baseProvider: "alpha", enabled: true,
		members: ["alpha", "bravo", "charlie"], cooldownMs: 0 }] }));
	const run = spawnSync("pi", ["--offline", "--mode", "json", "-p", "--no-session", "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
		"-e", path("./stubs/native-retry-provider.ts"), "-e", path("../extensions/multi-sub.ts"), "--model", "alpha/fixture", "Answer once"], {
		cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, RETRY_SCENARIO: scenario }, encoding: "utf8", timeout: 15_000,
	});
	assert.ifError(run.error);
	const events = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
	assert.deepEqual(events.filter(e => e.type === "extension_error"), [], run.stderr);
	const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).provider);
	const retries = events.filter(e => e.type === "auto_retry_start").map(e => e.attempt);
	const answer = events.filter(e => e.type === "message_end" && e.message.stopReason === "stop").map(e => e.message.content[0].text);
	return { calls, retries, answer, events, status: run.status };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const { calls, retries, answer, events, status } = runTurn("last-answers");
assert.deepEqual(retries, [1]);
assert.ok(events.some(e => e.type === "auto_retry_end" && !e.success));
assert.deepEqual(answer, ["answer from charlie"], `native retry exhausted; calls=${calls}; answers=${JSON.stringify(answer)}`);
assert.deepEqual(calls, ["alpha", "bravo", "charlie"]);
assert.equal(status, 0);
console.log(`native retry exhausted; calls=${calls}; answers=${JSON.stringify(answer)}`);

const exhausted = runTurn("all-refuse");
assert.deepEqual(exhausted.calls, ["alpha", "bravo", "charlie"], `all accounts refused; calls=${exhausted.calls}`);
assert.deepEqual(exhausted.answer, []);
assert.ok(exhausted.events.some(e => e.type === "agent_settled"));
console.log(`all accounts refused; calls=${exhausted.calls}; settled without an answer`);
