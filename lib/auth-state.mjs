// Sign-in state shared by the extension (extensions/multi-sub.ts) and the
// headless keep-alive (scripts/keepalive.mjs). Plain JS so both can load it.
// Never stores tokens: only provider names, timestamps and the credential's
// `expires` value, which identifies the credential the state applies to.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const AUTH_STATE_FILE = "multi-pass-auth-state.json";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
let piPackageDir;

/** pi's install directory: PI_PACKAGE_DIR, the running pi, the `pi` on PATH, then `npm root -g`. */
export function findPiPackageDir() {
	if (piPackageDir) return piPackageDir;
	const candidates = [];
	if (process.env.PI_PACKAGE_DIR) candidates.push(process.env.PI_PACKAGE_DIR);
	const walkUp = (file) => {
		try {
			let dir = dirname(realpathSync(file));
			for (let i = 0; i < 6; i++, dir = dirname(dir)) candidates.push(dir);
		} catch {
			// not a file
		}
	};
	if (process.argv[1]) walkUp(process.argv[1]);
	const which = spawnSync("sh", ["-c", "command -v pi"], { encoding: "utf-8" });
	if (which.status === 0 && which.stdout.trim()) walkUp(which.stdout.trim());
	try {
		candidates.push(join(execFileSync("npm", ["root", "-g"], { encoding: "utf-8" }).trim(), PI_PACKAGE));
	} catch {
		// npm not on PATH
	}
	for (const dir of candidates) {
		try {
			if (JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")).name === PI_PACKAGE) return (piPackageDir = dir);
		} catch {
			// not this one
		}
	}
	throw new Error(`cannot find ${PI_PACKAGE}; set PI_PACKAGE_DIR to its install directory`);
}

/** pi's own auth.json lock, the one its runtime refreshes under. Never fall back to an unlocked write. */
export async function piAuthBackend(authPath) {
	const { FileAuthStorageBackend } = await import(pathToFileURL(join(findPiPackageDir(), "dist/core/auth-storage.js")).href);
	return new FileAuthStorageBackend(authPath);
}

/** Read-modify-write auth.json under pi's lock. `fn` edits the data; returning false writes nothing. */
export async function updateAuthJson(authPath, fn) {
	const backend = await piAuthBackend(authPath);
	return backend.withLockAsync(async (content) => {
		const data = JSON.parse((content || "{}").replace(/^\uFEFF/, ""));
		if (fn(data) === false) return { result: false };
		return { result: true, next: JSON.stringify(data, null, 2) };
	});
}

const TERMINAL_OAUTH_REFRESH_PATTERNS = [
	/invalid[_\s-]?refresh[_\s-]?token/i,
	/refresh token.*(?:invalid|expired|revoked)/i,
	/(?:invalid|expired|revoked).*refresh token/i,
	/\binvalid_grant\b/i,
];

/** True when the error means the refresh token is dead and only a new sign-in helps. */
export function isTerminalOAuthRefreshError(errorMessage) {
	return TERMINAL_OAUTH_REFRESH_PATTERNS.some((pattern) => pattern.test(String(errorMessage)));
}

export function authStatePath(agentDir) {
	return join(agentDir, AUTH_STATE_FILE);
}

export function readAuthState(agentDir) {
	try {
		const parsed = JSON.parse(readFileSync(authStatePath(agentDir), "utf-8"));
		return {
			signInExpired: parsed?.signInExpired && typeof parsed.signInExpired === "object" ? parsed.signInExpired : {},
			lastRefresh: parsed?.lastRefresh && typeof parsed.lastRefresh === "object" ? parsed.lastRefresh : {},
		};
	} catch {
		return { signInExpired: {}, lastRefresh: {} };
	}
}

function writeAuthState(agentDir, state) {
	const path = authStatePath(agentDir);
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
	renameSync(tmp, path);
}

function updateAuthState(agentDir, fn) {
	try {
		const state = readAuthState(agentDir);
		if (fn(state) === false) return;
		writeAuthState(agentDir, state);
	} catch {
		// State is advisory; a write failure must never break a turn.
	}
}

const expiresOf = (credential) => (typeof credential?.expires === "number" ? credential.expires : null);

/** Record that this credential's refresh was rejected. Returns true when newly recorded. */
export function markSignInExpired(agentDir, provider, credential, now = Date.now()) {
	if (isSignInExpired(agentDir, provider, credential)) return false;
	updateAuthState(agentDir, (state) => {
		state.signInExpired[provider] = { at: new Date(now).toISOString(), expires: expiresOf(credential) };
	});
	return true;
}

export function clearSignInExpired(agentDir, provider) {
	updateAuthState(agentDir, (state) => {
		if (!(provider in state.signInExpired)) return false;
		delete state.signInExpired[provider];
	});
}

/**
 * Expired while the stored credential is the one that was rejected. A new
 * login or a successful refresh changes `expires`, which clears it.
 */
export function isSignInExpired(agentDir, provider, credential) {
	if (!credential) return false;
	const record = readAuthState(agentDir).signInExpired[provider];
	return Boolean(record) && (record.expires ?? null) === expiresOf(credential);
}

export function recordRefresh(agentDir, provider, credential, now = Date.now()) {
	updateAuthState(agentDir, (state) => {
		state.lastRefresh[provider] = { at: new Date(now).toISOString(), expires: expiresOf(credential) };
		delete state.signInExpired[provider];
	});
}

export function readConfig(agentDir) {
	const path = join(agentDir, "multi-pass.json");
	if (!existsSync(path)) return { subscriptions: [], providerLabels: {} };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		return {
			subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
			providerLabels: parsed.providerLabels && typeof parsed.providerLabels === "object" ? parsed.providerLabels : {},
		};
	} catch {
		return { subscriptions: [], providerLabels: {} };
	}
}

const FAMILIES = {
	anthropic: { account: "Claude", login: "Anthropic", display: "Anthropic (Claude Pro/Max)" },
	"openai-codex": { account: "ChatGPT", login: "OpenAI Codex", display: "ChatGPT Plus/Pro (Codex)" },
	"github-copilot": { account: "Copilot", login: "GitHub Copilot", display: "GitHub Copilot" },
	"google-gemini-cli": { account: "Gemini", login: "Google Cloud Code Assist", display: "Google Cloud Code Assist" },
	"google-antigravity": { account: "Antigravity", login: "Antigravity", display: "Antigravity" },
	openrouter: { account: "OpenRouter", login: "OpenRouter", display: "OpenRouter" },
};

function describeAccount(provider, { subscriptions = [], providerLabels = {} } = {}) {
	const sub = subscriptions.find((entry) => `${entry.provider}-${entry.index}` === provider);
	const base = sub?.provider ?? provider.replace(/-\d+$/, "");
	const family = FAMILIES[base];
	const label = sub ? sub.label || providerLabels[provider] : providerLabels[provider];
	return { sub, base, family, label };
}

/** The command that signs this account in: "run /login, pick Anthropic" or "run /subs login, pick elara". */
export function formatLoginCommand(provider, config) {
	const { sub, base, family, label } = describeAccount(provider, config);
	return sub
		? `run /subs login, pick ${label || `${family?.display ?? base} #${sub.index}`}`
		: `run /login, pick ${family?.login ?? provider}`;
}

/** The one line Joel acts on: which account, and the exact command to fix it. */
export function formatSignInAction(provider, config = {}) {
	const { base, family, label } = describeAccount(provider, config);
	const who = `${family?.account ?? base} account ${label ? `"${label}" (${provider})` : provider}`;
	return `${who} sign-in expired: ${formatLoginCommand(provider, config)}`;
}
