#!/usr/bin/env node
// Headless OAuth keep-alive for every account in pi's auth.json.
//
//   node scripts/keepalive.mjs [--max-age-hours 20] [--notify] [--agent-dir <dir>]
//
// Refreshes each OAuth credential not refreshed in the last --max-age-hours,
// under pi's own auth.json lock (FileAuthStorageBackend.withLockAsync), so a
// running pi session never races a rotated refresh token. One line per
// account; exit 1 when any account needs sign-in, 2 on any other error.
// Never prints tokens.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	formatSignInAction,
	isSignInExpired,
	isTerminalOAuthRefreshError,
	markSignInExpired,
	readAuthState,
	readConfig,
	recordRefresh,
} from "../lib/auth-state.mjs";

const HOUR = 3_600_000;

/** pi has no refresh flow for this provider (Google, or one another extension registers). */
export class NoRefreshFlowError extends Error {
	constructor(base) {
		super(`no OAuth refresh flow for ${base}`);
		this.name = "NoRefreshFlowError";
	}
}
const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/** pi's install directory: PI_PACKAGE_DIR, then the `pi` on PATH, then `npm root -g`. */
export function findPiPackageDir() {
	const candidates = [];
	if (process.env.PI_PACKAGE_DIR) candidates.push(process.env.PI_PACKAGE_DIR);
	const which = spawnSync("sh", ["-c", "command -v pi"], { encoding: "utf-8" });
	if (which.status === 0 && which.stdout.trim()) {
		let dir = dirname(realpathSync(which.stdout.trim()));
		for (let i = 0; i < 6; i++, dir = dirname(dir)) candidates.push(dir);
	}
	try {
		candidates.push(join(execFileSync("npm", ["root", "-g"], { encoding: "utf-8" }).trim(), PI_PACKAGE));
	} catch {
		// npm not on PATH
	}
	for (const dir of candidates) {
		try {
			if (JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")).name === PI_PACKAGE) return dir;
		} catch {
			// not this one
		}
	}
	throw new Error(`cannot find ${PI_PACKAGE}; set PI_PACKAGE_DIR to its install directory`);
}

async function importFrom(dir, relative) {
	return import(pathToFileURL(join(dir, relative)).href);
}

/** pi's own auth.json lock, the one its runtime refreshes under. */
async function piAuthBackend(authPath) {
	const { FileAuthStorageBackend } = await importFrom(findPiPackageDir(), "dist/core/auth-storage.js");
	return new FileAuthStorageBackend(authPath);
}

async function piRefresher() {
	const piDir = findPiPackageDir();
	const piAi = [join(piDir, "node_modules/@earendil-works/pi-ai"), join(piDir, "../pi-ai")].find((dir) =>
		existsSync(join(dir, "dist/providers/all.js")),
	);
	if (!piAi) throw new Error("cannot find @earendil-works/pi-ai next to pi");
	const { builtinProviders } = await importFrom(piAi, "dist/providers/all.js");
	return async (base, credential) => {
		const flow = builtinProviders().find((provider) => provider.id === base)?.auth?.oauth;
		if (!flow?.refresh) throw new NoRefreshFlowError(base);
		return flow.refresh({ ...credential, type: "oauth" }, AbortSignal.timeout(15_000));
	};
}

function baseProviderOf(provider, subscriptions) {
	return subscriptions.find((entry) => `${entry.provider}-${entry.index}` === provider)?.provider
		?? provider.replace(/-\d+$/, "");
}

function accountName(provider, config) {
	// "Claude account "dain" (anthropic)": the subject of the action line.
	return formatSignInAction(provider, config).replace(/ sign-in expired:.*$/, "");
}

function redact(message, credential) {
	let text = String(message).split("\n")[0];
	for (const secret of [credential.access, credential.refresh]) {
		if (typeof secret === "string" && secret.length >= 4) text = text.split(secret).join("[redacted]");
	}
	return text.replace(/[A-Za-z0-9_\-.~+/]{32,}={0,2}/g, "[redacted]").slice(0, 200);
}

const pad = (status) => status.padEnd(9);

export async function runKeepalive({
	agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
	maxAgeMs = 20 * HOUR,
	now = Date.now,
	out = (line) => console.log(line),
	refresh,
	backend,
	notify = false,
	telegramAxi = process.env.TELEGRAM_AXI || join(homedir(), ".local", "bin", "telegram-axi"),
	host = hostname(),
} = {}) {
	const authPath = join(agentDir, "auth.json");
	if (!existsSync(authPath)) {
		out(`error    no auth.json in ${agentDir}`);
		return 2;
	}
	const config = readConfig(agentDir);
	const auth = JSON.parse(readFileSync(authPath, "utf-8"));
	const accounts = Object.entries(auth).filter(([, credential]) => credential?.type === "oauth");
	if (accounts.length > 0) {
		backend ??= await piAuthBackend(authPath);
		refresh ??= await piRefresher();
	}

	const needsSignIn = [];
	let errors = 0;
	for (const [provider, seen] of accounts) {
		const name = accountName(provider, config);
		if (isSignInExpired(agentDir, provider, seen)) {
			needsSignIn.push(provider);
			out(`${pad("expired")}${formatSignInAction(provider, config)}`);
			continue;
		}
		const last = readAuthState(agentDir).lastRefresh[provider];
		if (last && last.expires === (seen.expires ?? null) && now() - Date.parse(last.at) < maxAgeMs) {
			out(`${pad("ok")}${name}: refreshed ${Math.floor((now() - Date.parse(last.at)) / HOUR)}h ago`);
			continue;
		}
		if (last && last.expires !== (seen.expires ?? null) && maxAgeMs > 0) {
			// Changed since our last run: pi refreshed it, so it is alive.
			recordRefresh(agentDir, provider, seen, now());
			out(`${pad("ok")}${name}: refreshed by pi`);
			continue;
		}
		try {
			const outcome = await backend.withLockAsync(async (content) => {
				const data = JSON.parse(content || "{}");
				const current = data[provider];
				if (current?.type !== "oauth") return { result: { status: "gone" } };
				// Re-checked under the lock: another process may have rotated it.
				if (current.expires !== seen.expires) return { result: { status: "elsewhere", credential: current } };
				const next = { ...current, ...(await refresh(baseProviderOf(provider, config.subscriptions), current)), type: "oauth" };
				data[provider] = next;
				return { result: { status: "refreshed", credential: next }, next: JSON.stringify(data, null, 2) };
			});
			if (outcome.status === "gone") {
				out(`${pad("ok")}${name}: logged out meanwhile`);
				continue;
			}
			recordRefresh(agentDir, provider, outcome.credential, now());
			out(`${pad("ok")}${name}: ${outcome.status === "refreshed" ? "refreshed" : "refreshed by another process"}`);
		} catch (error) {
			if (error instanceof NoRefreshFlowError) {
				out(`${pad("skip")}${name}: skipped, no refresh flow`);
				continue;
			}
			const message = error instanceof Error ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}` : String(error);
			if (isTerminalOAuthRefreshError(message)) {
				markSignInExpired(agentDir, provider, seen, now());
				needsSignIn.push(provider);
				out(`${pad("expired")}${formatSignInAction(provider, config)}`);
			} else {
				errors++;
				out(`${pad("error")}${name}: ${redact(message.trim(), seen)}`);
			}
		}
	}

	if (notify) {
		const day = new Date(now()).toISOString().slice(0, 10);
		// Each machine has its own auth.json: name it so Joel knows where to sign in.
		const shortHost = host.split(".")[0].replace(/[^A-Za-z0-9_-]/g, "-") || "host";
		for (const provider of needsSignIn) {
			const result = spawnSync(telegramAxi, [
				"send", "--key", `multipass-signin-${shortHost}-${provider}-${day}`,
				"--message", `[${shortHost}] ${formatSignInAction(provider, config)}`,
			], { encoding: "utf-8" });
			if (result.status !== 0) {
				errors++;
				out(`${pad("error")}telegram-axi send failed for ${provider}: ${(result.stderr || result.stdout || String(result.error)).split("\n")[0]}`);
			}
		}
	}
	return needsSignIn.length > 0 ? 1 : errors > 0 ? 2 : 0;
}

function parseArgs(argv) {
	const options = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--notify") options.notify = true;
		else if (arg === "--max-age-hours") options.maxAgeMs = Number(argv[++i]) * HOUR;
		else if (arg === "--agent-dir") options.agentDir = argv[++i];
		else if (arg === "-h" || arg === "--help") options.help = true;
		else throw new Error(`unknown argument: ${arg}`);
	}
	if (options.maxAgeMs !== undefined && !(options.maxAgeMs >= 0)) throw new Error("--max-age-hours needs a number");
	return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	try {
		const options = parseArgs(process.argv.slice(2));
		if (options.help) {
			console.log("usage: node scripts/keepalive.mjs [--max-age-hours 20] [--notify] [--agent-dir <dir>]");
			process.exit(0);
		}
		delete options.help;
		// Test seam: a module exporting refresh(baseProvider, credential), never set in production.
		if (process.env.MULTIPASS_KEEPALIVE_REFRESHER) {
			options.refresh = (await import(pathToFileURL(process.env.MULTIPASS_KEEPALIVE_REFRESHER).href)).refresh;
		}
		process.exitCode = await runKeepalive(options);
	} catch (error) {
		console.log(`error    ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 2;
	}
}
