import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Normal rotation stays out of the warning stream; only a sign-in Joel must
// redo is shown, once, as an action line naming the label and the command.
const dir = mkdtempSync(join(tmpdir(), "multipass-quiet-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
process.env.MULTIPASS_TEST_AGENT_DIR = dir;
delete process.env.MULTI_SUB;
writeFileSync(join(dir, "multi-pass.json"), JSON.stringify({
	providerLabels: { anthropic: "dain" },
	subscriptions: [
		{ provider: "anthropic", index: 2, label: "elara" },
		{ provider: "anthropic", index: 3 },
		{ provider: "openai-codex", index: 2, label: "dain" },
	],
	disabledProviders: ["openai-codex"],
	pools: [
		{ name: "anthropic", baseProvider: "anthropic", members: ["anthropic", "anthropic-2", "anthropic-3"], enabled: true, cooldownMs: 0 },
		{ name: "codex", baseProvider: "openai-codex", members: ["openai-codex", "openai-codex-2"], enabled: true, cooldownMs: 0 },
	],
	chains: [{ name: "all", enabled: true, entries: [
		{ pool: "anthropic", model: "claude-opus-5", enabled: true },
		{ pool: "codex", model: "gpt-5.6-sol", enabled: true },
	] }],
}));
const oauth = (expires) => ({ type: "oauth", access: "a", refresh: "r", expires });
const writeAuth = () => writeFileSync(join(dir, "auth.json"), JSON.stringify({
	anthropic: oauth(1000), "anthropic-2": oauth(2000), "anthropic-3": oauth(3000),
	"openai-codex": oauth(4000), "openai-codex-2": oauth(5000),
}));
writeAuth();

const stub = (name) => fileURLToPath(new URL(`stubs/${name}.mjs`, import.meta.url));
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
	"@earendil-works/pi-coding-agent": stub("coding-agent"),
	"@earendil-works/pi-ai/compat": stub("pi-ai-failover"),
	"@earendil-works/pi-ai/providers/all": stub("pi-ai-failover"),
	"@earendil-works/pi-ai/oauth": stub("pi-ai-failover"),
	"@earendil-works/pi-ai": stub("pi-ai-failover"),
	"@earendil-works/pi-tui": stub("pi-tui"),
} });

async function session(startProvider = "anthropic", { noAuth = [] } = {}) {
	const { default: multiSub } = await jiti.import("../extensions/multi-sub.ts");
	const models = ["anthropic", "anthropic-2", "anthropic-3"].map((provider) => ({ provider, id: "claude-opus-5" }))
		.concat(["openai-codex", "openai-codex-2"].map((provider) => ({ provider, id: "gpt-5.6-sol" })));
	let current = models.find((m) => m.provider === startProvider);
	const handlers = new Map(), commands = new Map(), notices = [], statuses = [], selects = [];
	multiSub({
		on(type, handler) { handlers.set(type, [...handlers.get(type) ?? [], handler]); },
		registerCommand(name, options) { commands.set(name, options); }, registerProvider() {},
		getThinkingLevel: () => "medium", setThinkingLevel() {},
		async setModel(model) { current = model; return true; },
		sendUserMessage() {},
	});
	const ctx = {
		cwd: dir, hasUI: false, get model() { return current; },
		modelRegistry: {
			getAll: () => models,
			find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
			getProviderAuthStatus: (provider) => ({ configured: !noAuth.includes(provider), source: "stored" }),
			refresh() {},
		},
		ui: {
			notify: (message, level = "info") => notices.push({ message, level }),
			setStatus: (_, value) => statuses.push(value),
			select: async (title, items) => { selects.push({ title, items }); return undefined; },
		},
	};
	const emit = async (type, payload) => {
		for (const handler of handlers.get(type) ?? []) await handler({ type, ...payload }, ctx);
	};
	const fail = (errorMessage) => emit("agent_end", { messages: [{ role: "assistant", provider: current.provider,
		model: current.id, stopReason: "error", content: [], errorMessage }] });
	await emit("session_start", { reason: "startup" });
	return { ctx, emit, fail, notices, statuses, selects, commands, handlers, get current() { return current; } };
}

const loud = (notices) => notices.filter((n) => n.level === "warning" || n.level === "error");
const expired = (provider) =>
	`OAuth refresh failed for ${provider}: Anthropic token refresh request failed. status=400; body={"error": "invalid_grant", "error_description": "Refresh token expired"}`;

// 1. Base provider sign-in expired: one action line naming label and command.
{
	const s = await session("anthropic");
	await s.emit("before_agent_start", { prompt: "task one" });
	await s.fail(expired("anthropic"));
	assert.deepEqual(loud(s.notices).map((n) => n.message), [
		'Claude account "dain" (anthropic) sign-in expired: run /login, pick Anthropic',
	]);
	console.log("base sign-in expired: one action line");
}

