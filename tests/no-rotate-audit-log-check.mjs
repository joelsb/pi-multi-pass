import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const stub = (name) => fileURLToPath(new URL(`stubs/${name}.mjs`, import.meta.url));
const extPath = fileURLToPath(new URL("../extensions/multi-sub.ts", import.meta.url));

const ALLOWED_AUDIT_KEYS = new Set([
	"ts",
	"pid",
	"ppid",
	"headless",
	"rotated",
	"requestedProvider",
	"requestedModel",
	"servedProvider",
	"servedModel",
	"stopReason",
	"usage",
]);

const ALLOWED_USAGE_KEYS = new Set([
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
	"reasoning",
	"totalTokens",
]);

const FORBIDDEN_STRINGS = [
	"TOP_SECRET_PROMPT",
	"SECRET_REPLY_TEXT",
	"user@example.com",
	"sk-secret-123",
	"sk-leak",
	"fake-oauth-access-token",
	"fake-refresh-token",
];

const HOUR = 3600 * 1000;

function readJsonl(filePath) {
	const raw = readFileSync(filePath, "utf8");
	for (const forbidden of FORBIDDEN_STRINGS) {
		assert.ok(!raw.includes(forbidden), `audit log leaked forbidden string: ${forbidden}`);
	}
	const lines = raw.split("\n").filter((line) => line.length > 0);
	return lines.map((line) => {
		const parsed = JSON.parse(line);
		for (const key of Object.keys(parsed)) {
			assert.ok(ALLOWED_AUDIT_KEYS.has(key), `unexpected audit log key: ${key}`);
		}
		assert.equal(typeof parsed.ts, "string");
		assert.ok(!Number.isNaN(Date.parse(parsed.ts)), `invalid ISO ts: ${parsed.ts}`);
		assert.equal(parsed.pid, process.pid);
		assert.equal(parsed.ppid, process.ppid);
		assert.equal(typeof parsed.headless, "boolean");
		assert.equal(typeof parsed.rotated, "boolean");
		if (parsed.usage !== undefined) {
			assert.equal(typeof parsed.usage, "object");
			for (const [k, v] of Object.entries(parsed.usage)) {
				assert.ok(ALLOWED_USAGE_KEYS.has(k), `unexpected audit usage key: ${k}`);
				assert.equal(typeof v, "number");
				assert.ok(Number.isFinite(v));
			}
		}
		return parsed;
	});
}

