/**
 * Verify that `providerLabels` in multi-pass.json labels base and extension
 * providers in `/subs switch` and survives config writes (like `/pool order`).
 *
 *   node tests/provider-labels-check.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const here = new URL(".", import.meta.url).pathname;
const extPath = join(here, "..", "extensions", "multi-sub.ts");

const CONFIG = {
	subscriptions: [
		{ provider: "anthropic", index: 2, label: "elara" },
		{ provider: "openai-codex", index: 2, label: "dain" },
	],
	providerLabels: {
		anthropic: "dain",
		"google-oauth-v2": "personal",
		"openai-codex": "personal",
		openrouter: "dain",
	},
	pools: [
		{ name: "anthropic", baseProvider: "anthropic", members: ["anthropic", "anthropic-2"], enabled: true, cooldownMs: 0 },
		{ name: "gemini", baseProvider: "google-oauth-v2", members: ["google-oauth-v2"], enabled: true, cooldownMs: 0 },
		{ name: "codex", baseProvider: "openai-codex", members: ["openai-codex", "openai-codex-2"], enabled: true, cooldownMs: 0 },
	],
	chains: [{
		name: "all",
		enabled: true,
		entries: [
			{ pool: "anthropic", model: "claude-opus-5-5", enabled: true },
			{ pool: "gemini", model: "gemini-4-neon", enabled: true },
			{ pool: "codex", model: "gpt-6.2-astra", enabled: true },
		],
	}],
	presets: [],
};

const agentDir = mkdtempSync(join(tmpdir(), "multipass-provider-labels-"));
try {
	mkdirSync(join(agentDir, ".pi"), { recursive: true });
	writeFileSync(join(agentDir, "multi-pass.json"), JSON.stringify(CONFIG, null, 2));
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
		anthropic: { type: "oauth", access: "fake" },
		"anthropic-2": { type: "oauth", access: "fake" },
		"google-oauth-v2": { type: "oauth", access: "fake" },
		"openai-codex": { type: "oauth", access: "fake" },
		"openai-codex-2": { type: "oauth", access: "fake" },
		openrouter: { type: "oauth", access: "fake" },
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
	const commands = new Map();
	const catalogEntries = [
		{ provider: "anthropic", id: "claude-opus-5-5", api: "fake" },
		{ provider: "anthropic-2", id: "claude-opus-5-5", api: "fake" },
		{ provider: "google-oauth-v2", id: "gemini-4-neon", api: "fake" },
		{ provider: "openai-codex", id: "gpt-6.2-astra", api: "fake" },
		{ provider: "openai-codex-2", id: "gpt-6.2-astra", api: "fake" },
	];
	let currentModel = catalogEntries[0];
	const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));

	const handlers = new Map();
	const api = {
		on(type, fn) {
			const list = handlers.get(type) ?? [];
			list.push(fn);
			handlers.set(type, list);
		},
		registerProvider() {},
		registerCommand(name, def) { commands.set(name, def); },
		setModel: async (m) => { currentModel = m; return true; },
	};
	mod.default(api);

	let seenLabels = [];
	const ctx = {
		cwd: agentDir,
		hasUI: false,
		get model() { return currentModel; },
		modelRegistry: {
			authStorage: {
				get: (p) => auth[p],
				hasAuth: (p) => Boolean(auth[p]),
			},
			getProviderAuthStatus: (p) => ({ configured: Boolean(auth[p]), source: "stored" }),
			find: (p, id) => catalogEntries.find((m) => m.provider === p && m.id === id),
			getAll: () => catalogEntries,
			getProvider: () => undefined,
			refresh: () => Promise.resolve({}),
		},
		ui: {
			notify() {},
			setStatus() {},
			select: async (_title, options) => {
				seenLabels = options;
				return undefined;
			},
		},
	};
	for (const fn of handlers.get("session_start") ?? []) {
		await fn({ type: "session_start", reason: "startup" }, ctx);
	}

	await commands.get("subs").handler("switch", ctx);
	const renderedText = seenLabels.join("\n");
	assert.match(renderedText, /dain — Anthropic \(Claude Pro\/Max\)/, `expected labeled anthropic in:\n${renderedText}`);
	assert.match(renderedText, /elara — Anthropic \(Claude Pro\/Max\) #2/, `expected labeled anthropic-2 in:\n${renderedText}`);
	assert.match(renderedText, /personal — google-oauth-v2/, `expected labeled google-oauth-v2 in:\n${renderedText}`);
	assert.match(renderedText, /personal — ChatGPT Plus\/Pro \(Codex\)/, `expected labeled openai-codex in:\n${renderedText}`);
	assert.match(renderedText, /dain — ChatGPT Plus\/Pro \(Codex\) #2/, `expected labeled openai-codex-2 in:\n${renderedText}`);

	// Saving config through /pool order must preserve providerLabels untouched.
	await commands.get("pool").handler("order openai google anthropic", ctx);
	const saved = JSON.parse(readFileSync(join(agentDir, "multi-pass.json"), "utf8"));
	assert.deepEqual(saved.providerLabels, CONFIG.providerLabels);

	console.log("provider-labels checks passed");
} finally {
	delete process.env.MULTIPASS_TEST_AGENT_DIR;
	rmSync(agentDir, { recursive: true, force: true });
}
