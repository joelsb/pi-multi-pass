/**
 * Verify that an extension-registered provider (google-oauth-v2) configured in
 * a pool and chain automatically picks its configured chain model
 * (gemini-4-neon) on both manual `/subs switch` and rate-limit failover, while
 * same-family `/subs switch` (anthropic -> anthropic-2) still keeps the active
 * model.
 *
 *   node tests/gemini-oauth-switch-check.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const here = new URL(".", import.meta.url).pathname;
const extPath = join(here, "..", "extensions", "multi-sub.ts");

const FULL_CATALOG = [
	{ provider: "anthropic", id: "claude-opus-5-5" },
	{ provider: "anthropic", id: "claude-sonnet-5-5" },
	{ provider: "anthropic-2", id: "claude-opus-5-5" },
	{ provider: "anthropic-2", id: "claude-sonnet-5-5" },
	{ provider: "openai-codex", id: "gpt-6.2-astra" },
	{ provider: "openai-codex", id: "gpt-6.2-sol" },
	// Mirror google-oauth-v2's real catalog, which exposes claude-opus-5-5
	// alongside gemini-4-neon.
	{ provider: "google-oauth-v2", id: "claude-opus-5-5" },
	{ provider: "google-oauth-v2", id: "gemini-4-neon" },
];

const DEFAULT_CONFIG = {
	subscriptions: [{ provider: "anthropic", index: 2 }],
	pools: [
		{ name: "anthropic", baseProvider: "anthropic", members: ["anthropic", "anthropic-2"], enabled: true, cooldownMs: 0 },
		{ name: "codex", baseProvider: "openai-codex", members: ["openai-codex"], enabled: true, cooldownMs: 0 },
		{ name: "gemini", baseProvider: "google-oauth-v2", members: ["google-oauth-v2"], enabled: true, cooldownMs: 0 },
	],
	chains: [{
		name: "all",
		enabled: true,
		entries: [
			{ pool: "anthropic", model: "claude-opus-5-5", enabled: true },
			{ pool: "codex", model: "gpt-6.2-astra", enabled: true },
			{ pool: "gemini", model: "gemini-4-neon", enabled: true },
		],
	}],
	presets: [],
	tiers: [
		{ name: "sonnet", models: { anthropic: "claude-sonnet-5-5", "openai-codex": "gpt-6.2-sol" } },
		{ name: "opus", models: { anthropic: "claude-opus-5-5", "openai-codex": "gpt-6.2-astra" } },
	],
};

async function withScenario({ startModel, config = DEFAULT_CONFIG, models = FULL_CATALOG }, fn) {
	const agentDir = mkdtempSync(join(tmpdir(), "multipass-gemini-switch-"));
	try {
		mkdirSync(join(agentDir, ".pi"), { recursive: true });
		writeFileSync(join(agentDir, "multi-pass.json"), JSON.stringify(config, null, 2));
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
			anthropic: { type: "oauth", access: "fake-anthropic" },
			"anthropic-2": { type: "oauth", access: "fake-anthropic-2" },
			"openai-codex": { type: "oauth", access: "fake-codex" },
			"google-oauth-v2": { type: "oauth", access: "fake-google" },
		}, null, 2));
		process.env.MULTIPASS_TEST_AGENT_DIR = agentDir;
		delete process.env.MULTI_SUB;

		const jiti = createJiti(import.meta.url, {
			interopDefault: true,
			moduleCache: false,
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

		const catalogEntries = models.map((m) => ({ ...m, api: "fake" }));
		const catalog = new Map(catalogEntries.map((m) => [`${m.provider}:${m.id}`, m]));
		const handlers = new Map();
		const commands = new Map();
		const notifications = [];
		const switches = [];
		let currentModel = catalog.get(startModel);
		assert.ok(currentModel, `start model ${startModel} missing from test catalog`);

		const pi = {
			on(type, handler) {
				const list = handlers.get(type) ?? [];
				list.push(handler);
				handlers.set(type, list);
			},
			registerProvider() {},
			registerCommand(name, def) {
				commands.set(name, def);
			},
			getThinkingLevel: () => "medium",
			setThinkingLevel() {},
			async setModel(model) {
				switches.push(model.id);
				currentModel = model;
				return true;
			},
			sendUserMessage() {},
		};
		mod.default(pi);

		const ctx = {
			cwd: agentDir,
			get model() {
				return currentModel;
			},
			modelRegistry: {
				find(provider, modelId) {
					return catalog.get(`${provider}:${modelId}`);
				},
				getAll() {
					return catalogEntries;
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
			},
			ui: {
				notify(message, level) {
					notifications.push({ message, level });
				},
				setStatus() {},
			},
		};

		const emit = async (type, event) => {
			for (const handler of handlers.get(type) ?? []) await handler(event, ctx);
		};
		await emit("session_start", { type: "session_start", reason: "startup" });
		await emit("before_agent_start", {
			type: "before_agent_start",
			prompt: "test gemini switch and failover",
			systemPrompt: "",
			systemPromptOptions: { cwd: agentDir },
		});

		const subsSwitch = async (providerName) => {
			const cmd = commands.get("subs");
			assert.ok(cmd, "/subs command must be registered");
			await cmd.handler(`switch ${providerName}`, ctx);
		};

		const failCurrent = () => emit("agent_end", {
			type: "agent_end",
			messages: [{
				role: "assistant",
				provider: currentModel.provider,
				model: currentModel.id,
				stopReason: "error",
				errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit reached"}}',
				content: [],
			}],
		});

		await fn({ subsSwitch, failCurrent, notifications, switches, current: () => currentModel });
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

for (const [startModel, provider, latest] of [
	["anthropic:claude-opus-5-5", "openai-codex", "gpt-6.3-astra"],
	["anthropic:claude-sonnet-5-5", "anthropic-2", "claude-sonnet-5-10"],
]) {
	const models = [...FULL_CATALOG, { provider, id: latest }, { provider, id: "gpt-8-sol" },
		{ provider, id: "claude-sonnet-5-9" }, { provider: "other", id: "gpt-9-astra" }];
	await withScenario({ startModel, models }, async ({ subsSwitch, notifications, switches }) => {
		await subsSwitch(provider);
		assert.deepEqual(switches, [latest]);
		assert.ok(notifications.some(({ message }) => message.startsWith("Switched to ") && message.endsWith(`(${latest}).`)));
	});
}

// 1. Manual /subs switch from anthropic/claude-opus-5-5 to google-oauth-v2
//    must pick gemini-4-neon, NOT google-oauth-v2/claude-opus-5-5.
await withScenario({ startModel: "anthropic:claude-opus-5-5" }, async ({ subsSwitch, notifications, current }) => {
	await subsSwitch("google-oauth-v2");
	assert.equal(current().provider, "google-oauth-v2", `notifications: ${JSON.stringify(notifications)}`);
	assert.equal(current().id, "gemini-4-neon", `expected gemini-4-neon, got ${current().id}`);
});

// 2. Manual /subs switch from openai-codex/gpt-6.2-astra to google-oauth-v2
//    must pick gemini-4-neon.
await withScenario({ startModel: "openai-codex:gpt-6.2-astra" }, async ({ subsSwitch, notifications, current }) => {
	await subsSwitch("google-oauth-v2");
	assert.equal(current().provider, "google-oauth-v2", `notifications: ${JSON.stringify(notifications)}`);
	assert.equal(current().id, "gemini-4-neon");
});

// 3. Same-family /subs switch (anthropic -> anthropic-2) must preserve the
//    active model (claude-sonnet-5-5), not jump to the chain default.
await withScenario({ startModel: "anthropic:claude-sonnet-5-5" }, async ({ subsSwitch, current }) => {
	await subsSwitch("anthropic-2");
	assert.equal(current().provider, "anthropic-2");
	assert.equal(current().id, "claude-sonnet-5-5");
});

// 4. Extension provider in a pool with no chain still falls back to its live
//    registry model on /subs switch instead of failing.
await withScenario({
	startModel: "openai-codex:gpt-6.2-astra",
	config: {
		...DEFAULT_CONFIG,
		chains: [],
	},
	models: [
		{ provider: "openai-codex", id: "gpt-6.2-astra" },
		{ provider: "google-oauth-v2", id: "gemini-4-neon" },
	],
}, async ({ subsSwitch, notifications, current }) => {
	await subsSwitch("google-oauth-v2");
	assert.equal(current().provider, "google-oauth-v2", `notifications: ${JSON.stringify(notifications)}`);
	assert.equal(current().id, "gemini-4-neon");
});

// 5. Failover from anthropic/claude-sonnet-5-5 -> anthropic-2 -> codex (tier)
//    -> gemini (chain default gemini-4-neon).
await withScenario({ startModel: "anthropic:claude-sonnet-5-5" }, async ({ failCurrent, current }) => {
	await failCurrent();
	assert.equal(current().provider, "anthropic-2");
	assert.equal(current().id, "claude-sonnet-5-5");

	await failCurrent();
	assert.equal(current().provider, "openai-codex");
	assert.equal(current().id, "gpt-6.2-sol");

	await failCurrent();
	assert.equal(current().provider, "google-oauth-v2");
	assert.equal(current().id, "gemini-4-neon");
});

console.log("gemini-oauth-v2 switch and failover checks passed");