async function createScenario(opts = {}) {
	const {
		startModel = "openai-codex-2:gpt-6-astra",
		hasUI = true,
		mode = "tui",
		poolStrategy = "round-robin",
		membersCodex = ["openai-codex-2"],
	} = opts;
	const sessionFile = "sessionFile" in opts ? opts.sessionFile : "/tmp/persisted-session.jsonl";
	const agentDir = mkdtempSync(join(tmpdir(), "multipass-norotate-audit-"));
	writeFileSync(join(agentDir, "multi-pass.json"), JSON.stringify({
		subscriptions: [
			{ provider: "openai-codex", index: 2, label: "codex-secondary" },
			{ provider: "anthropic", index: 2, label: "elara" },
		],
		pools: [
			{
				name: "codex",
				baseProvider: "openai-codex",
				members: membersCodex,
				enabled: true,
				strategy: poolStrategy,
				cooldownMs: 0,
			},
			{
				name: "anthropic",
				baseProvider: "anthropic",
				members: ["anthropic-2"],
				enabled: true,
				strategy: poolStrategy,
				cooldownMs: 0,
			},
		],
		chains: [{
			name: "all",
			enabled: true,
			entries: [
				{ pool: "codex", model: "gpt-6-astra", enabled: true },
				{ pool: "anthropic", model: "claude-opus-5", enabled: true },
			],
		}],
		presets: [],
	}, null, 2));
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
		"openai-codex": { type: "oauth", access: "fake-oauth-access-token", refresh: "fake-refresh-token", expires: Date.now() + HOUR },
		"openai-codex-2": { type: "oauth", access: "fake-oauth-access-token", refresh: "fake-refresh-token", expires: Date.now() + HOUR },
		"anthropic-2": { type: "oauth", access: "fake-oauth-access-token", refresh: "fake-refresh-token", expires: Date.now() + HOUR },
	}, null, 2));

	process.env.MULTIPASS_TEST_AGENT_DIR = agentDir;
	process.env.MULTI_PASS_RETRY_IN_PLACE_ATTEMPTS = "0";
	delete process.env.MULTI_SUB;

	const jiti = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		alias: {
			"@earendil-works/pi-coding-agent": stub("coding-agent"),
			"@earendil-works/pi-ai/compat": stub("pi-ai-failover"),
			"@earendil-works/pi-ai/providers/all": stub("pi-ai-failover"),
			"@earendil-works/pi-ai/oauth": stub("pi-ai-failover"),
			"@earendil-works/pi-ai": stub("pi-ai-failover"),
			"@earendil-works/pi-tui": stub("pi-tui"),
		},
	});
	const mod = await jiti.import(extPath, {});
	const multiSub = mod.default;

	const models = new Map([
		["openai-codex:gpt-6-astra", { provider: "openai-codex", id: "gpt-6-astra", api: "fake" }],
		["openai-codex-2:gpt-6-astra", { provider: "openai-codex-2", id: "gpt-6-astra", api: "fake" }],
		["anthropic-2:claude-opus-5", { provider: "anthropic-2", id: "claude-opus-5", api: "fake" }],
	]);
	const registeredProviders = [];
	const handlers = new Map();
	const modelSwitches = [];
	const followUps = [];
	const notifications = [];
	let currentModel = models.get(startModel);
	let aborted = false;

	const pi = {
		on(type, handler) {
			const list = handlers.get(type) ?? [];
			list.push(handler);
			handlers.set(type, list);
		},
		registerProvider(name) {
			registeredProviders.push(name);
		},
		registerCommand() {},
		getThinkingLevel: () => "medium",
		setThinkingLevel() {},
		async setModel(model) {
			modelSwitches.push(`${model.provider}:${model.id}`);
			currentModel = model;
			return true;
		},
		sendUserMessage(content, options) {
			followUps.push({ content, options });
		},
	};

	multiSub(pi);

	const ctx = {
		cwd: agentDir,
		hasUI,
		mode,
		sessionManager: {
			getSessionFile: () => sessionFile,
		},
		get model() {
			return currentModel;
		},
		modelRegistry: {
			getAll: () => [...models.values()],
			find: (provider, id) => models.get(`${provider}:${id}`),
			getProviderAuthStatus(provider) {
				const stored = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));
				return { configured: provider in stored, source: "stored" };
			},
			getApiKeyForProvider: async (provider) => `fresh-${provider}`,
			getProvider: () => undefined,
			refresh: () => Promise.resolve({}),
		},
		ui: {
			notify: (message, level) => notifications.push({ message, level }),
			setStatus: () => {},
		},
		hasPendingMessages: () => false,
		abort() {
			aborted = true;
		},
	};

	const emit = async (type, event) => {
		for (const handler of handlers.get(type) ?? []) {
			await handler({ type, ...event }, ctx);
		}
	};

	return {
		agentDir,
		registeredProviders,
		modelSwitches,
		followUps,
		notifications,
		get currentModel() { return currentModel; },
		get aborted() { return aborted; },
		emit,
		cleanup() {
			rmSync(agentDir, { recursive: true, force: true });
		},
	};
}

const RATE_LIMIT_429 = '429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit reached for user@example.com bearer sk-secret-123"}}';
const CODEX_LIMIT_RESET = "You have hit your ChatGPT usage limit. Try again in ~5053 min.";

const originalFetch = globalThis.fetch;

