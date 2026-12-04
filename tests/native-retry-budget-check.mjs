import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
function runTurn(scenario, maxRetries = 1) {
	const dir = mkdtempSync(join(tmpdir(), "multi-pass-retry-budget-"));
	try {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries, baseDelayMs: 1 } }));
		writeFileSync(join(dir, "multi-pass.json"), JSON.stringify({ pools: [{ name: "accounts", baseProvider: "alpha", enabled: true,
			members: ["alpha", "bravo", "charlie"], cooldownMs: 0 }] }));
		const run = spawnSync("pi", ["--offline", "--mode", "json", "-p", "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
			"-e", path("./stubs/native-retry-provider.ts"), "-e", path("../extensions/multi-sub.ts"), "--model", "alpha/fixture", scenario === "child-tool" ? "/child-turn" : "Answer once"], {
			cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, RETRY_SCENARIO: scenario }, encoding: "utf8", timeout: 15_000,
		});
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr);
		assert.doesNotMatch(run.stderr, /Extension error/);
		const events = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
		assert.deepEqual(events.filter(e => e.type === "extension_error"), []);
		const requests = readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		const retries = events.filter(e => e.type === "auto_retry_start").map(e => e.attempt);
		const answer = events.filter(e => e.type === "message_end" && e.message.stopReason === "stop").map(e => e.message.content[0].text);
		const effects = scenario === "child-tool" ? readFileSync(join(dir, "effects"), "utf8") : undefined;
		return { calls: requests.map(r => r.provider), retries, answer, events, effects, history: requests.at(-1).history };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const child = runTurn("child-tool");
assert.deepEqual(child.calls, ["alpha", "alpha", "bravo", "charlie"], `child tool turn; calls=${child.calls}`);
assert.deepEqual(child.answer, ["answer from charlie"]);
assert.equal(child.effects, "effect\n");
assert.deepEqual(child.history.map(m => m.role), ["user", "assistant", "toolResult"]);
assert.equal(child.history[0].content[0].text, "Do the work once");
assert.equal(child.history[1].content[0].id, "append-once");
assert.equal(child.history[2].toolCallId, "append-once");
assert.equal(child.history[2].content[0].text, "RESULT");
console.log(`child tool turn; calls=${child.calls}; one assignment, one effect, one paired result, one answer`);

const { calls, retries, answer, events } = runTurn("last-answers");
assert.deepEqual(retries, [1]);
assert.ok(events.some(e => e.type === "auto_retry_end" && !e.success));
assert.deepEqual(answer, ["answer from charlie"], `native retry exhausted; calls=${calls}; answers=${JSON.stringify(answer)}`);
assert.deepEqual(calls, ["alpha", "bravo", "charlie"]);
console.log(`native retry exhausted; calls=${calls}; answers=${JSON.stringify(answer)}`);

const native = runTurn("last-answers", 2);
assert.deepEqual(native.retries, [1, 2]);
assert.ok(native.events.some(e => e.type === "auto_retry_end" && e.success));
assert.deepEqual(native.calls, ["alpha", "bravo", "charlie"]);
assert.deepEqual(native.answer, ["answer from charlie"]);
console.log(`within native budget; calls=${native.calls}; one answer`);

const exhausted = runTurn("all-refuse");
assert.deepEqual(exhausted.calls, ["alpha", "bravo", "charlie"], `all accounts refused; calls=${exhausted.calls}`);
assert.deepEqual(exhausted.answer, []);
assert.ok(exhausted.events.some(e => e.type === "agent_settled"));
console.log(`all accounts refused; calls=${exhausted.calls}; settled without an answer`);
