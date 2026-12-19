import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// A loop fires the SAME prompt every two hours. Anthropic runs out, the session
// fails over to codex, codex runs out too, then Anthropic credit returns. The
// next fire must land on Anthropic, and an account whose own error named a
// reset time ("Try again in ~N min") must not be called again before then.
const dir = mkdtempSync(join(tmpdir(), "multipass-failback-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
process.env.MULTIPASS_TEST_AGENT_DIR = dir;
process.env.MULTI_PASS_RETRY_IN_PLACE_ATTEMPTS = "0";
delete process.env.MULTI_SUB;
writeFileSync(join(dir, "multi-pass.json"), JSON.stringify({
	subscriptions: [{ provider: "anthropic", index: 2 }, { provider: "openai-codex", index: 2 }],
	pools: [
		{ name: "anthropic", baseProvider: "anthropic", members: ["anthropic", "anthropic-2"], enabled: true, cooldownMs: 0 },
		{ name: "codex", baseProvider: "openai-codex", members: ["openai-codex-2"], enabled: true, cooldownMs: 0 },
	],
	chains: [{ name: "all", enabled: true, entries: [
		{ pool: "anthropic", model: "claude-opus-5", enabled: true },
		{ pool: "codex", model: "gpt-5.6-sol", enabled: true },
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

const ANTHROPIC_LIMIT = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}';
const CODEX_LIMIT_WITH_RESET = "You have hit your ChatGPT usage limit (self_serve_business_prolite plan). Try again in ~5053 min.";
const CODEX_LIMIT_NO_RESET = "Codex error: The usage limit has been reached";

const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;

function harness() {
	const models = [
		{ provider: "anthropic", id: "claude-opus-5" },
		{ provider: "anthropic-2", id: "claude-opus-5" },
		{ provider: "openai-codex-2", id: "gpt-5.6-sol" },
	];
	let current = models[0];
	const handlers = new Map(), notices = [], followUps = [];
	multiSub({
		on(type, handler) { handlers.set(type, [...handlers.get(type) ?? [], handler]); },
		registerCommand() {}, registerProvider() {},
		getThinkingLevel: () => "medium", setThinkingLevel() {},
		async setModel(model) { current = model; return true; },
		sendUserMessage(content) { followUps.push(content); },
	});
	const ctx = {
		cwd: dir, get model() { return current; },
		modelRegistry: {
			getAll: () => models,
			find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
			getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
		},
		ui: { notify: (message) => notices.push(message), setStatus() {} },
		hasPendingMessages: () => false,
		abort() {},
	};
	const emit = async (type, payload) => {
		for (const handler of handlers.get(type) ?? []) await handler({ type, ...payload }, ctx);
	};
	// pi retries a 429 itself inside the same run (no before_agent_start); any
	// other refusal is replayed by the extension as a follow-up user message,
	// which starts a new run with before_agent_start.
	const fail = async (errorMessage) => {
		await emit("agent_end", { messages: [{ role: "assistant", provider: current.provider,
			model: current.id, stopReason: "error", content: [], errorMessage }] });
		const next = followUps.shift();
		if (next !== undefined) await emit("before_agent_start", { prompt: next });
	};
	return { emit, fail, notices, get current() { return current; } };
}

const PROMPT = "loop: check the pipeline and report";

async function exhaustEverything(h, codexError) {
	await h.emit("session_start", { reason: "startup" });
	await h.emit("before_agent_start", { prompt: PROMPT });
	await h.fail(ANTHROPIC_LIMIT);
	assert.equal(h.current.provider, "anthropic-2", "fire 1 rotates within the anthropic pool");
	await h.fail(ANTHROPIC_LIMIT);
	assert.equal(h.current.provider, "openai-codex-2", "fire 1 fails over to codex");
	await h.fail(codexError);
	assert.equal(h.current.provider, "openai-codex-2", "fire 1 ends exhausted on codex");
	assert.ok(h.notices.some((n) => n.includes("Failover exhausted")), "fire 1 reports exhaustion");
}

// Case 1: codex error carries no reset time. Anthropic credit returns (cooldown 0),
// the next fire with the same prompt fails on codex and must fail back to Anthropic.
{
	const h = harness();
	await exhaustEverything(h, CODEX_LIMIT_NO_RESET);
	clock += 2 * 60 * 60 * 1000;
	h.notices.length = 0;
	await h.emit("before_agent_start", { prompt: PROMPT });
	await h.fail(CODEX_LIMIT_NO_RESET);
	assert.match(h.current.provider, /^anthropic/, `fire 2 fails back to Anthropic, got ${h.current.provider}`);
	assert.ok(!h.notices.some((n) => n.includes("Failover exhausted")), "fire 2 is not exhausted");
}

// Case 2: codex named its reset time. The next fire must not call codex at all:
// it starts on Anthropic. After the reset time passes, codex is eligible again.
{
	rmSync(join(dir, "multi-pass-exhausted.json"), { force: true });
	const h = harness();
	await exhaustEverything(h, CODEX_LIMIT_WITH_RESET);
	clock += 2 * 60 * 60 * 1000;
	await h.emit("before_agent_start", { prompt: PROMPT });
	assert.match(h.current.provider, /^anthropic/, `fire 2 starts on Anthropic without calling codex, got ${h.current.provider}`);

	// Anthropic runs out again before codex resets: codex is still blocked.
	await h.fail(ANTHROPIC_LIMIT);
	await h.fail(ANTHROPIC_LIMIT);
	assert.match(h.current.provider, /^anthropic/, "codex stays skipped until its reset time");

	// Past codex's reset time, the same exhaustion fails over to codex again.
	clock += 5053 * 60 * 1000;
	await h.emit("before_agent_start", { prompt: PROMPT + " later" });
	await h.fail(ANTHROPIC_LIMIT);
	await h.fail(ANTHROPIC_LIMIT);
	assert.equal(h.current.provider, "openai-codex-2", "codex is eligible again after its reset time");
}

Date.now = realNow;
console.log("failback check passed");