try {
	// 1. MULTI_PASS_NO_ROTATE=1 registers numbered providers AND blocks all automatic rotation
	{
		const fetchCalls = [];
		globalThis.fetch = async (url) => {
			fetchCalls.push(String(url));
			return new Response(JSON.stringify({
				rate_limit: {
					primary_window: { used_percent: 10, reset_at: Math.floor((Date.now() + 2 * HOUR) / 1000) },
					secondary_window: { used_percent: 20, reset_at: Math.floor((Date.now() + 10 * HOUR) / 1000) },
				},
			}), { status: 200, headers: { "content-type": "application/json" } });
		};

		process.env.MULTI_PASS_NO_ROTATE = "1";
		const auditDir = mkdtempSync(join(tmpdir(), "multipass-audit-test-1-"));
		const auditPath = join(auditDir, "nested", "audit.jsonl");
		process.env.MULTI_PASS_AUDIT_LOG = auditPath;

		const s = await createScenario({
			startModel: "openai-codex-2:gpt-6-astra",
			hasUI: false,
			mode: "print",
			sessionFile: undefined,
			poolStrategy: "quota-first",
			membersCodex: ["openai-codex", "openai-codex-2"],
		});

		try {
			assert.ok(
				s.registeredProviders.includes("openai-codex-2"),
				`numbered provider openai-codex-2 must still register under MULTI_PASS_NO_ROTATE=1 (got ${s.registeredProviders.join(", ")})`,
			);
			assert.ok(
				s.registeredProviders.includes("anthropic-2"),
				"numbered provider anthropic-2 must still register under MULTI_PASS_NO_ROTATE=1",
			);

			await s.emit("session_start", { reason: "startup" });
			assert.equal(s.currentModel.provider, "openai-codex-2", "quota-first must not proactively switch on session_start");
			assert.equal(fetchCalls.length, 0, "quota-first must skip quota network calls under MULTI_PASS_NO_ROTATE=1");

			await s.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_HEADLESS_429" });
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "error",
					errorMessage: RATE_LIMIT_429,
					content: [],
				}],
			});
			assert.equal(s.currentModel.provider, "openai-codex-2", "429 must not rotate pool or chain under MULTI_PASS_NO_ROTATE=1");
			assert.deepEqual(s.modelSwitches, [], "no model switches allowed under MULTI_PASS_NO_ROTATE=1");
			assert.deepEqual(s.followUps, [], "no follow-up replays allowed under MULTI_PASS_NO_ROTATE=1");
			assert.equal(s.aborted, false, "must not abort pi native retry under MULTI_PASS_NO_ROTATE=1");

			// Usage cap with reset time must also not rotate or trigger leaveBlockedProvider
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "error",
					errorMessage: CODEX_LIMIT_RESET,
					content: [],
				}],
			});
			await s.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_NEXT_TURN" });
			assert.equal(s.currentModel.provider, "openai-codex-2", "leaveBlockedProvider must not switch under MULTI_PASS_NO_ROTATE=1");
			assert.deepEqual(s.modelSwitches, []);

			// Successful headless completion under MULTI_PASS_NO_ROTATE=1 writes audit entry
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "stop",
					content: [{ type: "text", text: "SECRET_REPLY_TEXT" }],
					usage: { input: 321, output: 45, cacheRead: 12, cacheWrite: 0, totalTokens: 378, secretField: "sk-leak" },
				}],
			});

			assert.ok(existsSync(auditPath), "audit log must be created on headless calls");
			const entries = readJsonl(auditPath);
			assert.equal(entries.length, 3, "two failed headless calls + one successful headless call");
			assert.equal(entries[0].headless, true);
			assert.equal(entries[0].rotated, false);
			assert.equal(entries[0].requestedProvider, "openai-codex-2");
			assert.equal(entries[0].servedProvider, "openai-codex-2");
			assert.equal(entries[0].stopReason, "error");
			assert.equal(entries[2].headless, true);
			assert.equal(entries[2].rotated, false);
			assert.equal(entries[2].requestedProvider, "openai-codex-2");
			assert.equal(entries[2].requestedModel, "gpt-6-astra");
			assert.equal(entries[2].servedProvider, "openai-codex-2");
			assert.equal(entries[2].servedModel, "gpt-6-astra");
			assert.equal(entries[2].stopReason, "stop");
			assert.deepEqual(entries[2].usage, {
				input: 321,
				output: 45,
				cacheRead: 12,
				cacheWrite: 0,
				totalTokens: 378,
			});
			console.log("no-rotate + headless audit log checks passed");
		} finally {
			s.cleanup();
			rmSync(auditDir, { recursive: true, force: true });
		}
	}

	// 2. MULTI_PASS_NO_ROTATE=0 / false does NOT disable rotation, and interactive rotation writes audit log
	{
		globalThis.fetch = originalFetch;
		process.env.MULTI_PASS_NO_ROTATE = "0";
		const auditDir = mkdtempSync(join(tmpdir(), "multipass-audit-test-2-"));
		const auditPath = join(auditDir, "audit.jsonl");
		process.env.MULTI_PASS_AUDIT_LOG = auditPath;

		const s = await createScenario({
			startModel: "openai-codex-2:gpt-6-astra",
			hasUI: true,
			mode: "tui",
			sessionFile: "/tmp/persisted-session.jsonl",
		});

		try {
			await s.emit("session_start", { reason: "startup" });

			// Unrotated interactive turn writes nothing to audit log
			await s.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_NORMAL" });
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "stop",
					content: [{ type: "text", text: "SECRET_REPLY_TEXT" }],
					usage: { input: 10, output: 5, totalTokens: 15 },
				}],
			});
			assert.equal(existsSync(auditPath), false, "normal unrotated interactive turn must not write audit log");

			// Rotated interactive turn writes audit entries on rotation and completion
			process.env.MULTI_PASS_NO_ROTATE = "false";
			await s.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_ROTATE" });
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "error",
					errorMessage: RATE_LIMIT_429,
					content: [],
				}],
			});
			assert.equal(s.currentModel.provider, "anthropic-2", "MULTI_PASS_NO_ROTATE=false must still allow chain rotation");
			assert.equal(s.currentModel.id, "claude-opus-5");

			// Complete the retried turn on anthropic-2
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "anthropic-2",
					model: "claude-opus-5",
					stopReason: "stop",
					content: [{ type: "text", text: "SECRET_REPLY_TEXT" }],
					usage: { input: 200, output: 80, cacheRead: 100, cacheWrite: 20, totalTokens: 400, secretField: "sk-leak" },
				}],
			});

			const entries = readJsonl(auditPath);
			assert.equal(entries.length, 2, "rotation entry + rotated turn completion entry");
			assert.equal(entries[0].headless, false);
			assert.equal(entries[0].rotated, true);
			assert.equal(entries[0].requestedProvider, "openai-codex-2");
			assert.equal(entries[0].requestedModel, "gpt-6-astra");
			assert.equal(entries[0].servedProvider, "anthropic-2");
			assert.equal(entries[0].servedModel, "claude-opus-5");
			assert.equal(entries[0].stopReason, "error");

			assert.equal(entries[1].headless, false);
			assert.equal(entries[1].rotated, true);
			assert.equal(entries[1].requestedProvider, "openai-codex-2");
			assert.equal(entries[1].requestedModel, "gpt-6-astra");
			assert.equal(entries[1].servedProvider, "anthropic-2");
			assert.equal(entries[1].servedModel, "claude-opus-5");
			assert.equal(entries[1].stopReason, "stop");
			assert.deepEqual(entries[1].usage, {
				input: 200,
				output: 80,
				cacheRead: 100,
				cacheWrite: 20,
				totalTokens: 400,
			});

			// Subsequent unrotated interactive turn writes nothing new
			await s.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_AFTER" });
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "anthropic-2",
					model: "claude-opus-5",
					stopReason: "stop",
					content: [],
					usage: { input: 10, output: 5, totalTokens: 15 },
				}],
			});
			assert.equal(readJsonl(auditPath).length, 2, "subsequent unrotated interactive turn must not append");
			console.log("interactive rotation audit log checks passed");
		} finally {
			s.cleanup();
			rmSync(auditDir, { recursive: true, force: true });
		}
	}

	// 3. --no-session (getSessionFile() === undefined, even with hasUI: true) counts as headless
	{
		delete process.env.MULTI_PASS_NO_ROTATE;
		const auditDir = mkdtempSync(join(tmpdir(), "multipass-audit-test-3-"));
		const auditPath = join(auditDir, "audit.jsonl");
		process.env.MULTI_PASS_AUDIT_LOG = auditPath;

		const s = await createScenario({
			startModel: "openai-codex-2:gpt-6-astra",
			hasUI: true,
			mode: "rpc",
			sessionFile: undefined,
		});

		try {
			await s.emit("session_start", { reason: "startup" });
			await s.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_NOSESSION" });
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "stop",
					content: [],
					usage: { input: 50, output: 10, totalTokens: 60 },
				}],
			});
			const entries = readJsonl(auditPath);
			assert.equal(entries.length, 1);
			assert.equal(entries[0].headless, true);
			assert.equal(entries[0].rotated, false);
			assert.equal(entries[0].servedProvider, "openai-codex-2");
			console.log("no-session audit log checks passed");
		} finally {
			s.cleanup();
			rmSync(auditDir, { recursive: true, force: true });
		}
	}

	// 4. Default path (<agentDir>/multi-pass-audit.jsonl) when MULTI_PASS_AUDIT_LOG is unset
	{
		delete process.env.MULTI_PASS_NO_ROTATE;
		delete process.env.MULTI_PASS_AUDIT_LOG;

		const s = await createScenario({
			startModel: "openai-codex-2:gpt-6-astra",
			hasUI: false,
			mode: "print",
			sessionFile: undefined,
		});

		try {
			await s.emit("session_start", { reason: "startup" });
			await s.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_DEFAULT_PATH" });
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "stop",
					content: [],
					usage: { input: 12, output: 8, totalTokens: 20 },
				}],
			});
			const defaultPath = join(s.agentDir, "multi-pass-audit.jsonl");
			assert.ok(existsSync(defaultPath), "default audit log must land in <agentDir>/multi-pass-audit.jsonl");
			const entries = readJsonl(defaultPath);
			assert.equal(entries.length, 1);
			assert.equal(entries[0].headless, true);
			assert.deepEqual(entries[0].usage, { input: 12, output: 8, totalTokens: 20 });
			console.log("default audit log path check passed");
		} finally {
			s.cleanup();
		}
	}

	// 5. Unwritable audit log path never breaks a turn or rotation
	{
		delete process.env.MULTI_PASS_NO_ROTATE;
		const s = await createScenario({
			startModel: "openai-codex-2:gpt-6-astra",
			hasUI: false,
			mode: "print",
			sessionFile: undefined,
		});
		// Point audit log at an existing directory so appendFileSync throws EISDIR
		process.env.MULTI_PASS_AUDIT_LOG = s.agentDir;

		try {
			await s.emit("session_start", { reason: "startup" });
			await s.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_UNWRITABLE" });
			await s.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "error",
					errorMessage: RATE_LIMIT_429,
					content: [],
				}],
			});
			assert.equal(s.currentModel.provider, "anthropic-2", "logging error must not break rotation");
			console.log("best-effort audit log error safety check passed");
		} finally {
			delete process.env.MULTI_PASS_AUDIT_LOG;
			s.cleanup();
		}
	}

	// 6. Proactive leaveBlockedProvider switch: blocked under MULTI_PASS_NO_ROTATE=1, audited when enabled
	{
		delete process.env.MULTI_PASS_NO_ROTATE;
		const auditDir2 = mkdtempSync(join(tmpdir(), "multipass-audit-test-6-"));
		const auditPath2 = join(auditDir2, "audit.jsonl");
		process.env.MULTI_PASS_AUDIT_LOG = auditPath2;
		const s2 = await createScenario({
			startModel: "openai-codex-2:gpt-6-astra",
			hasUI: true,
			mode: "tui",
			sessionFile: "/tmp/persisted-session.jsonl",
		});
		try {
			// Initially remove anthropic-2 auth so first failure marks openai-codex-2 blockedUntil and stays on openai-codex-2
			writeFileSync(join(s2.agentDir, "auth.json"), JSON.stringify({
				"openai-codex-2": { type: "oauth", access: "fake-oauth-access-token", refresh: "fake-refresh-token", expires: Date.now() + HOUR },
			}, null, 2));
			await s2.emit("session_start", { reason: "startup" });
			await s2.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_BLOCK_SEED" });
			await s2.emit("agent_end", {
				messages: [{
					role: "assistant",
					provider: "openai-codex-2",
					model: "gpt-6-astra",
					stopReason: "error",
					errorMessage: CODEX_LIMIT_RESET,
					content: [],
				}],
			});
			assert.equal(s2.currentModel.provider, "openai-codex-2", "stayed on openai-codex-2 while anthropic-2 unauthenticated");

			// Restore anthropic-2 auth so leaveBlockedProvider now has a valid target
			writeFileSync(join(s2.agentDir, "auth.json"), JSON.stringify({
				"openai-codex-2": { type: "oauth", access: "fake-oauth-access-token", refresh: "fake-refresh-token", expires: Date.now() + HOUR },
				"anthropic-2": { type: "oauth", access: "fake-oauth-access-token", refresh: "fake-refresh-token", expires: Date.now() + HOUR },
			}, null, 2));

			// With MULTI_PASS_NO_ROTATE=1, leaveBlockedProvider must NOT switch away
			process.env.MULTI_PASS_NO_ROTATE = "1";
			await s2.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_BLOCK_GUARDED" });
			assert.equal(s2.currentModel.provider, "openai-codex-2", "MULTI_PASS_NO_ROTATE=1 blocks proactive leaveBlockedProvider switch");
			assert.equal(existsSync(auditPath2), false, "no audit entry when proactive switch was blocked in interactive mode");

			// With MULTI_PASS_NO_ROTATE unset, leaveBlockedProvider proactively switches AND writes audit log
			delete process.env.MULTI_PASS_NO_ROTATE;
			await s2.emit("before_agent_start", { prompt: "TOP_SECRET_PROMPT_BLOCK_PROACTIVE" });
			assert.equal(s2.currentModel.provider, "anthropic-2", "leaveBlockedProvider proactively switches when rotation allowed");
			await s2.emit("agent_end", {
				messages: [
					{
						role: "assistant",
						provider: "anthropic-2",
						model: "claude-opus-5",
						stopReason: "toolUse",
						content: [],
						usage: { input: 40, output: 10, totalTokens: 50 },
					},
					{
						role: "toolResult",
						content: [{ type: "text", text: "TOP_SECRET_PROMPT_TOOL_RESULT" }],
					},
					{
						role: "assistant",
						provider: "anthropic-2",
						model: "claude-opus-5",
						stopReason: "stop",
						content: [],
						usage: { input: 60, output: 20, totalTokens: 80 },
					},
				],
			});
			const entries = readJsonl(auditPath2);
			assert.equal(entries.length, 2);
			assert.equal(entries[0].rotated, true);
			assert.equal(entries[0].requestedProvider, "openai-codex-2");
			assert.equal(entries[0].requestedModel, "gpt-6-astra");
			assert.equal(entries[0].servedProvider, "anthropic-2");
			assert.equal(entries[0].servedModel, "claude-opus-5");
			assert.equal(entries[0].stopReason, "proactive");
			assert.equal(entries[1].rotated, true);
			assert.equal(entries[1].requestedProvider, "openai-codex-2");
			assert.equal(entries[1].servedProvider, "anthropic-2");
			assert.equal(entries[1].stopReason, "stop");
			assert.deepEqual(entries[1].usage, { input: 100, output: 30, totalTokens: 130 });
			console.log("proactive leaveBlockedProvider guard + audit log checks passed");
		} finally {
			s2.cleanup();
			rmSync(auditDir2, { recursive: true, force: true });
		}
	}

	console.log("no-rotate and audit-log checks passed");
} finally {
	globalThis.fetch = originalFetch;
	delete process.env.MULTI_PASS_NO_ROTATE;
	delete process.env.MULTI_PASS_AUDIT_LOG;
}
