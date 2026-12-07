import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Headless keep-alive: fixtures only, never the real auth.json or a real OAuth endpoint.
const script = fileURLToPath(new URL("../scripts/keepalive.mjs", import.meta.url));
const { runKeepalive, NoRefreshFlowError } = await import(script);
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-07T12:00:00Z");

function fixture(auth) {
	const dir = mkdtempSync(join(tmpdir(), "multipass-keepalive-"));
	process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "multi-pass.json"), JSON.stringify({
		providerLabels: { anthropic: "dain" },
		subscriptions: [{ provider: "anthropic", index: 2, label: "elara" }, { provider: "openai-codex", index: 2, label: "dain" }],
	}));
	writeFileSync(join(dir, "auth.json"), JSON.stringify(auth, null, 2));
	return dir;
}
const oauth = (refresh, expires) => ({ type: "oauth", access: `access-${refresh}`, refresh, expires });
const readAuth = (dir) => JSON.parse(readFileSync(join(dir, "auth.json"), "utf-8"));

// 1. Tracer: an idle account is refreshed under pi's auth.json lock and saved.
{
	const dir = fixture({ anthropic: oauth("secret-r1", NOW - HOUR), openrouter: { type: "api_key", key: "k" } });
	const calls = [];
	const lines = [];
	const code = await runKeepalive({
		agentDir: dir, now: () => NOW, out: (line) => lines.push(line),
		refresh: async (base, credential) => {
			calls.push(`${base}:${credential.refresh}`);
			return { ...credential, access: "access-secret-r2", refresh: "secret-r2", expires: NOW + 8 * HOUR };
		},
	});
	assert.deepEqual(calls, ["anthropic:secret-r1"], "only OAuth accounts, refreshed with the stored token");
	assert.equal(readAuth(dir).anthropic.refresh, "secret-r2");
	assert.equal(readAuth(dir).openrouter.key, "k", "other credentials untouched");
	assert.deepEqual(lines, ['ok       Claude account "dain" (anthropic): refreshed']);
	assert.equal(code, 0);
	console.log("tracer: idle account refreshed under the lock, saved, no token printed");

	// 2. Refreshed less than 20h ago: left alone.
	const again = [];
	const code2 = await runKeepalive({
		agentDir: dir, now: () => NOW + 19 * HOUR, out: (line) => again.push(line),
		refresh: async () => { throw new Error("must not refresh a fresh account"); },
	});
	assert.deepEqual(again, ['ok       Claude account "dain" (anthropic): refreshed 19h ago']);
	assert.equal(code2, 0);
	const later = [];
	await runKeepalive({
		agentDir: dir, now: () => NOW + 21 * HOUR, out: (line) => later.push(line),
		refresh: async (_base, credential) => ({ ...credential, refresh: "secret-r3", expires: NOW + 29 * HOUR }),
	});
	assert.deepEqual(later, ['ok       Claude account "dain" (anthropic): refreshed']);
	console.log("fresh account skipped; refreshed again after 20h");
}

// 3. A rejected refresh: the same action line as the extension, exit 1, and
// the state the extension reads for /subs list. Errors never print tokens.
{
	const dir = fixture({
		"anthropic-2": oauth("secret-dead", NOW),
		"openai-codex": oauth("secret-c1", NOW),
	});
	const lines = [];
	const code = await runKeepalive({
		agentDir: dir, now: () => NOW, out: (line) => lines.push(line),
		refresh: async (base, credential) => {
			if (base === "anthropic") throw new Error('Anthropic token refresh request failed. status=400; body={"error": "invalid_grant", "error_description": "Refresh token expired"}');
			throw new Error(`connect ETIMEDOUT while sending ${credential.refresh}`);
		},
	});
	assert.deepEqual(lines, [
		'expired  Claude account "elara" (anthropic-2) sign-in expired: run /subs login, pick elara',
		"error    ChatGPT account openai-codex: connect ETIMEDOUT while sending [redacted]",
	]);
	assert.equal(code, 1, "exit 1 when any account needs sign-in");
	const state = JSON.parse(readFileSync(join(dir, "multi-pass-auth-state.json"), "utf-8"));
	assert.equal(state.signInExpired["anthropic-2"].expires, NOW);
	assert.equal(readAuth(dir)["anthropic-2"].refresh, "secret-dead", "a failed refresh writes nothing");

	// 4. --notify sends each needs-sign-in line once per account and day.
	const sent = join(dir, "sent.log");
	const fake = join(dir, "telegram-axi");
	writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sent}'\n`);
	chmodSync(fake, 0o755);
	await runKeepalive({
		agentDir: dir, now: () => NOW, out: () => {}, notify: true, telegramAxi: fake, host: "omen.tail",
		refresh: async () => { throw new Error("must not retry a credential already rejected"); },
	});
	assert.equal(readFileSync(sent, "utf-8"),
		'send --key multipass-signin-omen-anthropic-2-2026-12-07 --message [omen] Claude account "elara" (anthropic-2) sign-in expired: run /subs login, pick elara\n');
	console.log("rejected refresh: action line, exit 1, persisted state, one keyed notify");
}

