/**
 * Verify `/pool order` / `/pool chain order` priority switching and 3-provider
 * tier failover (`anthropic` -> `gemini` -> `codex` and reordered permutations),
 * including preserving the originating tier across multi-hop cascades when two
 * tiers share a model on an intermediate provider (sonnet & haiku -> hydrogen).
 *
 *   node tests/chain-order-check.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const here = new URL(".", import.meta.url).pathname;
const extPath = join(here, "..", "extensions", "multi-sub.ts");

const CATALOG = [
	{ provider: "anthropic", id: "claude-opus-5-5" },
	{ provider: "anthropic", id: "claude-fable-5-2" },
	{ provider: "anthropic", id: "claude-sonnet-5-5" },
	{ provider: "anthropic", id: "claude-haiku-5-5" },
	{ provider: "anthropic-2", id: "claude-opus-5-5" },
	{ provider: "anthropic-2", id: "claude-fable-5-2" },
	{ provider: "anthropic-2", id: "claude-sonnet-5-5" },
	{ provider: "anthropic-2", id: "claude-haiku-5-5" },
	{ provider: "google-oauth-v2", id: "gemini-4-neon" },
	{ provider: "google-oauth-v2", id: "gemini-4-hydrogen" },
	{ provider: "openai-codex", id: "gpt-6.2-astra" },
	{ provider: "openai-codex", id: "gpt-6.2-sol" },
	{ provider: "openai-codex", id: "gpt-6.1-terra" },
];

const INITIAL_CONFIG = {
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
		{ name: "opus", models: { anthropic: "claude-opus-5-5", "google-oauth-v2": "gemini-4-neon", "openai-codex": "gpt-6.2-astra" } },
		{ name: "fable", models: { anthropic: "claude-fable-5-2", "google-oauth-v2": "gemini-4-neon", "openai-codex": "gpt-6.2-astra" } },
		{ name: "sonnet", models: { anthropic: "claude-sonnet-5-5", "google-oauth-v2": "gemini-4-hydrogen", "openai-codex": "gpt-6.2-sol" } },
		{ name: "haiku", models: { anthropic: "claude-haiku-5-5", "google-oauth-v2": "gemini-4-hydrogen", "openai-codex": "gpt-6.1-terra" } },
	],
};

async function withScenario({ startModel, config = INITIAL_CONFIG }, fn) {
	const agentDir = mkdtempSync(join(tmpdir(), "multipass-chain-order-"));
	try {
		mkdirSync(join(agentDir, ".pi"), { recursive: true });
		writeFileSync(join(agentDir, "multi-pass.json"), JSON.stringify(config, null, 2));
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
			anthropic: { type: "oauth", access: "fake-anthropic" },
			"anthropic-2": { type: "oauth", access: "fake-anthropic-2" },
			"google-oauth-v2": { type: "oauth", access: "fake-google" },
			"openai-codex": { type: "oauth", access: "fake-codex" },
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

		const catalogEntries = CATALOG.map((m) => ({ ...m, api: "fake" }));
		const catalog = new Map(catalogEntries.map((m) => [`${m.provider}:${m.id}`, m]));
		const handlers = new Map();
		const commands = new Map();
		const notifications = [];
		let currentModel = catalog.get(startModel);
		assert.ok(currentModel, `start model ${startModel} missing from catalog`);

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
				async select() {
					return undefined;
				},
			},
		};

		const emit = async (type, event) => {
			for (const handler of handlers.get(type) ?? []) await handler(event, ctx);
		};
		await emit("session_start", { type: "session_start", reason: "startup" });
		await emit("before_agent_start", {
			type: "before_agent_start",
			prompt: "test chain priority ordering",
			systemPrompt: "",
			systemPromptOptions: { cwd: agentDir },
		});

		const runPool = async (args) => {
			const cmd = commands.get("pool");
			assert.ok(cmd, "/pool command must be registered");
			await cmd.handler(args, ctx);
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

		const readSavedChainOrder = () => {
			const saved = JSON.parse(readFileSync(join(agentDir, "multi-pass.json"), "utf-8"));
			return saved.chains[0].entries.map((e) => e.pool);
		};

		await fn({ runPool, failCurrent, notifications, readSavedChainOrder, current: () => currentModel });
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

// 1. `/pool order anthropic google openai` persists [anthropic, gemini, codex]
//    and drives failover: anthropic -> anthropic-2 -> gemini -> codex.
await withScenario({ startModel: "anthropic:claude-sonnet-5-5" }, async ({ runPool, failCurrent, readSavedChainOrder, current }) => {
	await runPool("order anthropic google openai");
	assert.deepEqual(readSavedChainOrder(), ["anthropic", "gemini", "codex"]);

	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "anthropic-2/claude-sonnet-5-5");

	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "google-oauth-v2/gemini-4-hydrogen");

	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "openai-codex/gpt-6.2-sol");
});

// 2. Haiku multi-hop cascade preserves haiku tier through shared intermediate
//    gemini-4-hydrogen and lands on gpt-6.1-terra (not gpt-6.2-sol).
await withScenario({ startModel: "anthropic:claude-haiku-5-5" }, async ({ runPool, failCurrent, current }) => {
	await runPool("order anthropic google openai");

	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "anthropic-2/claude-haiku-5-5");

	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "google-oauth-v2/gemini-4-hydrogen");

	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "openai-codex/gpt-6.1-terra");
});

// 3. `/pool chain order openai google anthropic` puts OpenAI before Google,
//    and partial `/pool order google` promotes Google to #1 keeping the rest.
await withScenario({ startModel: "anthropic:claude-opus-5-5" }, async ({ runPool, failCurrent, readSavedChainOrder, notifications, current }) => {
	await runPool("chain order openai google anthropic");
	assert.deepEqual(readSavedChainOrder(), ["codex", "gemini", "anthropic"]);

	// Unknown pool fails cleanly without mutating saved order.
	await runPool("order nope");
	assert.deepEqual(readSavedChainOrder(), ["codex", "gemini", "anthropic"]);
	assert.ok(notifications.some((n) => n.level === "error" && /nope/i.test(n.message)));

	// Partial reorder promotes gemini to #1, keeping codex then anthropic.
	await runPool("order google");
	assert.deepEqual(readSavedChainOrder(), ["gemini", "codex", "anthropic"]);

	// From anthropic/claude-opus-5-5 with ring [gemini, codex, anthropic],
	// next pool after anthropic wraps to gemini, then codex.
	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "anthropic-2/claude-opus-5-5");

	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "google-oauth-v2/gemini-4-neon");

	await failCurrent();
	assert.equal(`${current().provider}/${current().id}`, "openai-codex/gpt-6.2-astra");
});

console.log("chain order and 3-provider tier failover checks passed");
