/**
 * A provider can reject an OAuth access token that auth.json still dates as
 * valid: the account was signed out elsewhere or the provider revoked the
 * session. pi refreshes only on its local expiry, so without help the account
 * stays dead until that date. On such a rejection multi-pass marks the stored
 * token expired, under pi's auth.json lock, and replays the turn once on the
 * same account, so pi's own refresh runs with the stored refresh token. A
 * second rejection in the same turn rotates as usual.
 *
 *   node tests/rejected-token-refresh-check.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const here = new URL(".", import.meta.url).pathname;
const extPath = join(here, "..", "extensions", "multi-sub.ts");
const agentDir = mkdtempSync(join(tmpdir(), "multipass-rejected-token-"));
const originalPrompt = "map the bounce classification pipeline and write docs/bounces.md";

writeFileSync(join(agentDir, "multi-pass.json"), JSON.stringify({
	subscriptions: [{ provider: "anthropic", index: 2 }],
	pools: [
		{ name: "anthropic", baseProvider: "anthropic", members: ["anthropic", "anthropic-2"], enabled: true },
		{ name: "codex", baseProvider: "openai-codex", members: ["openai-codex"], enabled: true },
	],
	chains: [{
		name: "all",
		enabled: true,
		entries: [
			{ pool: "anthropic", model: "claude-opus-5", enabled: true },
			{ pool: "codex", model: "gpt-5.6-sol", enabled: true },
		],
	}],
	presets: [],
}, null, 2));
const inFiveDays = Date.now() + 5 * 86_400_000;
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
	anthropic: { type: "oauth", access: "fake-anthropic", refresh: "fake-refresh", expires: inFiveDays },
	"anthropic-2": { type: "oauth", access: "fake-anthropic-2", refresh: "fake-refresh-2", expires: inFiveDays },
	"openai-codex": { type: "oauth", access: "fake-codex", refresh: "fake-refresh-3", expires: inFiveDays },
}, null, 2));

process.env.MULTIPASS_TEST_AGENT_DIR = agentDir;
delete process.env.MULTI_SUB;
// Retry-in-place is off for this file on purpose. Its subject is what happens
// WHEN a rotation occurs, and with the default 2s in-place retry the first
// refusal on each account no longer rotates at all. The interaction between the
// two is covered by tests/retry-in-place-check.mjs, which drives a full cascade
// with the policy on.
process.env.MULTI_PASS_RETRY_IN_PLACE_MS = "0";


const jiti = createJiti(import.meta.url, {
	interopDefault: true,
	alias: {
		"@earendil-works/pi-coding-agent": join(here, "stubs", "coding-agent.mjs"),
		"@earendil-works/pi-ai/compat": join(here, "stubs", "pi-ai-failover.mjs"),
		"@earendil-works/pi-ai/providers/all": join(here, "stubs", "pi-ai-failover.mjs"),
		"@earendil-works/pi-ai/oauth": join(here, "stubs", "pi-ai-failover.mjs"),
		"@earendil-works/pi-ai": join(here, "stubs", "pi-ai-failover.mjs"),
		"@earendil-works/pi-tui": join(here, "stubs", "pi-tui.mjs"),
	},
});
const mod = await jiti.import(extPath, {});
const multiSub = mod.default;

const models = new Map([
	["anthropic:claude-opus-5", { provider: "anthropic", id: "claude-opus-5", api: "fake" }],
	["anthropic-2:claude-opus-5", { provider: "anthropic-2", id: "claude-opus-5", api: "fake" }],
	["openai-codex:gpt-5.6-sol", { provider: "openai-codex", id: "gpt-5.6-sol", api: "fake" }],
]);
const handlers = new Map();
const injectedUserMessages = [];
const modelSwitches = [];
let currentModel = models.get("anthropic:claude-opus-5");

const busHandlers = new Map();
const pi = {
	events: {
		on(channel, handler) {
			busHandlers.set(channel, handler);
			return () => busHandlers.delete(channel);
		},
		emit() {},
	},
	on(type, handler) {
		const entries = handlers.get(type) ?? [];
		entries.push(handler);
		handlers.set(type, entries);
	},
	registerProvider() {},
	registerCommand() {},
	getThinkingLevel: () => "medium",
	setThinkingLevel() {},
	async setModel(model) {
		modelSwitches.push(`${model.provider}:${model.id}`);
		currentModel = model;
		return true;
	},
	sendUserMessage(content, options) {
		injectedUserMessages.push({ content, options });
	},
};

multiSub(pi);

const notifications = [];
const modelRegistry = {
	find(provider, modelId) {
		return models.get(`${provider}:${modelId}`);
	},
	getProviderAuthStatus(provider) {
		const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf-8"));
		return { configured: provider in auth, source: "stored" };
	},
	getProvider() {
		return undefined;
	},
	refresh() {
		return Promise.resolve({});
	},
};
const ctx = {
	cwd: agentDir,
	get model() {
		return currentModel;
	},
	modelRegistry,
	ui: {
		notify(message, level) {
			notifications.push({ message, level });
		},
		setStatus() {},
	},
};

async function emit(type, event) {
	for (const handler of handlers.get(type) ?? []) {
		await handler(event, ctx);
	}
}


const auth = () => JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf-8"));

/** Verbatim from an om.worker.failed entry, 2026-12-21, openai-codex-2. */
function rejectedTokenEvent(provider, model = "claude-opus-5") {
	return {
		type: "agent_end",
		messages: [{
			role: "assistant",
			provider,
			model,
			stopReason: "error",
			errorMessage: "Your authentication token has expired. Please try refreshing it.",
			content: [],
		}],
	};
}

const turn = () => emit("before_agent_start", {
	type: "before_agent_start",
	prompt: originalPrompt,
	systemPrompt: "",
	systemPromptOptions: { cwd: agentDir },
});

await emit("session_start", { type: "session_start", reason: "startup" });
await emit("input", { type: "input", text: originalPrompt, source: "interactive" });
await turn();

// First rejection: force pi's refresh and replay on the same account.
await emit("agent_end", rejectedTokenEvent("anthropic"));
assert.equal(currentModel.provider, "anthropic", "the first rejection keeps the account");
assert.equal(auth().anthropic.expires, 0, "the rejected token is marked expired so pi refreshes it");
assert.equal(auth().anthropic.refresh, "fake-refresh", "the refresh token is kept");
assert.equal(auth()["anthropic-2"].expires, inFiveDays, "other accounts are untouched");
assert.equal(injectedUserMessages.length, 1, "pi does not retry a rejected token, so the turn is replayed once");
assert.equal(injectedUserMessages[0].content, originalPrompt);

// Second rejection in the same turn: the refresh did not help, rotate.
await turn();
await emit("agent_end", rejectedTokenEvent("anthropic"));
assert.equal(currentModel.provider, "anthropic-2", "a second rejection rotates to the next account");
assert.equal(auth()["anthropic-2"].expires, inFiveDays, "rotation does not expire the next account");

// Memory workers (pi-observational-memory) call providers outside the turn and
// report a rejected token on the event bus; the same forced refresh applies.
const onRejected = busHandlers.get("multi-pass:access-token-rejected");
assert.equal(typeof onRejected, "function", "multi-pass listens for rejected tokens on pi.events");
await onRejected({ provider: "openai-codex" });
assert.equal(auth()["openai-codex"].expires, 0, "a worker-reported rejected token is marked expired");
await onRejected({ provider: "nope" });

console.log("rejected-token refresh checks passed");