// 4b. A provider with no refresh flow (e.g. Google) is skipped, not an error.
{
	const dir = fixture({ "google-gemini-cli": oauth("secret-g1", NOW) });
	const lines = [];
	const code = await runKeepalive({
		agentDir: dir, now: () => NOW, out: (line) => lines.push(line),
		refresh: async (base) => { throw new NoRefreshFlowError(base); },
	});
	assert.deepEqual(lines, ["skip     Gemini account google-gemini-cli: skipped, no refresh flow"]);
	assert.equal(code, 0, "a provider pi cannot refresh is not a failure");
	console.log("no refresh flow: skipped, exit 0");
}

// 5. Concurrency: two keep-alive processes and pi's own refresh path race on one
// auth.json. The provider rotates the refresh token and rejects reuse, so a
// lost rotated token would surface as invalid_grant or a stale saved token.
{
	const dir = fixture({ anthropic: oauth("secret-t0", NOW - HOUR) });
	// The fake provider consumes a refresh token atomically (rename), so a
	// second use of the same token fails like the real invalid_grant.
	const tokens = join(dir, "tokens"), used = join(dir, "used");
	mkdirSync(tokens); mkdirSync(used);
	writeFileSync(join(tokens, "secret-t0"), "");
	const refresher = join(dir, "refresher.mjs");
	writeFileSync(refresher, `
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export async function refresh(base, credential) {
	try {
		renameSync(join(${JSON.stringify(tokens)}, credential.refresh), join(${JSON.stringify(used)}, credential.refresh));
	} catch {
		throw new Error('status=400; body={"error":"invalid_grant","error_description":"Refresh token reused"}');
	}
	await new Promise((resolve) => setTimeout(resolve, 150));
	const next = "secret-t" + process.pid + "-" + Date.now();
	writeFileSync(join(${JSON.stringify(tokens)}, next), "");
	return { ...credential, access: "access-" + next, refresh: next, expires: Date.now() + 8 * 3600000 };
}`);
	const run = () => new Promise((resolve) => {
		const child = spawn(process.execPath, [script, "--max-age-hours", "0"], {
			env: { ...process.env, PI_CODING_AGENT_DIR: dir, MULTIPASS_KEEPALIVE_REFRESHER: refresher },
		});
		let output = "";
		child.stdout.on("data", (chunk) => { output += chunk; });
		child.stderr.on("data", (chunk) => { output += chunk; });
		child.on("close", (code) => resolve({ code, output }));
	});
	// pi's runtime refreshes through AuthStorage.modify (pi-ai refreshStoredOAuthCredential).
	const piSide = join(dir, "pi-side.mjs");
	writeFileSync(piSide, `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { findPiPackageDir } from ${JSON.stringify(script)};
import { refresh } from ${JSON.stringify(refresher)};
const { AuthStorage } = await import(pathToFileURL(join(findPiPackageDir(), "dist/core/auth-storage.js")).href);
await AuthStorage.create(${JSON.stringify(join(dir, "auth.json"))}).modify("anthropic", (current) => refresh("anthropic", current));
console.log("pi-side refreshed");`);
	const runPi = () => new Promise((resolve) => {
		const child = spawn(process.execPath, [piSide]);
		let output = "";
		child.stdout.on("data", (chunk) => { output += chunk; });
		child.stderr.on("data", (chunk) => { output += chunk; });
		child.on("close", (code) => resolve({ code, output }));
	});
	const results = await Promise.all([run(), runPi(), run()]);
	for (const result of results) assert.equal(result.code, 0, result.output);
	const saved = readAuth(dir).anthropic.refresh;
	assert.deepEqual(readdirSync(tokens), [saved], "auth.json holds the provider's only live refresh token");
	assert.ok(results.every((r) => !/secret-/.test(r.output)), "no token printed");
	console.log(`concurrent refresh under the lock: live token saved after ${readdirSync(used).length} rotations`);
}

console.log("keepalive checks passed");