// 2. A rate-limit cascade is quiet: no warnings, one status line naming why.
{
	writeAuth();
	rmSync(join(dir, "multi-pass-auth-state.json"), { force: true });
	rmSync(join(dir, "multi-pass-exhausted.json"), { force: true });
	const s = await session("anthropic");
	await s.emit("before_agent_start", { prompt: "task two" });
	for (let hop = 0; hop < 3; hop++) await s.fail("429 rate_limit_error: Rate limited");
	assert.equal(s.current.provider, "openai-codex-2");
	assert.deepEqual(loud(s.notices), []);
	assert.equal(s.statuses.at(-1), "switched to openai-codex-2 (anthropic, anthropic-2, anthropic-3 rate-limited)");
	console.log("rate-limit cascade: no warnings, one summary status");
}

// 3. Extra subscription: /subs login with its label; repeated failures and a
// restarted session do not repeat the line.
{
	writeAuth();
	rmSync(join(dir, "multi-pass-auth-state.json"), { force: true });
	rmSync(join(dir, "multi-pass-exhausted.json"), { force: true });
	const s = await session("anthropic-2");
	await s.emit("before_agent_start", { prompt: "task three" });
	await s.fail(expired("anthropic-2"));
	const again = await session("anthropic-2");
	await again.emit("before_agent_start", { prompt: "task three" });
	await again.fail(expired("anthropic-2"));
	assert.deepEqual([...loud(s.notices), ...loud(again.notices)].map((n) => n.message), [
		'Claude account "elara" (anthropic-2) sign-in expired: run /subs login, pick elara',
	]);
	const state = readFileSync(join(dir, "multi-pass-auth-state.json"), "utf-8");
	assert.match(state, /"anthropic-2"/);
	assert.doesNotMatch(state, /"access"|"refresh"/, "state never holds tokens");
	console.log("subscription sign-in expired: one action line across repeats and restarts");
}

// 4. /subs list never shows [logged in] for a rejected account, until the
// stored credential changes (new login or successful refresh).
{
	const s = await session("anthropic");
	await s.commands.get("subs").handler("list", s.ctx);
	const line = s.selects.at(-1).items.find((item) => item.startsWith("elara"));
	assert.match(line, /\[sign-in expired\]/, line);
	assert.doesNotMatch(line, /\[logged in\]/);
	const auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf-8"));
	auth["anthropic-2"] = oauth(9999);
	writeFileSync(join(dir, "auth.json"), JSON.stringify(auth));
	await s.commands.get("subs").handler("list", s.ctx);
	assert.match(s.selects.at(-1).items.find((item) => item.startsWith("elara")), /\[logged in\]/);
	console.log("/subs list: [sign-in expired] until the credential changes");
}

// 5. The raw OAuth refresh error (URL, body, stack) is collapsed to one line
// in the finalized message, still classified as a dead refresh token.
{
	const s = await session("anthropic");
	const raw = `${expired("anthropic")}\n    at refresh (file:///x/anthropic.js:10:5)\n    at async modify (file:///x/auth.js:3:1)`;
	let result;
	for (const handler of s.handlers.get("message_end") ?? []) {
		result = await handler({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: raw } }, s.ctx) ?? result;
	}
	assert.equal(result?.message?.errorMessage, "OAuth refresh failed for anthropic: refresh token expired (invalid_grant)");
	assert.equal(result.message.role, "assistant");
	console.log("raw OAuth refresh error collapsed to one line");
}
// 6. Exhausted: the one line names each reason Joel must fix, with its command;
// routine reasons (rate-limited, already attempted) stay out.
{
	writeAuth();
	rmSync(join(dir, "multi-pass-auth-state.json"), { force: true });
	rmSync(join(dir, "multi-pass-exhausted.json"), { force: true });
	const s = await session("anthropic", { noAuth: ["anthropic-3", "openai-codex-2"] });
	await s.emit("before_agent_start", { prompt: "task six" });
	await s.fail("429 rate_limit_error: Rate limited");
	await s.fail("429 rate_limit_error: Rate limited");
	assert.equal(s.current.provider, "anthropic-2");
	assert.deepEqual(loud(s.notices).map((n) => n.message), [
		"[pool:anthropic] Failover exhausted after anthropic-2: anthropic-3 not signed in (run /subs login, pick Anthropic (Claude Pro/Max) #3); openai-codex disabled (run /pool enable openai-codex); openai-codex-2 not signed in (run /subs login, pick dain)",
	]);
	console.log("exhausted: one line with each action-required reason and its command");
}

console.log("quiet output checks passed");
