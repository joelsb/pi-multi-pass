import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Run the registered extension handlers with fake accounts and no network calls.
const dir = mkdtempSync(join(tmpdir(), "multipass-candidate-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
process.env.MULTIPASS_TEST_AGENT_DIR = dir;
delete process.env.MULTI_SUB;
writeFileSync(join(dir, "multi-pass.json"), JSON.stringify({
	subscriptions: [{ provider: "anthropic", index: 2 }],
	pools: [
		{ name: "primary", baseProvider: "anthropic", members: ["anthropic", "anthropic-2"], enabled: true },
		{ name: "backup", baseProvider: "openai-codex", members: ["openai-codex"], enabled: true },
	],
	chains: [{ name: "all", enabled: true, entries: [
		{ pool: "primary", model: "claude-opus-5", enabled: true },
		{ pool: "backup", model: "gpt-5.6-sol", enabled: true },
	] }],
}));
const stub = (name) => fileURLToPath(new URL(`stubs/${name}.mjs`, import.meta.url));
const jiti = createJiti(import.meta.url, { alias: {
	"@earendil-works/pi-coding-agent": stub("coding-agent"),
	"@earendil-works/pi-ai/compat": stub("pi-ai-failover"),
	"@earendil-works/pi-ai/providers/all": stub("pi-ai-failover"),
	"@earendil-works/pi-ai/oauth": stub("pi-ai-failover"),
	"@earendil-works/pi-ai": stub("pi-ai-failover"),
	"@earendil-works/pi-tui": stub("pi-tui"),
} });
const { default: multiSub } = await jiti.import("../extensions/multi-sub.ts");

async function run({ missing = [], refused = [] }) {
	const models = [
		{ provider: "anthropic", id: "claude-opus-5" },
		{ provider: "anthropic-2", id: "claude-opus-5" },
		{ provider: "openai-codex", id: "gpt-5.6-sol" },
	].filter((model) => !missing.includes(model.provider));
	let current = models[0];
	const handlers = new Map(), switches = [], messages = [], notices = [], statuses = [];
	multiSub({
		on(type, handler) { handlers.set(type, [...handlers.get(type) ?? [], handler]); },
		registerCommand() {}, registerProvider() {},
		getThinkingLevel: () => "medium", setThinkingLevel() {},
		async setModel(model) {
			switches.push(model.provider);
			if (refused.includes(model.provider)) return false;
			current = model;
			return true;
		},
		sendUserMessage(content, options) { messages.push({ content, options }); },
	});
	const ctx = {
		cwd: dir, get model() { return current; },
		modelRegistry: {
			getAll: () => models,
			find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
			getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
		},
		ui: { notify: (message) => notices.push(message), setStatus: (_, value) => statuses.push(value) },
	};
	async function emit(type, payload) {
		for (const handler of handlers.get(type)) await handler({ type, ...payload }, ctx);
	}
	await emit("session_start", { reason: "startup" });
	await emit("input", { text: "continue my task", source: "interactive" });
	await emit("before_agent_start", { prompt: "continue my task" });
	await emit("agent_end", { messages: [{ role: "assistant", provider: "anthropic", model: "claude-opus-5",
		stopReason: "error", content: [], errorMessage: 'OAuth refresh failed: status=400; body={"error":"invalid_grant","error_description":"Refresh token expired"}',
	}] });
	return { current, switches, messages, notices, statuses };
}

const exhausted = await run({ refused: ["anthropic-2", "openai-codex"] });
assert.deepEqual(exhausted.switches, ["anthropic-2", "openai-codex"], "exhaust only after both candidates refuse");
assert.equal(exhausted.current.provider, "anthropic");
assert.deepEqual(exhausted.messages, []);
assert.equal(exhausted.notices.filter((n) => n.includes("Failover exhausted")).length, 1);
assert.equal(exhausted.statuses.at(-1), "pool:primary | cascade exhausted | no eligible target");
console.log("both switches refused: exhausted once, no follow-up");

const missing = await run({ missing: ["anthropic-2"] });
assert.equal(missing.current.provider, "openai-codex", missing.notices.at(-1));
assert.deepEqual(missing.switches, ["openai-codex"]);
assert.deepEqual(missing.messages, [{ content: "continue my task", options: { deliverAs: "followUp" } }]);
assert.ok(missing.notices.some((n) => n.includes("model missing at runtime")));
assert.ok(!missing.notices.some((n) => n.includes("exhausted")));
console.log("missing in-pool model: switched to openai-codex and queued one follow-up");

const refused = await run({ refused: ["anthropic-2"] });
assert.deepEqual(refused.switches, ["anthropic-2", "openai-codex"], "try the in-pool account before the chain account");
assert.equal(refused.current.provider, "openai-codex");
assert.deepEqual(refused.messages, [{ content: "continue my task", options: { deliverAs: "followUp" } }]);
assert.ok(refused.notices.some((n) => n.includes("anthropic-2 skipped (authentication unavailable during switch)")));
console.log("refused in-pool switch: tried anthropic-2 then openai-codex, one follow-up");

assert.equal(refused.notices.at(-1), "[pool:primary] OAuth refresh rejected on anthropic; advancing to chain all#2; active openai-codex (gpt-5.6-sol)");
console.log("invalid grant: transition reports rejected OAuth refresh, not a rate limit");
