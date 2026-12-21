// Per-host part of scripts/fleet-auth-status.sh. Read-only, no imports outside
// node's standard library, so it runs piped over ssh as `node - <label> [agentDir]`.
// Prints one line per OAuth account in auth.json. Never prints token values.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const label = process.argv[2] || "local";
const agentDir = process.argv[3] || join(homedir(), ".pi", "agent");
const NEWEST_SESSION_FILES = 300;

const readJson = (path) => {
	try {
		return JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
	} catch {
		return null;
	}
};
const iso = (value) => {
	const ms = typeof value === "number" ? value : Date.parse(value);
	if (!Number.isFinite(ms)) return "none";
	if (ms > Date.parse("9999-01-01T00:00:00Z")) return "never";
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
};
// Error text is shown for unclassified failures only, shortened, with anything token-shaped masked.
const shortMessage = (message) =>
	String(message ?? "")
		.replace(/^\w+ stream ended with stopReason "error":\s*/, "")
		.replace(/[A-Za-z0-9_\-.]{32,}/g, "<redacted>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 100);

function sessionFiles(dir) {
	const files = [];
	const walk = (d) => {
		let entries;
		try {
			entries = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.name.endsWith(".jsonl")) {
				try {
					files.push({ p, m: statSync(p).mtimeMs });
				} catch {
					// vanished
				}
			}
		}
	};
	walk(dir);
	return files.sort((a, b) => b.m - a.m).slice(0, NEWEST_SESSION_FILES).map((f) => f.p);
}

function workerHistory() {
	const ok = {};
	const fail = {};
	for (const file of sessionFiles(join(agentDir, "sessions"))) {
		let text;
		try {
			text = readFileSync(file, "utf-8");
		} catch {
			continue;
		}
		if (!text.includes('"om.')) continue;
		for (const line of text.split("\n")) {
			if (!line.includes('"customType":"om.')) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const at = Date.parse(entry.timestamp);
			if (!Number.isFinite(at)) continue;
			const data = entry.data ?? {};
			if (entry.customType === "om.worker.failed" && data.provider) {
				if (!fail[data.provider] || fail[data.provider].at < at) fail[data.provider] = { at, errorClass: data.errorClass ?? "unknown", message: data.message };
			} else if ((entry.customType === "om.observations.recorded" || entry.customType === "om.reflections.recorded") && data.worker?.provider) {
				const provider = data.worker.provider;
				if (!ok[provider] || ok[provider] < at) ok[provider] = at;
			}
		}
	}
	return { ok, fail };
}

const auth = readJson(join(agentDir, "auth.json"));
if (!auth) {
	console.log(`${label} no-auth-json`);
	process.exit(0);
}
const state = readJson(join(agentDir, "multi-pass-auth-state.json")) ?? {};
const signInExpired = state.signInExpired ?? {};
const lastRefresh = state.lastRefresh ?? {};
const { ok, fail } = workerHistory();

for (const [account, credential] of Object.entries(auth)) {
	if (credential?.type !== "oauth") continue;
	const expired = signInExpired[account];
	// Same rule as isSignInExpired in lib/auth-state.mjs: only while the rejected credential is still stored.
	const stillRejected = expired && (expired.expires ?? null) === (typeof credential.expires === "number" ? credential.expires : null);
	const f = fail[account];
	const failText = f ? `${iso(f.at)}(${f.errorClass === "other" || f.errorClass === "unknown" ? `${f.errorClass}: ${shortMessage(f.message)}` : f.errorClass})` : "none";
	console.log([
		label,
		account,
		`expires=${iso(credential.expires)}`,
		`signin_expired=${stillRejected ? `yes(${iso(expired.at)})` : "no"}`,
		`last_refresh=${lastRefresh[account] ? iso(lastRefresh[account].at) : "none"}`,
		`worker_ok=${ok[account] ? iso(ok[account]) : "none"}`,
		`worker_fail=${failText}`,
	].join(" "));
}
