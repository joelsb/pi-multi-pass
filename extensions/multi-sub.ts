/**
 * Multi-Subscription extension for pi.
 *
 * Register additional OAuth subscription accounts for any supported provider.
 * Each extra account gets its own provider name, /login entry, and cloned models.
 *
 * Features:
 *   - /subs: manage subscriptions (add, remove, login, logout, status)
 *   - /pool: define provider pools with auto-rotation on rate limit errors
 *   - Project-level pool config: .pi/multi-pass.json overrides global pools
 *   - MULTI_SUB env var for scripting
 *
 * Pool auto-rotation: group subscriptions into pools. When the active sub
 * hits a rate limit or error, automatically switch to the next available
 * sub in the pool and retry. Keeps the same model ID, just rotates the
 * provider/account.
 *
 * Config files:
 *   Global:  ~/.pi/agent/multi-pass.json  (subscriptions + default pools)
 *   Project: .pi/multi-pass.json          (pool overrides + subscription filtering)
 *
 * Project-level config can:
 *   - Define project-specific pools (override global pools)
 *   - Restrict which subscriptions are usable via "allowedSubs"
 *   - Leave pools empty to inherit global pools
 *
 * Supported providers:
 *   - anthropic          (Claude Pro/Max)
 *   - openai-codex       (ChatGPT Plus/Pro Codex)
 *   - github-copilot     (GitHub Copilot)
 *   - google-gemini-cli  (Google Cloud Code Assist)
 *   - google-antigravity (Antigravity)
 *   - minimax             (MiniMax global API key)
 *   - minimax-cn          (MiniMax China API key)
 */

import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "fs";
import { dirname, isAbsolute, join } from "path";
import { pathToFileURL } from "url";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	AgentEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
	BorderedLoader,
	DynamicBorder,
	getAgentDir,
	keyHint,
	LoginDialogComponent,
	readStoredCredential,
} from "@earendil-works/pi-coding-agent";
import {
	builtinProviders,
	getBuiltinModels as getModels,
} from "@earendil-works/pi-ai/providers/all";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai/oauth";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	clearSignInExpired,
	formatLoginCommand,
	formatSignInAction,
	isSignInExpired,
	isTerminalOAuthRefreshError as isTerminalRefreshError,
	markSignInExpired,
	updateAuthJson,
} from "../lib/auth-state.mjs";
import {
	Container,
	Key,
	SelectList,
	Text,
	matchesKey,
	type SelectItem,
} from "@earendil-works/pi-tui";

// ==========================================================================
// Provider templates
// ==========================================================================

type CopilotCredentials = OAuthCredentials & { enterpriseUrl?: string };
type GeminiCredentials = OAuthCredentials & { projectId?: string };

// pi-ai >= 0.84 turned `@earendil-works/pi-ai/oauth` into a type-only entry:
// the runtime login/refresh helpers this extension used to import are gone.
// Resolve each built-in provider's OAuth flow from the provider catalog and
// adapt it to the legacy callback interface `pi.registerProvider()` expects.

/** Legacy extension OAuth provider shape accepted by `pi.registerProvider()`. */
interface OAuthProviderInterface {
	id?: string;
	name: string;
	isSubscription?: boolean;
	usesCallbackServer?: boolean;
	login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
	refreshToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials>;
	getApiKey(credentials: OAuthCredentials): string;
	modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
}

/** New pi-ai OAuth flow surface (`OAuthAuth`), resolved from the built-in catalog. */
interface BuiltinOAuthFlow {
	name: string;
	isSubscription?: boolean;
	login(interaction: {
		signal: AbortSignal;
		notify(event: AuthEventLike): void;
		prompt(prompt: AuthPromptLike): Promise<string>;
	}): Promise<OAuthCredentials>;
	refresh(credential: OAuthCredentials & { type: "oauth" }, signal: AbortSignal): Promise<OAuthCredentials>;
}

interface AuthPromptLike {
	type: "text" | "secret" | "select" | "manual_code";
	message: string;
	placeholder?: string;
	options?: readonly { id: string; label: string }[];
}

interface AuthEventLike {
	type: "info" | "auth_url" | "device_code" | "progress";
	url?: string;
	instructions?: string;
	message?: string;
	userCode?: string;
	verificationUri?: string;
	intervalSeconds?: number;
	expiresInSeconds?: number;
}

const builtinOAuthFlows = new Map<string, BuiltinOAuthFlow>();

function getBuiltinOAuthFlow(providerId: string): BuiltinOAuthFlow {
	const cached = builtinOAuthFlows.get(providerId);
	if (cached) return cached;
	const flow = builtinProviders().find((p) => p.id === providerId)?.auth?.oauth as
		| BuiltinOAuthFlow
		| undefined;
	if (!flow || typeof flow.login !== "function" || typeof flow.refresh !== "function") {
		throw new Error(`No built-in OAuth flow available for provider "${providerId}"`);
	}
	builtinOAuthFlows.set(providerId, flow);
	return flow;
}

/** Adapt legacy OAuthLoginCallbacks to the new pi-ai AuthInteraction surface. */
function toAuthInteraction(callbacks: OAuthLoginCallbacks) {
	return {
		signal: callbacks.signal ?? new AbortController().signal,
		notify(event: AuthEventLike): void {
			if (event.type === "auth_url" && event.url) {
				callbacks.onAuth({ url: event.url, instructions: event.instructions });
			} else if (event.type === "device_code" && event.userCode && event.verificationUri) {
				callbacks.onDeviceCode({
					userCode: event.userCode,
					verificationUri: event.verificationUri,
					intervalSeconds: event.intervalSeconds,
					expiresInSeconds: event.expiresInSeconds,
					});
			} else if (event.type === "progress" && typeof event.message === "string") {
				callbacks.onProgress?.(event.message);
			}
		},
		prompt(prompt: AuthPromptLike): Promise<string> {
			if (prompt.type === "select") {
				return callbacks
					.onSelect({
						message: prompt.message,
						options: (prompt.options ?? []).map((o) => ({ id: o.id, label: o.label })),
					})
					.then((selected) => selected ?? "");
			}
			if (prompt.type === "manual_code" && callbacks.onManualCodeInput) {
				return callbacks.onManualCodeInput();
			}
			return callbacks.onPrompt({ message: prompt.message, placeholder: prompt.placeholder });
		},
	};
}

function asOAuthCredential(credentials: OAuthCredentials): OAuthCredentials & { type: "oauth" } {
	const type = (credentials as { type?: string }).type;
	return type === "oauth"
		? (credentials as OAuthCredentials & { type: "oauth" })
		: { ...credentials, type: "oauth" };
}

/** Build a legacy OAuth provider config backed by a built-in provider flow. */
function flowBackedOAuth(
	providerId: string,
	name: string,
	options?: { usesCallbackServer?: boolean },
): Omit<OAuthProviderInterface, "id"> {
	// Mirror the built-in flow's subscription flag so extra accounts light up
	// pi's subscription handling (e.g. the footer indicator via
	// modelRuntime.isUsingSubscription). Guarded: providers without a flow in
	// the installed pi-ai version must not break registration.
	let isSubscription: boolean | undefined;
	try {
		isSubscription = getBuiltinOAuthFlow(providerId).isSubscription;
	} catch {
		// no built-in flow available; leave the flag unset
	}
	return {
		name,
		isSubscription,
		usesCallbackServer: options?.usesCallbackServer,
		async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
			return getBuiltinOAuthFlow(providerId).login(toAuthInteraction(callbacks));
		},
		async refreshToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials> {
			return getBuiltinOAuthFlow(providerId).refresh(
				asOAuthCredential(credentials),
				signal ?? new AbortController().signal,
			);
		},
		getApiKey(credentials: OAuthCredentials): string {
			return credentials.access;
		},
	};
}

// GitHub Copilot base URL derivation, ported from the pi-ai OAuth flow
// (no longer part of the public pi-ai surface).

function normalizeDomain(input: string): string | null {
	const trimmed = input.trim();
	if (!trimmed) return null;
	try {
		const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
		return url.hostname;
	} catch {
		return null;
	}
}

function getBaseUrlFromCopilotToken(token: string): string | null {
	const match = token.match(/proxy-ep=([^;]+)/);
	if (!match) return null;
	// Convert proxy.xxx to api.xxx
	return `https://${match[1].replace(/^proxy\./, "api.")}`;
}

function getGitHubCopilotBaseUrl(token: string | undefined, enterpriseUrl: string | undefined): string {
	if (token) {
		const fromToken = getBaseUrlFromCopilotToken(token);
		if (fromToken) return fromToken;
	}
	const domain = enterpriseUrl ? normalizeDomain(enterpriseUrl) : null;
	if (domain) return `https://copilot-api.${domain}`;
	return "https://api.individual.githubcopilot.com";
}

interface ProviderTemplate {
	displayName: string;
	apiKey?: string;
	usesCallbackServer?: boolean;
	buildOAuth?(index: number): Omit<OAuthProviderInterface, "id">;
	buildModifyModels?(providerName: string): OAuthProviderInterface["modifyModels"];
}

const PROVIDER_TEMPLATES: Record<string, ProviderTemplate> = {
	anthropic: {
		displayName: "Anthropic (Claude Pro/Max)",
		buildOAuth(index: number) {
			return flowBackedOAuth("anthropic", `Anthropic #${index}`);
		},
	},

	"openai-codex": {
		displayName: "ChatGPT Plus/Pro (Codex)",
		usesCallbackServer: true,
		buildOAuth(index: number) {
			return flowBackedOAuth("openai-codex", `ChatGPT Codex #${index}`, {
				usesCallbackServer: true,
			});
		},
	},

	"github-copilot": {
		displayName: "GitHub Copilot",
		buildOAuth(index: number) {
			return flowBackedOAuth("github-copilot", `GitHub Copilot #${index}`);
		},
		buildModifyModels(providerName: string) {
			return (models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[] => {
				const creds = credentials as CopilotCredentials;
				const baseUrl = getGitHubCopilotBaseUrl(creds.access, creds.enterpriseUrl);
				return models.map((m) =>
					m.provider === providerName ? { ...m, baseUrl } : m,
				);
			};
		},
	},

	"google-gemini-cli": {
		displayName: "Google Cloud Code Assist",
		usesCallbackServer: true,
		buildOAuth(index: number) {
			return flowBackedOAuth("google-gemini-cli", `Google Cloud Code Assist #${index}`, {
				usesCallbackServer: true,
			});
		},
	},

	"google-antigravity": {
		displayName: "Antigravity",
		usesCallbackServer: true,
		buildOAuth(index: number) {
			return flowBackedOAuth("google-antigravity", `Antigravity #${index}`, {
				usesCallbackServer: true,
			});
		},
	},

	minimax: {
		displayName: "MiniMax (Global)",
		apiKey: "$MINIMAX_API_KEY",
	},

	"minimax-cn": {
		displayName: "MiniMax (China)",
		apiKey: "$MINIMAX_CN_API_KEY",
	},
};

const SUPPORTED_PROVIDERS = Object.keys(PROVIDER_TEMPLATES);

// ==========================================================================
// Built-in quota checking
// ==========================================================================

const DEFAULT_CODEX_USAGE_BASE_URL = "https://chatgpt.com/backend-api";
const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const GOOGLE_GEMINI_QUOTA_ENDPOINT = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";
const GOOGLE_ANTIGRAVITY_QUOTA_ENDPOINTS = [
	"https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:fetchAvailableModels",
	"https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
] as const;
const GOOGLE_GEMINI_HEADERS = {
	"User-Agent": "google-api-nodejs-client/9.15.1",
	"X-Goog-Api-Client": "gl-node/22.17.0",
};
const GOOGLE_ANTIGRAVITY_HEADERS = {
	"User-Agent": "antigravity/1.11.9 windows/amd64",
	"X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
	"Client-Metadata": JSON.stringify({
		ideType: "IDE_UNSPECIFIED",
		platform: "PLATFORM_UNSPECIFIED",
		pluginType: "GEMINI",
	}),
};
const GOOGLE_ANTIGRAVITY_HIDDEN_MODELS = new Set(["tab_flash_lite_preview"]);
const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const OPENAI_PROFILE_CLAIM = "https://api.openai.com/profile";

type QuotaStatusKind = "ready" | "watch" | "low" | "blocked" | "error" | "missing-auth";

interface AuthStorageEntry {
	type?: string;
	access?: string;
	refresh?: string;
	expires?: number;
	accountId?: string;
	projectId?: string;
	[key: string]: unknown;
}

/**
 * Compatibility shim for pi >= 0.79 (model-runtime refactor).
 *
 * `ModelRegistry.authStorage` was removed in pi commit 9993c9690
 * ("replace model registry with model runtime"), shipped in 0.84.x. This
 * extension used it as a *synchronous* credential store. The replacements
 * on ModelRegistry are:
 *
 *   hasAuth(p) -> getProviderAuthStatus(p).configured   (sync, exists)
 *   get(p)     -> NOT getProviderAuth(p). That returns a resolved
 *                 AuthResult ({ auth: { apiKey, headers } }), not the raw
 *                 stored credential, and it is async. The raw OAuth
 *                 credential this extension needs (access/refresh/expires)
 *                 comes from readStoredCredential(), which is synchronous
 *                 and reads auth.json directly.
 *   set(p, c)  -> no ModelRegistry method: write auth.json and refresh.
 *   logout(p)  -> ModelRuntime.logout() (upstream's route, reached through the
 *                 registry's `runtime` field) when present; otherwise edit
 *                 auth.json and ask the registry to refresh.
 *
 * Keeping hasAuth/get synchronous avoids turning ~30 call sites async. logout
 * returns a Promise because the runtime route is async; the file route has
 * finished by the time it returns.
 */
interface AuthCompat {
	hasAuth(provider: string): boolean;
	get(provider: string): AuthStorageEntry | undefined;
	set(provider: string, credential: AuthStorageEntry): Promise<void>;
	logout(provider: string): Promise<void>;
}

function authJsonPath(): string {
	return join(getAgentDir(), "auth.json");
}

function createAuthCompat(modelRegistry: ExtensionContext["modelRegistry"]): AuthCompat {
	const runtime = (modelRegistry as unknown as { runtime?: { logout?(provider: string): Promise<void> } }).runtime;
	return {
		hasAuth(provider: string): boolean {
			try {
				return modelRegistry.getProviderAuthStatus(provider).configured === true;
			} catch {
				return false;
			}
		},
		get(provider: string): AuthStorageEntry | undefined {
			return readStoredCredential(provider) as AuthStorageEntry | undefined;
		},
		// Written under pi's auth.json lock, so a concurrent refresh of another
		// account (pi or scripts/keepalive.mjs) is never overwritten.
		async set(provider: string, credential: AuthStorageEntry): Promise<void> {
			await updateAuthJson(authJsonPath(), (data: Record<string, unknown>) => {
				data[provider] = credential;
			});
			void modelRegistry.refresh({ providers: [provider] });
		},
		async logout(provider: string): Promise<void> {
			if (typeof runtime?.logout === "function") return runtime.logout(provider);
			const changed = await updateAuthJson(authJsonPath(), (data: Record<string, unknown>) => {
				if (!(provider in data)) return false;
				delete data[provider];
			});
			if (changed) void modelRegistry.refresh({ providers: [provider] });
		},
	};
}

/**
 * Last registry any context handed us. The tier-preserving chain hop asks it
 * whether a mapped model exists (resolveTierEquivalent), and failover code has
 * no ctx at that depth.
 */
let registryRef: ExtensionContext["modelRegistry"] | undefined;

// pi.setModel applies the settings default thinking level; an account switch must keep the session's level.
async function setModelKeepThinking(pi: ExtensionAPI, model: Parameters<ExtensionAPI["setModel"]>[0]): Promise<boolean> {
	const level = pi.getThinkingLevel();
	const success = await pi.setModel(model);
	if (success) pi.setThinkingLevel(level);
	return success;
}

function getAuthStorage(ctx: ExtensionContext | ExtensionCommandContext): AuthCompat {
	registryRef = ctx.modelRegistry;
	return createAuthCompat(ctx.modelRegistry);
}

type SubscriptionLoginResult =
	| { ok: true }
	| { ok: false; cancelled: boolean; error?: string };

function loginWasCancelled(error: unknown): boolean {
	return error instanceof Error && (error.message === "Login cancelled" || error.name === "AbortError");
}

/** Start and persist the selected cloned provider's OAuth flow directly. */
async function loginSubscription(ctx: ExtensionCommandContext, entry: SubEntry): Promise<boolean> {
	if (!ctx.hasUI) {
		ctx.ui.notify("Subscription login requires interactive UI.", "error");
		return false;
	}

	const providerName = subProviderName(entry);
	const displayName = subDisplayName(entry);
	const oauth = PROVIDER_TEMPLATES[entry.provider]?.buildOAuth?.(entry.index);
	if (!oauth) {
		ctx.ui.notify(`No OAuth flow is available for ${displayName}.`, "error");
		return false;
	}

	const result = await ctx.ui.custom<SubscriptionLoginResult>((tui, _theme, _keybindings, done) => {
		let finished = false;
		const finish = (value: SubscriptionLoginResult): void => {
			if (finished) return;
			finished = true;
			done(value);
		};

		const dialog = new LoginDialogComponent(
			tui,
			providerName,
			(_success, message) => finish({ ok: false, cancelled: true, error: message }),
			displayName,
		);

		void (async () => {
			try {
				const credential = await oauth.login({
					onAuth: (info) => dialog.showAuth(info.url, info.instructions),
					onDeviceCode: (info) => {
						dialog.showDeviceCode(info);
						dialog.showWaiting("Waiting for authentication...");
					},
					onPrompt: (prompt) => dialog.showPrompt(prompt.message, prompt.placeholder),
					onProgress: (message) => dialog.showProgress(message),
					onManualCodeInput: () => dialog.showManualInput("Paste the authorization code"),
					onSelect: async (prompt) => {
						const labels = prompt.options.map((option) => option.label);
						const selected = await ctx.ui.select(prompt.message, labels);
						return prompt.options.find((option) => option.label === selected)?.id;
					},
					signal: dialog.signal,
				});
				await getAuthStorage(ctx).set(providerName, { ...credential, type: "oauth" });
				finish({ ok: true });
			} catch (error) {
				finish({
					ok: false,
					cancelled: loginWasCancelled(error) || dialog.signal.aborted,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();

		return dialog;
	});

	if (result.ok) {
		ctx.ui.notify(`Logged in to ${displayName}`, "info");
		return true;
	}
	if (!result.cancelled) {
		ctx.ui.notify(`Login failed for ${displayName}: ${result.error ?? "Unknown error"}`, "error");
	}
	return false;
}

interface QuotaAccount {
	providerName: string;
	baseProvider: string;
	displayName: string;
	auth?: AuthStorageEntry;
}

interface QuotaCheckResult {
	account: QuotaAccount;
	kind: QuotaStatusKind;
	summary: string;
	details: string[];
	score: number;
	/** Percent left in the 5-hour window, when the provider reports one. */
	fiveHourLeft?: number;
	/** Percent left in the weekly window, when the provider reports one. */
	weeklyLeft?: number;
	/** When the weekly window resets, epoch seconds. */
	weeklyResetAt?: number;
}

interface ProviderQuotaChecker {
	baseProvider: string;
	check(account: QuotaAccount, signal?: AbortSignal): Promise<QuotaCheckResult>;
}

interface CodexUsageWindow {
	usedPercent: number;
	windowSeconds: number;
	resetAt?: number;
}

interface CodexUsageSnapshot {
	planType: string;
	email: string;
	fiveHour?: CodexUsageWindow;
	weekly?: CodexUsageWindow;
}

interface GoogleGeminiQuotaResponse {
	buckets?: Array<{
		modelId?: string;
		remainingFraction?: number;
		resetTime?: string;
	}>;
}

interface GoogleAntigravityQuotaResponse {
	models?: Record<
		string,
		{
			displayName?: string;
			model?: string;
			isInternal?: boolean;
			quotaInfo?: {
				remainingFraction?: number;
				resetTime?: string;
			};
		}
	>;
}

interface GoogleQuotaModelSnapshot {
	model: string;
	remainingPercent?: number;
	resetAt?: number;
}

interface GoogleQuotaAccountSnapshot {
	endpoint: string;
	projectId?: string;
	models: GoogleQuotaModelSnapshot[];
	worstRemainingPercent?: number;
}

function decodeJwtPayload(token: string): Record<string, unknown> {
	const parts = token.split(".");
	if (parts.length < 2) return {};
	try {
		return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
	} catch {
		return {};
	}
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function getCodexTokenMetadata(accessToken: string): {
	accountId?: string;
	planType?: string;
	email?: string;
} {
	const payload = decodeJwtPayload(accessToken);
	const auth = getRecord(payload[OPENAI_AUTH_CLAIM]);
	const profile = getRecord(payload[OPENAI_PROFILE_CLAIM]);
	const accountId = typeof auth?.chatgpt_account_id === "string" ? auth.chatgpt_account_id : undefined;
	const planType = typeof auth?.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type : undefined;
	const email = typeof profile?.email === "string" ? profile.email : undefined;
	return { accountId, planType, email };
}

function normalizeCodexUsageWindow(window: unknown): CodexUsageWindow | undefined {
	const raw = getRecord(window);
	if (!raw) return undefined;
	const usedPercent = typeof raw.used_percent === "number" ? raw.used_percent : 0;
	const windowSeconds = typeof raw.limit_window_seconds === "number" ? raw.limit_window_seconds : 0;
	const resetAt = typeof raw.reset_at === "number" ? raw.reset_at : undefined;
	return {
		usedPercent,
		windowSeconds,
		resetAt,
	};
}

function matchesUsageWindow(window: CodexUsageWindow | undefined, expectedSeconds: number): boolean {
	if (!window) return false;
	return Math.abs(window.windowSeconds - expectedSeconds) <= 120;
}

function parseCodexUsageSnapshot(data: unknown): CodexUsageSnapshot {
	const raw = getRecord(data);
	const rateLimit = getRecord(raw?.rate_limit);
	const windows = [
		normalizeCodexUsageWindow(rateLimit?.primary_window),
		normalizeCodexUsageWindow(rateLimit?.secondary_window),
	].filter((window): window is CodexUsageWindow => Boolean(window));
	const fiveHour = windows.find((window) => matchesUsageWindow(window, 5 * 60 * 60));
	const weekly = windows.find((window) => matchesUsageWindow(window, 7 * 24 * 60 * 60));
	return {
		planType: typeof raw?.plan_type === "string" ? raw.plan_type : "unknown",
		email: typeof raw?.email === "string" ? raw.email : "",
		fiveHour,
		weekly,
	};
}

function getCodexWindowRemaining(window: CodexUsageWindow | undefined): number | undefined {
	if (!window) return undefined;
	return Math.max(0, Math.min(100, 100 - window.usedPercent));
}

function formatResetShort(resetAt?: number): string {
	if (!resetAt) return "--";
	const diffMs = resetAt * 1000 - Date.now();
	if (diffMs <= 0) return "now";
	const totalMinutes = Math.round(diffMs / 60000);
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return `~${days}d`;
	if (hours > 0) return `~${hours}h`;
	return `~${minutes}m`;
}

function formatResetLong(resetAt?: number): string {
	if (!resetAt) return "unknown";
	const diffMs = resetAt * 1000 - Date.now();
	if (diffMs <= 0) return "now";
	const totalMinutes = Math.round(diffMs / 60000);
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return `in ${days}d ${hours}h`;
	if (hours > 0) return `in ${hours}h ${minutes}m`;
	return `in ${minutes}m`;
}

function formatRemainingPercent(value: number | undefined): string {
	if (value === undefined) return "--";
	return `${Math.round(value)}%`;
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

function parseIsoTimestampSeconds(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) return undefined;
	return Math.floor(parsed / 1000);
}

async function readResponseError(response: Response): Promise<string> {
	const raw = await response.text();
	if (response.status === 401) {
		return "Unauthorized - log in again";
	}
	if (!raw) {
		return `HTTP ${response.status}`;
	}
	try {
		const parsed = JSON.parse(raw) as {
			error?: { message?: string };
			message?: string;
		};
		const message = parsed.error?.message || parsed.message;
		if (message) return `HTTP ${response.status}: ${message}`;
	} catch {
		// ignore JSON parse errors and fall back to raw text
	}
	return `HTTP ${response.status}: ${raw}`;
}

function classifyCodexQuotaKind(snapshot: CodexUsageSnapshot): {
	kind: QuotaStatusKind;
	score: number;
} {
	return classifyQuotaBottleneck(
		getCodexWindowRemaining(snapshot.fiveHour),
		getCodexWindowRemaining(snapshot.weekly),
	);
}

/** Bottleneck of the remaining 5-hour and weekly percentages. */
function classifyQuotaBottleneck(fiveHourLeft: number | undefined, weeklyLeft: number | undefined): {
	kind: QuotaStatusKind;
	score: number;
} {
	const values = [fiveHourLeft, weeklyLeft].filter((value): value is number => value !== undefined);
	if (values.length === 0) {
		return { kind: "error", score: 0 };
	}
	const bottleneck = Math.min(...values);
	if (bottleneck <= 5) return { kind: "blocked", score: bottleneck };
	if (bottleneck <= 15) return { kind: "low", score: bottleneck };
	if (bottleneck <= 30) return { kind: "watch", score: bottleneck };
	return { kind: "ready", score: bottleneck };
}

/**
 * quota-first ranking: the member whose weekly quota is worth most per hour
 * before it resets, because what it does not spend by then is lost. A member
 * under 10% of its 5-hour window or 5% of its week is skipped, and so is one
 * that does not report both windows and the weekly reset. Returns undefined
 * when no member qualifies. Ties keep the order given.
 */
function pickExpiringFirst(results: QuotaCheckResult[], nowMs: number): string | undefined {
	let best: string | undefined;
	let bestRate = -Infinity;
	for (const result of results) {
		if (result.kind === "error" || result.kind === "missing-auth") continue;
		const { fiveHourLeft, weeklyLeft, weeklyResetAt } = result;
		if (fiveHourLeft === undefined || weeklyLeft === undefined || weeklyResetAt === undefined) continue;
		if (fiveHourLeft < 10 || weeklyLeft < 5) continue;
		const hoursLeft = Math.max((weeklyResetAt * 1000 - nowMs) / 3_600_000, 1);
		const rate = weeklyLeft / hoursLeft;
		if (rate > bestRate) {
			bestRate = rate;
			best = result.account.providerName;
		}
	}
	return best;
}

function formatQuotaKind(kind: QuotaStatusKind): string {
	switch (kind) {
		case "ready":
			return "ready";
		case "watch":
			return "watch";
		case "low":
			return "low";
		case "blocked":
			return "blocked";
		case "missing-auth":
			return "not logged in";
		default:
			return "error";
	}
}

function compareQuotaResults(left: QuotaCheckResult, right: QuotaCheckResult): number {
	const rank = (kind: QuotaStatusKind): number => {
		switch (kind) {
			case "ready":
				return 0;
			case "watch":
				return 1;
			case "low":
				return 2;
			case "blocked":
				return 3;
			case "error":
				return 4;
			case "missing-auth":
				return 5;
		}
	};
	return rank(left.kind) - rank(right.kind)
		|| right.score - left.score
		|| left.account.displayName.localeCompare(right.account.displayName);
}

function getQuotaStatusGlyph(kind: QuotaStatusKind): string {
	switch (kind) {
		case "ready":
			return "✓";
		case "watch":
			return "◔";
		case "low":
			return "!";
		case "blocked":
			return "✕";
		case "missing-auth":
			return "○";
		default:
			return "?";
	}
}

function formatQuotaOverview(results: QuotaCheckResult[]): string {
	const counts = {
		ready: 0,
		watch: 0,
		low: 0,
		blocked: 0,
		error: 0,
		missingAuth: 0,
	};

	for (const result of results) {
		switch (result.kind) {
			case "ready":
				counts.ready++;
				break;
			case "watch":
				counts.watch++;
				break;
			case "low":
				counts.low++;
				break;
			case "blocked":
				counts.blocked++;
				break;
			case "missing-auth":
				counts.missingAuth++;
				break;
			default:
				counts.error++;
		}
	}

	const parts = [`${results.length} ${results.length === 1 ? "account" : "accounts"}`];
	if (counts.ready > 0) parts.push(`${counts.ready} ready`);
	if (counts.watch > 0) parts.push(`${counts.watch} watch`);
	if (counts.low > 0) parts.push(`${counts.low} low`);
	if (counts.blocked > 0) parts.push(`${counts.blocked} blocked`);
	if (counts.error > 0) parts.push(`${counts.error} error`);
	if (counts.missingAuth > 0) parts.push(`${counts.missingAuth} not logged in`);

	const best = results[0];
	if (best) {
		parts.push(`best now: ${best.account.displayName}`);
	}

	return parts.join(" • ");
}

function formatQuotaCurrentHint(
	results: QuotaCheckResult[],
	currentProviderName: string | undefined,
): string | undefined {
	if (!currentProviderName) return undefined;

	const current = results.find((result) => result.account.providerName === currentProviderName);
	if (!current) return undefined;

	let hint = `Current: ${current.account.displayName} is ${formatQuotaKind(current.kind)}`;
	const best = results[0];
	if (best && best.account.providerName !== current.account.providerName) {
		hint += ` • best available: ${best.account.displayName}`;
	}
	if (current.kind !== "ready") {
		hint += " • snapshot only: auto-switch happens after a runtime rate-limit error";
	}
	return hint;
}

function buildQuotaSelectItems(
	results: QuotaCheckResult[],
	currentProviderName: string | undefined,
): SelectItem[] {
	const bestProviderName = results[0]?.account.providerName;
	return results.map((result) => {
		const badges: string[] = [];
		if (result.account.providerName === currentProviderName) badges.push("current");
		if (result.account.providerName === bestProviderName) badges.push("best now");
		const badgeSuffix = badges.length > 0 ? ` • ${badges.join(" • ")}` : "";

		return {
			value: result.account.providerName,
			label: `${getQuotaStatusGlyph(result.kind)} ${result.account.displayName}`,
			description: `${result.summary}${badgeSuffix}`,
		};
	});
}

function getWrappedSelectIndex(items: SelectItem[], value: string | undefined): number {
	if (!value) return 0;
	const index = items.findIndex((item) => item.value === value);
	return index >= 0 ? index : 0;
}

async function showWrappedSelect(
	ctx: ExtensionCommandContext,
	options: {
		title: string;
		items: SelectItem[];
		subtitle?: string;
		initialValue?: string;
		confirmHint?: string;
		cancelHint?: string;
	},
): Promise<string | undefined> {
	if (options.items.length === 0) return undefined;

	if (!ctx.hasUI) {
		const renderedItems = options.items.map((item) =>
			item.description ? `${item.label} — ${item.description}` : item.label,
		);
		const selected = await ctx.ui.select(options.title, renderedItems);
		if (!selected) return undefined;
		const index = renderedItems.indexOf(selected);
		return index >= 0 ? options.items[index]?.value : undefined;
	}

	const confirmHint = options.confirmHint || "select";
	const cancelHint = options.cancelHint || "close";

	const selectedValue = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		const container = new Container();
		const footer = [
			keyHint("tui.select.confirm", confirmHint),
			keyHint("tui.select.cancel", cancelHint),
		].join(" • ");

		container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		container.addChild(new Text(theme.fg("accent", theme.bold(options.title))));
		if (options.subtitle) {
			container.addChild(new Text(theme.fg("dim", options.subtitle)));
		}

		const selectList = new SelectList(options.items, Math.min(options.items.length, 10), {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		});
		selectList.setSelectedIndex(getWrappedSelectIndex(options.items, options.initialValue));
		selectList.onSelect = (item) => done(item.value);
		selectList.onCancel = () => done(null);
		container.addChild(selectList);
		container.addChild(new Text(theme.fg("dim", footer)));
		container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

		return {
			render(width: number) {
				return container.render(width);
			},
			invalidate() {
				container.invalidate();
			},
			handleInput(data: string) {
				const current = selectList.getSelectedItem();
				const currentIndex = current
					? options.items.findIndex((item) => item.value === current.value)
					: 0;

				if (matchesKey(data, Key.up) && options.items.length > 1 && currentIndex === 0) {
					selectList.setSelectedIndex(options.items.length - 1);
					tui.requestRender();
					return;
				}

				if (
					matchesKey(data, Key.down)
					&& options.items.length > 1
					&& currentIndex === options.items.length - 1
				) {
					selectList.setSelectedIndex(0);
					tui.requestRender();
					return;
				}

				selectList.handleInput(data);
				tui.requestRender();
			},
		};
	});

	return selectedValue ?? undefined;
}

async function runQuotaChecks(
	accounts: QuotaAccount[],
	signal?: AbortSignal,
): Promise<QuotaCheckResult[]> {
	const results = await Promise.all(accounts.map(async (account) => {
		const checker = PROVIDER_QUOTA_CHECKERS.find(
			(candidate) => candidate.baseProvider === account.baseProvider,
		);
		if (!checker) return undefined;
		return checker.check(account, signal);
	}));

	return results
		.filter((result): result is QuotaCheckResult => Boolean(result))
		.sort(compareQuotaResults);
}

async function loadQuotaResults(
	ctx: ExtensionCommandContext,
	accounts: QuotaAccount[],
): Promise<QuotaCheckResult[] | null> {
	if (!ctx.hasUI) {
		return runQuotaChecks(accounts);
	}

	return ctx.ui.custom<QuotaCheckResult[] | null>((tui, theme, _kb, done) => {
		const loader = new BorderedLoader(
			tui,
			theme,
			`Checking limits across ${accounts.length} ${accounts.length === 1 ? "account" : "accounts"}...`,
		);
		loader.onAbort = () => done(null);

		runQuotaChecks(accounts, loader.signal)
			.then(done)
			.catch((error) => {
				if (loader.signal.aborted) {
					done(null);
					return;
				}
				console.error("Failed to load quota checks", error);
				done(null);
			});

		return loader;
	});
}

async function selectQuotaResult(
	ctx: ExtensionCommandContext,
	results: QuotaCheckResult[],
	preferredProviderName?: string,
): Promise<QuotaCheckResult | undefined> {
	const currentProviderName = preferredProviderName || ctx.model?.provider;
	const selectedProviderName = await showWrappedSelect(ctx, {
		title: "Subscription Limits",
		subtitle: [
			"Select an account to inspect its full quota windows.",
			formatQuotaOverview(results),
			formatQuotaCurrentHint(results, currentProviderName),
		].filter(Boolean).join("\n"),
		items: buildQuotaSelectItems(results, currentProviderName),
		initialValue: currentProviderName,
		confirmHint: "inspect",
		cancelHint: "close",
	});
	if (!selectedProviderName) return undefined;
	return results.find((result) => result.account.providerName === selectedProviderName);
}

function normalizeGoogleRemainingPercent(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.max(0, Math.min(100, Math.round(value * 100)));
}

function getGoogleProjectId(account: QuotaAccount, auth: AuthStorageEntry): string | undefined {
	if (typeof auth.projectId === "string" && auth.projectId.length > 0) {
		return auth.projectId;
	}

	if (account.baseProvider === "google-antigravity") {
		const projectId = process.env.GOOGLE_ANTIGRAVITY_PROJECT_ID || process.env.GOOGLE_ANTIGRAVITY_PROJECT;
		if (projectId) return projectId;
	}

	const projectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID;
	return projectId || undefined;
}

function updateGoogleQuotaModel(
	modelsByName: Map<string, GoogleQuotaModelSnapshot>,
	model: string,
	remainingPercent: number | undefined,
	resetAt: number | undefined,
): void {
	const existing = modelsByName.get(model);
	if (!existing) {
		modelsByName.set(model, { model, remainingPercent, resetAt });
		return;
	}

	let next = existing;
	if (remainingPercent !== undefined) {
		if (existing.remainingPercent === undefined || remainingPercent < existing.remainingPercent) {
			next = { ...next, remainingPercent };
		}
	}
	if (resetAt !== undefined) {
		if (next.resetAt === undefined || resetAt < next.resetAt) {
			next = { ...next, resetAt };
		}
	}
	if (next !== existing) {
		modelsByName.set(model, next);
	}
}

function buildGoogleQuotaSnapshot(
	endpoint: string,
	projectId: string | undefined,
	modelsByName: Map<string, GoogleQuotaModelSnapshot>,
): GoogleQuotaAccountSnapshot {
	const models = [...modelsByName.values()];
	const remainingPercents = models
		.map((model) => model.remainingPercent)
		.filter((value): value is number => value !== undefined);
	const worstRemainingPercent = remainingPercents.length > 0
		? Math.min(...remainingPercents)
		: undefined;

	return {
		endpoint,
		projectId,
		models,
		worstRemainingPercent,
	};
}

function getGoogleGeminiModelLabel(modelId: string | undefined): string {
	if (!modelId) return "unknown";
	const normalized = modelId.toLowerCase();
	if (normalized.includes("pro")) return "Pro";
	if (normalized.includes("flash")) return "Flash";
	return modelId;
}

function parseGoogleGeminiQuotaSnapshot(
	data: unknown,
	projectId: string | undefined,
): GoogleQuotaAccountSnapshot {
	const raw = getRecord(data) as GoogleGeminiQuotaResponse | undefined;
	const buckets = Array.isArray(raw?.buckets) ? raw.buckets : [];
	const modelsByName = new Map<string, GoogleQuotaModelSnapshot>();

	for (const bucketValue of buckets) {
		const bucket = getRecord(bucketValue);
		const model = getGoogleGeminiModelLabel(
			typeof bucket?.modelId === "string" ? bucket.modelId : undefined,
		);
		const remainingPercent = normalizeGoogleRemainingPercent(bucket?.remainingFraction);
		const resetAt = typeof bucket?.resetTime === "string"
			? parseIsoTimestampSeconds(bucket.resetTime)
			: undefined;
		if (remainingPercent === undefined && resetAt === undefined) continue;
		updateGoogleQuotaModel(modelsByName, model, remainingPercent, resetAt);
	}

	return buildGoogleQuotaSnapshot(GOOGLE_GEMINI_QUOTA_ENDPOINT, projectId, modelsByName);
}

function parseGoogleAntigravityQuotaSnapshot(
	data: unknown,
	endpoint: string,
	projectId: string | undefined,
): GoogleQuotaAccountSnapshot {
	const raw = getRecord(data) as GoogleAntigravityQuotaResponse | undefined;
	const rawModels = getRecord(raw?.models);
	const modelsByName = new Map<string, GoogleQuotaModelSnapshot>();

	if (rawModels) {
		for (const [modelKey, modelValue] of Object.entries(rawModels)) {
			const model = getRecord(modelValue);
			if (model?.isInternal === true) continue;
			if (GOOGLE_ANTIGRAVITY_HIDDEN_MODELS.has(modelKey.toLowerCase())) continue;
			const displayName = typeof model?.displayName === "string" && model.displayName.length > 0
				? model.displayName
				: typeof model?.model === "string" && model.model.length > 0
					? model.model
					: modelKey;
			if (GOOGLE_ANTIGRAVITY_HIDDEN_MODELS.has(displayName.toLowerCase())) continue;
			const quotaInfo = getRecord(model?.quotaInfo);
			const remainingPercent = normalizeGoogleRemainingPercent(quotaInfo?.remainingFraction);
			const resetAt = typeof quotaInfo?.resetTime === "string"
				? parseIsoTimestampSeconds(quotaInfo.resetTime)
				: undefined;
			if (remainingPercent === undefined && resetAt === undefined) continue;
			updateGoogleQuotaModel(modelsByName, displayName, remainingPercent, resetAt);
		}
	}

	return buildGoogleQuotaSnapshot(endpoint, projectId, modelsByName);
}

function classifyGoogleQuotaKind(snapshot: GoogleQuotaAccountSnapshot): {
	kind: QuotaStatusKind;
	score: number;
} {
	const bottleneck = snapshot.worstRemainingPercent;
	if (bottleneck === undefined) {
		return { kind: "error", score: 0 };
	}
	if (bottleneck <= 5) return { kind: "blocked", score: bottleneck };
	if (bottleneck <= 15) return { kind: "low", score: bottleneck };
	if (bottleneck <= 30) return { kind: "watch", score: bottleneck };
	return { kind: "ready", score: bottleneck };
}

async function resolveGoogleQuotaAccess(
	account: QuotaAccount,
	auth: AuthStorageEntry,
): Promise<{ accessToken: string; projectId?: string }> {
	const projectId = getGoogleProjectId(account, auth);
	const hasFreshAccess = typeof auth.access === "string"
		&& auth.access.length > 0
		&& (typeof auth.expires !== "number" || auth.expires > Date.now() + 60_000);
	if (hasFreshAccess) {
		return { accessToken: auth.access!, projectId };
	}

	if (typeof auth.refresh === "string" && auth.refresh.length > 0) {
		// pi-ai >= 0.84: use the built-in provider OAuth flow to refresh the
		// access token instead of the removed refreshGoogleCloudToken helpers.
		const flow = getBuiltinOAuthFlow(account.baseProvider);
		const credentials = await flow.refresh(
			asOAuthCredential({
				access: auth.access ?? "",
				refresh: auth.refresh,
				expires: auth.expires ?? 0,
				projectId,
			}),
			new AbortController().signal,
		) as GeminiCredentials;
		return {
			accessToken: credentials.access,
			projectId: typeof credentials.projectId === "string" && credentials.projectId.length > 0
				? credentials.projectId
				: projectId,
		};
	}

	if (typeof auth.access === "string" && auth.access.length > 0) {
		return { accessToken: auth.access, projectId };
	}

	throw new Error("Missing Google access token. Log in again.");
}

async function fetchGoogleGeminiQuotaSnapshot(
	accessToken: string,
	projectId: string | undefined,
	signal?: AbortSignal,
): Promise<GoogleQuotaAccountSnapshot> {
	const response = await fetch(GOOGLE_GEMINI_QUOTA_ENDPOINT, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			Accept: "application/json",
			"Content-Type": "application/json",
			...GOOGLE_GEMINI_HEADERS,
		},
		body: "{}",
		signal,
	});
	if (!response.ok) {
		throw new Error(await readResponseError(response));
	}
	return parseGoogleGeminiQuotaSnapshot(await response.json(), projectId);
}

async function fetchGoogleAntigravityQuotaSnapshot(
	accessToken: string,
	projectId: string | undefined,
	signal?: AbortSignal,
): Promise<GoogleQuotaAccountSnapshot> {
	let lastError = "Google quota lookup failed";

	for (const endpoint of GOOGLE_ANTIGRAVITY_QUOTA_ENDPOINTS) {
		const response = await fetch(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
				"Content-Type": "application/json",
				...GOOGLE_ANTIGRAVITY_HEADERS,
			},
			body: JSON.stringify(projectId ? { project: projectId } : {}),
			signal,
		});
		if (response.ok) {
			return parseGoogleAntigravityQuotaSnapshot(await response.json(), endpoint, projectId);
		}
		lastError = await readResponseError(response);
	}

	throw new Error(lastError);
}

function getGoogleQuotaBucketLabel(account: QuotaAccount, count: number): string {
	if (account.baseProvider === "google-gemini-cli") {
		return `${count} ${count === 1 ? "family" : "families"}`;
	}
	return `${count} ${count === 1 ? "model" : "models"}`;
}

function buildGoogleQuotaErrorDetails(
	account: QuotaAccount,
	message: string,
	projectId?: string,
): string[] {
	const details = [
		`account: ${account.displayName}`,
		`provider: ${account.providerName}`,
		"status: error",
	];
	if (projectId) {
		details.push(`project: ${projectId}`);
	}
	details.push(`details: ${message}`);

	if (/401|unauthorized/i.test(message)) {
		details.push("login: use /subs login or /login to authenticate this account again");
		return details;
	}

	if (/403|permission/i.test(message)) {
		if (account.baseProvider === "google-gemini-cli") {
			details.push(
				"hint: Google Cloud Code Assist rejected quota access for this account; try /subs login again and verify this account still has Gemini quota access",
			);
		} else {
			details.push(
				"hint: Google rejected this Antigravity quota request; verify the saved project/account pairing is still valid and try /subs login again",
			);
		}
	}

	return details;
}

function formatGoogleQuotaDetails(
	account: QuotaAccount,
	snapshot: GoogleQuotaAccountSnapshot,
	kind: QuotaStatusKind,
): string[] {
	const details = [
		`account: ${account.displayName}`,
		`provider: ${account.providerName}`,
		`status: ${formatQuotaKind(kind)}`,
	];
	if (snapshot.projectId) {
		details.push(`project: ${snapshot.projectId}`);
	}
	if (snapshot.worstRemainingPercent !== undefined) {
		details.push(`bottleneck: ${formatRemainingPercent(snapshot.worstRemainingPercent)} left`);
	}
	for (const model of [...snapshot.models].sort((left, right) => {
		const leftPercent = left.remainingPercent ?? 101;
		const rightPercent = right.remainingPercent ?? 101;
		return leftPercent - rightPercent || left.model.localeCompare(right.model);
	})) {
		details.push(
			`${model.model}: ${formatRemainingPercent(model.remainingPercent)} left, resets ${formatResetLong(model.resetAt)}`,
		);
	}
	details.push(`endpoint: ${snapshot.endpoint}`);
	return details;
}

async function checkGoogleQuotaAccount(
	account: QuotaAccount,
	fetchSnapshot: (
		accessToken: string,
		projectId: string | undefined,
		signal?: AbortSignal,
	) => Promise<GoogleQuotaAccountSnapshot>,
	signal?: AbortSignal,
): Promise<QuotaCheckResult> {
	const auth = account.auth;
	if (!auth || auth.type !== "oauth") {
		return {
			account,
			kind: "missing-auth",
			summary: "not logged in",
			details: [
				`account: ${account.displayName}`,
				`provider: ${account.providerName}`,
				"status: not logged in",
				"login: use /subs login or /login to authenticate this account",
			],
			score: 0,
		};
	}
	if ((typeof auth.access !== "string" || auth.access.length === 0)
		&& (typeof auth.refresh !== "string" || auth.refresh.length === 0)) {
		return {
			account,
			kind: "missing-auth",
			summary: "missing Google tokens",
			details: [
				`account: ${account.displayName}`,
				`provider: ${account.providerName}`,
				"status: not logged in",
				"details: saved Google credentials are missing both access and refresh tokens",
				"login: use /subs login or /login to authenticate this account again",
			],
			score: 0,
		};
	}

	let projectId: string | undefined;

	try {
		const credentials = await resolveGoogleQuotaAccess(account, auth);
		projectId = credentials.projectId;
		const snapshot = await fetchSnapshot(credentials.accessToken, credentials.projectId, signal);
		if (snapshot.models.length === 0 || snapshot.worstRemainingPercent === undefined) {
			return {
				account,
				kind: "error",
				summary: "no model quota data returned",
				details: [
					`account: ${account.displayName}`,
					`provider: ${account.providerName}`,
					"status: error",
					...(projectId ? [`project: ${projectId}`] : []),
					"details: Google returned no usable model quota data",
					`endpoint: ${snapshot.endpoint}`,
				],
				score: 0,
			};
		}

		const classification = classifyGoogleQuotaKind(snapshot);
		return {
			account,
			kind: classification.kind,
			summary: `${getGoogleQuotaBucketLabel(account, snapshot.models.length)} | bottleneck ${formatRemainingPercent(snapshot.worstRemainingPercent)} | ${formatQuotaKind(classification.kind)}`,
			details: formatGoogleQuotaDetails(account, snapshot, classification.kind),
			score: classification.score,
		};
	} catch (error: unknown) {
		if (signal?.aborted || isAbortError(error)) throw error;
		const message = error instanceof Error ? error.message : String(error);
		return {
			account,
			kind: "error",
			summary: message,
			details: buildGoogleQuotaErrorDetails(account, message, projectId),
			score: 0,
		};
	}
}

function normalizeQuotaAllowedProviderNames(cwd: string): string[] | undefined {
	const project = loadProjectConfig(cwd);
	if (!project?.allowedSubs || project.allowedSubs.length === 0) return undefined;
	const normalized = [...new Set(project.allowedSubs.map((value) => value.trim()).filter(Boolean))];
	return normalized.length > 0 ? normalized : undefined;
}

function collectQuotaAccounts(ctx: ExtensionContext): QuotaAccount[] {
	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const allSubs = normalizeEntries(mergeConfigs(config, envEntries));
	const allowedProviderNames = normalizeQuotaAllowedProviderNames(ctx.cwd);
	const allowed = allowedProviderNames ? new Set(allowedProviderNames) : undefined;
	const seen = new Set<string>();
	const accounts: QuotaAccount[] = [];
	const pushAccount = (providerName: string, displayName: string) => {
		if (allowed && !allowed.has(providerName)) return;
		if (seen.has(providerName)) return;
		seen.add(providerName);
		accounts.push({
			providerName,
			baseProvider: getBaseProvider(providerName) || providerName,
			displayName,
			auth: getAuthStorage(ctx).get(providerName) as AuthStorageEntry | undefined,
		});
	};

	for (const checker of PROVIDER_QUOTA_CHECKERS) {
		if (getAuthStorage(ctx).hasAuth(checker.baseProvider)) {
			pushAccount(
				checker.baseProvider,
				getProviderDisplayName(checker.baseProvider, allSubs, config.providerLabels),
			);
		}
		for (const entry of allSubs) {
			if (entry.provider !== checker.baseProvider) continue;
			pushAccount(
				subProviderName(entry),
				getProviderDisplayName(subProviderName(entry), allSubs, config.providerLabels),
			);
		}
	}

	return accounts;
}

const codexQuotaChecker: ProviderQuotaChecker = {
	baseProvider: "openai-codex",
	async check(account: QuotaAccount, signal?: AbortSignal): Promise<QuotaCheckResult> {
		const auth = account.auth;
		if (!auth || auth.type !== "oauth" || typeof auth.access !== "string" || auth.access.length === 0) {
			return {
				account,
				kind: "missing-auth",
				summary: "not logged in",
				details: [
					`account: ${account.displayName}`,
					`provider: ${account.providerName}`,
					"status: not logged in",
					"login: use /subs login or /login to authenticate this account",
				],
				score: 0,
			};
		}

		const tokenMetadata = getCodexTokenMetadata(auth.access);
		const accountId = typeof auth.accountId === "string" && auth.accountId.length > 0
			? auth.accountId
			: tokenMetadata.accountId;
		const baseUrl = (process.env.CHATGPT_BASE_URL || DEFAULT_CODEX_USAGE_BASE_URL).replace(/\/+$/, "");
		const headers = new Headers({
			Authorization: `Bearer ${auth.access}`,
			Accept: "application/json",
			"User-Agent": "pi-multi-pass",
		});
		if (accountId) {
			headers.set("chatgpt-account-id", accountId);
		}

		try {
			const response = await fetch(`${baseUrl}/wham/usage`, {
				method: "GET",
				headers,
				signal,
			});
			if (!response.ok) {
				const error = await readResponseError(response);
				return {
					account,
					kind: "error",
					summary: error,
					details: [
						`account: ${account.displayName}`,
						`provider: ${account.providerName}`,
						`status: error`,
						`details: ${error}`,
					],
					score: 0,
				};
			}

			const snapshot = parseCodexUsageSnapshot(await response.json());
			if (!snapshot.email && tokenMetadata.email) snapshot.email = tokenMetadata.email;
			if ((!snapshot.planType || snapshot.planType === "unknown") && tokenMetadata.planType) {
				snapshot.planType = tokenMetadata.planType;
			}
			const fiveHourLeft = getCodexWindowRemaining(snapshot.fiveHour);
			const weeklyLeft = getCodexWindowRemaining(snapshot.weekly);
			const classification = classifyCodexQuotaKind(snapshot);
			const summary = [
				snapshot.planType !== "unknown" ? snapshot.planType : "plan unknown",
				`5h ${formatRemainingPercent(fiveHourLeft)} (${formatResetShort(snapshot.fiveHour?.resetAt)})`,
				`7d ${formatRemainingPercent(weeklyLeft)} (${formatResetShort(snapshot.weekly?.resetAt)})`,
				formatQuotaKind(classification.kind),
			].join(" | ");
			const details = [
				`account: ${account.displayName}`,
				`provider: ${account.providerName}`,
				`status: ${formatQuotaKind(classification.kind)}`,
				`plan: ${snapshot.planType}`,
			];
			if (snapshot.email) {
				details.push(`email: ${snapshot.email}`);
			}
			details.push(
				`5-hour window: ${formatRemainingPercent(fiveHourLeft)} left, resets ${formatResetLong(snapshot.fiveHour?.resetAt)}`,
				`7-day window: ${formatRemainingPercent(weeklyLeft)} left, resets ${formatResetLong(snapshot.weekly?.resetAt)}`,
				`endpoint: ${baseUrl}/wham/usage`,
			);
			return {
				account,
				kind: classification.kind,
				summary,
				details,
				score: classification.score,
				fiveHourLeft,
				weeklyLeft,
				weeklyResetAt: snapshot.weekly?.resetAt,
			};
		} catch (error: unknown) {
			if (signal?.aborted || isAbortError(error)) throw error;
			const message = error instanceof Error ? error.message : String(error);
			return {
				account,
				kind: "error",
				summary: message,
				details: [
					`account: ${account.displayName}`,
					`provider: ${account.providerName}`,
					"status: error",
					`details: ${message}`,
				],
				score: 0,
			};
		}
	},
};

/** Percent left in one window of the Anthropic usage response (utilization is percent used). */
function getAnthropicWindowLeft(window: unknown): { left: number; resetAt?: number } | undefined {
	if (!window || typeof window !== "object") return undefined;
	const { utilization, resets_at } = window as { utilization?: unknown; resets_at?: unknown };
	if (typeof utilization !== "number" || !Number.isFinite(utilization)) return undefined;
	return {
		left: Math.max(0, Math.min(100, 100 - utilization)),
		resetAt: typeof resets_at === "string" ? parseIsoTimestampSeconds(resets_at) : undefined,
	};
}

const anthropicQuotaChecker: ProviderQuotaChecker = {
	baseProvider: "anthropic",
	async check(account: QuotaAccount, signal?: AbortSignal): Promise<QuotaCheckResult> {
		const failure = (kind: "error" | "missing-auth", message: string, extra: string[] = []): QuotaCheckResult => ({
			account,
			kind,
			summary: message,
			details: [
				`account: ${account.displayName}`,
				`provider: ${account.providerName}`,
				`status: ${formatQuotaKind(kind)}`,
				...extra,
			],
			score: 0,
		});
		const auth = account.auth;
		if (!auth) {
			return failure("missing-auth", "not logged in", [
				"login: use /subs login or /login to authenticate this account",
			]);
		}
		if (auth.type !== "oauth") {
			return failure("error", "usage needs a Claude subscription login", [
				"details: this account uses an API key, which has no usage windows",
			]);
		}

		// auth.json holds an access token that dies within the hour. pi's registry
		// refreshes it; fall back to the stored one when it cannot.
		let token: string | undefined;
		try {
			token = await registryRef?.getApiKeyForProvider?.(account.providerName);
		} catch {
			// fall back to the stored token
		}
		if (!token && typeof auth.access === "string") token = auth.access;
		if (!token) {
			return failure("missing-auth", "not logged in", [
				"login: use /subs login or /login to authenticate this account",
			]);
		}

		try {
			const response = await fetch(ANTHROPIC_USAGE_URL, {
				method: "GET",
				headers: new Headers({
					Authorization: `Bearer ${token}`,
					"anthropic-beta": "oauth-2025-04-20",
					Accept: "application/json",
					"User-Agent": "pi-multi-pass",
				}),
				signal,
			});
			if (!response.ok) {
				const error = await readResponseError(response);
				return failure("error", error, [`details: ${error}`]);
			}

			const body = (await response.json()) as { five_hour?: unknown; seven_day?: unknown };
			const fiveHour = getAnthropicWindowLeft(body.five_hour);
			const weekly = getAnthropicWindowLeft(body.seven_day);
			const classification = classifyQuotaBottleneck(fiveHour?.left, weekly?.left);
			const summary = [
				`5h ${formatRemainingPercent(fiveHour?.left)} (${formatResetShort(fiveHour?.resetAt)})`,
				`7d ${formatRemainingPercent(weekly?.left)} (${formatResetShort(weekly?.resetAt)})`,
				formatQuotaKind(classification.kind),
			].join(" | ");
			return {
				account,
				kind: classification.kind,
				summary,
				details: [
					`account: ${account.displayName}`,
					`provider: ${account.providerName}`,
					`status: ${formatQuotaKind(classification.kind)}`,
					`5-hour window: ${formatRemainingPercent(fiveHour?.left)} left, resets ${formatResetLong(fiveHour?.resetAt)}`,
					`7-day window: ${formatRemainingPercent(weekly?.left)} left, resets ${formatResetLong(weekly?.resetAt)}`,
					`endpoint: ${ANTHROPIC_USAGE_URL}`,
				],
				score: classification.score,
				fiveHourLeft: fiveHour?.left,
				weeklyLeft: weekly?.left,
				weeklyResetAt: weekly?.resetAt,
			};
		} catch (error: unknown) {
			if (signal?.aborted || isAbortError(error)) throw error;
			const message = error instanceof Error ? error.message : String(error);
			return failure("error", message, [`details: ${message}`]);
		}
	},
};

const googleGeminiCliQuotaChecker: ProviderQuotaChecker = {
	baseProvider: "google-gemini-cli",
	async check(account: QuotaAccount, signal?: AbortSignal): Promise<QuotaCheckResult> {
		return checkGoogleQuotaAccount(account, fetchGoogleGeminiQuotaSnapshot, signal);
	},
};

const googleAntigravityQuotaChecker: ProviderQuotaChecker = {
	baseProvider: "google-antigravity",
	async check(account: QuotaAccount, signal?: AbortSignal): Promise<QuotaCheckResult> {
		return checkGoogleQuotaAccount(account, fetchGoogleAntigravityQuotaSnapshot, signal);
	},
};

// Google checkers are retained for reference but not registered: pi 0.84.4
// exposes no google-gemini-cli / google-antigravity provider, so no such
// subscription can exist to check.
const PROVIDER_QUOTA_CHECKERS: ProviderQuotaChecker[] = [codexQuotaChecker, anthropicQuotaChecker];
void googleGeminiCliQuotaChecker;
void googleAntigravityQuotaChecker;

async function showQuotaDetails(
	ctx: ExtensionCommandContext,
	result: QuotaCheckResult,
): Promise<void> {
	await showWrappedSelect(ctx, {
		title: `Limit Details: ${result.account.displayName}`,
		subtitle: "Press Enter or Escape to go back to the limits list.",
		items: result.details.map((detail, index) => ({ value: `${index}:${detail}`, label: detail })),
		confirmHint: "back",
		cancelHint: "back",
	});
}

async function handleSubsLimits(ctx: ExtensionCommandContext): Promise<void> {
	const allowedProviderNames = normalizeQuotaAllowedProviderNames(ctx.cwd);
	const accounts = collectQuotaAccounts(ctx);
	if (accounts.length === 0) {
		const suffix = allowedProviderNames && allowedProviderNames.length > 0
			? ` for this project restriction (${allowedProviderNames.join(", ")})`
			: "";
		ctx.ui.notify(
			`No supported subscription limits are available yet${suffix}. Login to a supported provider first.`,
			"info",
		);
		return;
	}

	const results = await loadQuotaResults(ctx, accounts);
	if (!results) {
		ctx.ui.notify("Cancelled subscription limit check.", "info");
		return;
	}
	if (results.length === 0) {
		ctx.ui.notify("No supported quota checks matched the configured subscriptions.", "info");
		return;
	}

	let preferredProviderName = ctx.model?.provider;
	while (true) {
		const selected = await selectQuotaResult(ctx, results, preferredProviderName);
		if (!selected) return;
		preferredProviderName = selected.account.providerName;
		await showQuotaDetails(ctx, selected);
	}
}

// ==========================================================================
// Config persistence (~/.pi/agent/multi-pass.json)
// ==========================================================================

interface SubEntry {
	provider: string;
	index: number;
	label?: string;
}

/** Pool member selection strategy.
 *  - "round-robin": rotate sequentially through members (default).
 *  - "quota-first": query built-in quota checkers (Anthropic, Codex) and
 *    prefer the member whose weekly quota is worth most per hour before it
 *    resets, at session start and on failover. Falls back to the most
 *    remaining quota, then to round-robin, when no member qualifies or no
 *    quota data is available.
 *  - "scheduled": use per-member time-window schedules to pick the best
 *    member. Preferred members in their active window go first (shortest
 *    remaining window first), then default members, then overflow.
 *  - "custom": delegate selection to a user-provided JS script. */
type PoolStrategy = "round-robin" | "quota-first" | "scheduled" | "custom";

type DayOfWeek = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
const ALL_DAYS: readonly DayOfWeek[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/** A time window during which a pool member is considered "preferred". */
interface ScheduleWindow {
	/** Hour range [start, end) in 24-hour local time. Wraps midnight
	 *  when start > end (e.g. [22, 6] = 22:00-05:59). */
	hours?: [number, number];
	/** Days of week this window is active. Omit for every day. */
	days?: DayOfWeek[];
	/** Optional date range (ISO date strings YYYY-MM-DD, inclusive). */
	dateRange?: { from?: string; to?: string };
}

/** Per-member schedule configuration. */
interface MemberSchedule {
	/** Time windows when this member is preferred. */
	windows?: ScheduleWindow[];
	/** Role controls ordering priority:
	 *  - "preferred": used during its active windows, skipped otherwise
	 *  - "overflow": last resort, used when no preferred/default member is available
	 *  - undefined (default): always available, used after preferred members */
	role?: "preferred" | "overflow";
}

/** Context passed to a custom pool selector script. */
interface PoolSelectorContext {
	/** Available (non-exhausted, authenticated) member provider names */
	members: string[];
	/** Provider that just hit the rate limit */
	currentProvider: string;
	/** Model ID being used */
	modelId: string;
	/** Pool metadata */
	pool: { name: string; baseProvider: string; members: string[] };
	/** Current Unix timestamp (ms) */
	timestamp: number;
	/** Current hour (0-23, local time) */
	hour: number;
	/** Current day of week */
	day: DayOfWeek;
	/** Last user prompt, if available */
	prompt?: string;
}

/** Function signature a custom selector script must export (default export). */
type PoolSelectorFn =
	(ctx: PoolSelectorContext) => string | string[] | undefined | Promise<string | string[] | undefined>;

/** A named routing preset that maps to an ordered list of provider+model entries. */
interface PresetEntry {
	/** Provider name (e.g. "openai-codex", "anthropic-2") */
	provider: string;
	/** Model ID to use */
	model: string;
	/** Whether this entry is active */
	enabled: boolean;
}

interface PresetConfig {
	/** Preset name (e.g. "coding-premium", "coding-budget") */
	name: string;
	/** Ordered provider+model entries to try */
	entries: PresetEntry[];
	/** Whether this preset is available */
	enabled: boolean;
}

interface PoolConfig {
	/** Pool name (user-defined) */
	name: string;
	/** Base provider type, e.g. "openai-codex" */
	baseProvider: string;
	/** Provider names in rotation order. Includes the original (e.g. "openai-codex")
	 *  and extras (e.g. "openai-codex-2", "openai-codex-3") */
	members: string[];
	/** Whether auto-rotation is enabled */
	enabled: boolean;
	/** Selection strategy when picking the next member on failover.
	 *  Defaults to "round-robin" when omitted. */
	strategy?: PoolStrategy;
	/** Per-member schedule rules (keyed by provider name).
	 *  Only used when strategy is "scheduled". */
	memberSchedule?: Record<string, MemberSchedule>;
	/** Path to a JS module exporting a selector function.
	 *  Only used when strategy is "custom". Resolved relative to the
	 *  global config directory (~/.pi/agent/). */
	selectorScript?: string;
	/** How long a refused member is skipped, in ms. Defaults to 5 minutes.
	 *  0 retries it on the next failure, paying one request for a fresh answer. */
	cooldownMs?: number;
}

interface ChainEntryConfig {
	/** Target pool name to enter when traversing the chain */
	pool: string;
	/** Model to select when entering the target pool */
	model: string;
	/** Whether this chain entry participates in traversal */
	enabled: boolean;
}

interface ChainConfig {
	/** Chain name (user-defined) */
	name: string;
	/** Ordered chain traversal entries */
	entries: ChainEntryConfig[];
	/** Whether chain traversal is enabled */
	enabled: boolean;
}

/**
 * One rung of the capability ladder, listing the equivalent model at each
 * provider. Optional: a config without `tiers` keeps the pre-tier behaviour,
 * where a chain hop uses the chain entry's model whatever the session was on.
 */
interface TierConfig {
	/** User-defined, cosmetic. Appears in the failover status line. */
	name: string;
	/** provider name -> model id for that provider at this tier. */
	models: Record<string, string>;
}

interface MultiPassConfig {
	subscriptions: SubEntry[];
	pools: PoolConfig[];
	chains: ChainConfig[];
	presets: PresetConfig[];
	/** Optional model-equivalence table used when failover crosses pools. */
	tiers?: TierConfig[];
	/** Optional friendly labels for base/extension providers (keyed by provider id). */
	providerLabels?: Record<string, string>;
	/** Pool members never picked by failover (manual /subs switch still works). */
	disabledProviders?: string[];
}

/**
 * The model at `toProvider` that sits on the same tier as `fromModelId` does at
 * `fromProvider`, or undefined when the table cannot answer.
 *
 * Keyed by **provider**, never by pool: a pool holds `anthropic` and
 * `anthropic-2`, which are two accounts on one catalogue, and a pool key could
 * not distinguish them.
 *
 * Callers pass the pool's **baseProvider**, not the account name. By the time a
 * cascade reaches a chain hop it has usually rotated within the pool already, so
 * `currentModel.provider` is `anthropic-2` - which no sane table lists, because
 * a second account on the same subscription has the same catalogue and the same
 * tiers. Keying the table by account would force every entry to be written
 * twice and would silently stop mapping the day a third account is added.
 *
 * Undefined is a normal answer, not a failure - the
 * caller falls back to the chain entry's model, which is what makes a config
 * without `tiers` behave exactly as before.
 *
 * Pure, and exported for tests: it is the whole decision surface of tiering.
 */
export function resolveTierEquivalent(
	tiers: TierConfig[] | undefined,
	fromProvider: string,
	fromModelId: string,
	toProvider: string,
): string | undefined {
	if (!Array.isArray(tiers)) return undefined;
	for (const tier of tiers) {
		if (!tier || typeof tier !== "object" || !tier.models) continue;
		// First match wins. A model listed in two tiers is a config error; picking
		// deterministically beats picking the last one read.
		if (tier.models[fromProvider] !== fromModelId) continue;
		const mapped = tier.models[toProvider];
		return typeof mapped === "string" && mapped !== "" ? mapped : undefined;
	}
	return undefined;
}

/** The tier a model belongs to, for the status line. */
function findTierName(
	tiers: TierConfig[] | undefined,
	provider: string,
	modelId: string,
): string | undefined {
	if (!Array.isArray(tiers)) return undefined;
	for (const tier of tiers) {
		if (tier?.models?.[provider] === modelId) return tier.name;
	}
	return undefined;
}

/** Project-level config (.pi/multi-pass.json) */
interface ProjectConfig {
	/** Override pools for this project. If set, replaces global pools. */
	pools?: PoolConfig[];
	/** Override chains for this project. If set, replaces global chains. */
	chains?: ChainConfig[];
	/** Restrict which provider names can be used in this project (for example
	 *  "openai-codex" or "openai-codex-2"). If set, only these exact providers
	 *  are available in this project. If not set, all global providers are available. */
	allowedSubs?: string[];
}

/** Effective config after merging global + project */
interface EffectiveConfig {
	subscriptions: SubEntry[];
	pools: PoolConfig[];
	chains: ChainConfig[];
	presets: PresetConfig[];
	/** Model-equivalence table. Global only - a project cannot redefine tiers. */
	tiers?: TierConfig[];
	/** Friendly labels for base/extension providers (global). */
	providerLabels?: Record<string, string>;
	/** Exact provider names allowed in this project, if restricted. */
	allowedProviderNames?: string[];
	/** Which project config was loaded from, if any */
	projectConfigPath?: string;
}

function globalConfigPath(): string {
	return join(getAgentDir(), "multi-pass.json");
}

function projectConfigPath(cwd: string): string {
	return join(cwd, ".pi", "multi-pass.json");
}

function emptyMultiPassConfig(): MultiPassConfig {
	return { subscriptions: [], pools: [], chains: [], presets: [] };
}

/** Keep only well-formed tiers, so one bad entry cannot break failover. */
function normalizeTiers(raw: unknown): TierConfig[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const tiers: TierConfig[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const candidate = entry as Partial<TierConfig>;
		if (typeof candidate.name !== "string" || !candidate.name) continue;
		if (!candidate.models || typeof candidate.models !== "object") continue;
		const models: Record<string, string> = {};
		for (const [provider, modelId] of Object.entries(candidate.models)) {
			if (typeof modelId === "string" && modelId !== "") models[provider] = modelId;
		}
		if (Object.keys(models).length > 0) tiers.push({ name: candidate.name, models });
	}
	return tiers.length > 0 ? tiers : undefined;
}

function normalizeProviderLabels(raw: unknown): Record<string, string> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const labels: Record<string, string> = {};
	for (const [provider, label] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof label === "string" && label.trim() !== "") {
			labels[provider] = label.trim();
		}
	}
	return Object.keys(labels).length > 0 ? labels : undefined;
}

function normalizeMultiPassConfig(raw: unknown): MultiPassConfig {
	const parsed = raw && typeof raw === "object" ? (raw as Partial<MultiPassConfig>) : {};
	const tiers = normalizeTiers(parsed.tiers);
	const providerLabels = normalizeProviderLabels(parsed.providerLabels);
	return {
		subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
		pools: Array.isArray(parsed.pools) ? parsed.pools : [],
		chains: Array.isArray(parsed.chains) ? parsed.chains : [],
		presets: Array.isArray(parsed.presets) ? parsed.presets : [],
		...(tiers ? { tiers } : {}),
		...(providerLabels ? { providerLabels } : {}),
		...(Array.isArray(parsed.disabledProviders) && parsed.disabledProviders.length > 0
			? { disabledProviders: parsed.disabledProviders.filter((p) => typeof p === "string") }
			: {}),
	};
}

/** Read fresh each call so /pool disable applies to the running session and sub-agents at once. */
function isProviderDisabled(providerName: string): boolean {
	return loadGlobalConfig().disabledProviders?.includes(providerName) ?? false;
}

function normalizeProjectConfig(raw: unknown): ProjectConfig {
	const parsed = raw && typeof raw === "object" ? (raw as Partial<ProjectConfig>) : {};
	const config: ProjectConfig = {};
	if (Array.isArray(parsed.pools)) config.pools = parsed.pools;
	if (Array.isArray(parsed.chains)) config.chains = parsed.chains;
	if (Array.isArray(parsed.allowedSubs)) config.allowedSubs = parsed.allowedSubs;
	return config;
}

function loadGlobalConfig(): MultiPassConfig {
	const path = globalConfigPath();
	if (!existsSync(path)) return emptyMultiPassConfig();
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8"));
		return normalizeMultiPassConfig(raw);
	} catch {
		return emptyMultiPassConfig();
	}
}

function loadProjectConfig(cwd: string): ProjectConfig | undefined {
	const path = projectConfigPath(cwd);
	if (!existsSync(path)) return undefined;
	try {
		return normalizeProjectConfig(JSON.parse(readFileSync(path, "utf-8")));
	} catch {
		return undefined;
	}
}

function normalizeAllowedProviderNames(allowedSubs: string[] | undefined): string[] | undefined {
	if (!allowedSubs || allowedSubs.length === 0) return undefined;
	const normalized = [...new Set(allowedSubs.map((value) => value.trim()).filter(Boolean))];
	return normalized.length > 0 ? normalized : undefined;
}

function filterPoolsByAllowedProviders(
	pools: PoolConfig[],
	allowedProviderNames: string[] | undefined,
): PoolConfig[] {
	if (!allowedProviderNames || allowedProviderNames.length === 0) {
		return pools;
	}
	const allowed = new Set(allowedProviderNames);
	return pools
		.map((pool) => ({
			...pool,
			members: pool.members.filter((member) => allowed.has(member)),
		}))
		.filter((pool) => pool.members.length > 0);
}

function filterChainsByAvailablePools(chains: ChainConfig[], pools: PoolConfig[]): ChainConfig[] {
	const poolNames = new Set(pools.map((pool) => pool.name));
	return chains
		.map((chain) => ({
			...chain,
			entries: chain.entries.filter((entry) => poolNames.has(entry.pool)),
		}))
		.filter((chain) => chain.entries.length > 0);
}

function loadEffectiveConfig(cwd: string): EffectiveConfig {
	const global = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const mergedSubscriptions = normalizeEntries(mergeConfigs(global, envEntries));
	const project = loadProjectConfig(cwd);

	if (!project) {
		return {
			subscriptions: mergedSubscriptions,
			pools: global.pools,
			chains: global.chains,
			presets: global.presets,
			...(global.tiers ? { tiers: global.tiers } : {}),
			...(global.providerLabels ? { providerLabels: global.providerLabels } : {}),
		};
	}

	const allowedProviderNames = normalizeAllowedProviderNames(project.allowedSubs);
	let subs = mergedSubscriptions;
	if (allowedProviderNames) {
		const allowed = new Set(allowedProviderNames);
		subs = mergedSubscriptions.filter((s) => allowed.has(subProviderName(s)));
	}

	let pools = project.pools !== undefined ? project.pools : global.pools;
	let chains = project.chains !== undefined ? project.chains : global.chains;
	if (allowedProviderNames) {
		pools = filterPoolsByAllowedProviders(pools, allowedProviderNames);
		chains = filterChainsByAvailablePools(chains, pools);
	}

	return {
		subscriptions: subs,
		pools,
		chains,
		presets: global.presets,
		...(global.tiers ? { tiers: global.tiers } : {}),
		...(global.providerLabels ? { providerLabels: global.providerLabels } : {}),
		allowedProviderNames,
		projectConfigPath: projectConfigPath(cwd),
	};
}

function saveJsonConfig(path: string, config: unknown): void {
	const dir = dirname(path);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

	let backupPath: string | undefined;
	if (existsSync(path)) {
		try {
			JSON.parse(readFileSync(path, "utf-8"));
		} catch {
			backupPath = `${path}.invalid-${Date.now()}-${process.pid}.bak`;
			copyFileSync(path, backupPath);
		}
	}

	const temporaryPath = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(temporaryPath, JSON.stringify(config, null, 2), "utf-8");
		renameSync(temporaryPath, path);
	} catch (error) {
		try {
			unlinkSync(temporaryPath);
		} catch {}
		throw error;
	}

	if (backupPath) {
		console.warn(`[pi-multi-pass] Backed up malformed config to ${backupPath}`);
	}
}

function saveGlobalConfig(config: MultiPassConfig): void {
	saveJsonConfig(globalConfigPath(), config);
}

function saveProjectConfig(cwd: string, config: ProjectConfig): void {
	saveJsonConfig(projectConfigPath(cwd), config);
}

function getProviderDisplayName(
	providerName: string,
	subscriptions: SubEntry[],
	providerLabels?: Record<string, string>,
): string {
	const subEntry = subscriptions.find((entry) => subProviderName(entry) === providerName);
	if (subEntry) {
		if (!subEntry.label && providerLabels?.[providerName]) {
			return subDisplayName({ ...subEntry, label: providerLabels[providerName] });
		}
		return subDisplayName(subEntry);
	}
	const baseName = PROVIDER_TEMPLATES[providerName]?.displayName || providerName;
	const label = providerLabels?.[providerName];
	return label ? `${label} — ${baseName}` : baseName;
}

function getProjectScopedProviderNames(
	ctx: ExtensionContext | ExtensionCommandContext,
	effective: EffectiveConfig,
): string[] {
	const seen = new Set<string>();
	const providerNames: string[] = [];
	const push = (providerName: string) => {
		if (!providerName || seen.has(providerName)) return;
		seen.add(providerName);
		providerNames.push(providerName);
	};

	if (effective.allowedProviderNames && effective.allowedProviderNames.length > 0) {
		for (const providerName of effective.allowedProviderNames) {
			const isExtraSubscription = effective.subscriptions.some(
				(entry) => subProviderName(entry) === providerName,
			);
			const isSupportedBaseProvider = SUPPORTED_PROVIDERS.includes(providerName);
			if (!isExtraSubscription && !isSupportedBaseProvider) continue;
			push(providerName);
		}
		return providerNames;
	}

	for (const providerName of SUPPORTED_PROVIDERS) {
		if (getAuthStorage(ctx).hasAuth(providerName)) {
			push(providerName);
		}
	}
	for (const entry of effective.subscriptions) {
		push(subProviderName(entry));
	}
	return providerNames;
}

function findSelectableModelForProvider(
	ctx: ExtensionContext | ExtensionCommandContext,
	providerName: string,
	preferredModelId?: string,
): Model<Api> | undefined {
	if (!getAuthStorage(ctx).hasAuth(providerName)) {
		return undefined;
	}
	if (preferredModelId) {
		const preferred = ctx.modelRegistry.find(providerName, preferredModelId);
		if (preferred) {
			return preferred as Model<Api>;
		}
	}
	const baseProvider = getBaseProvider(providerName);
	if (!baseProvider) {
		return undefined;
	}
	for (const baseModel of getModels(baseProvider as any) as Model<Api>[]) {
		const candidate = ctx.modelRegistry.find(providerName, baseModel.id);
		if (candidate) {
			return candidate as Model<Api>;
		}
	}
	return undefined;
}

function formatAllowedProviderSummary(effective: EffectiveConfig): string | undefined {
	return effective.allowedProviderNames && effective.allowedProviderNames.length > 0
		? effective.allowedProviderNames.join(", ")
		: undefined;
}

// ==========================================================================
// Merge env var into config
// ==========================================================================

function parseEnvConfig(): SubEntry[] {
	const raw = process.env.MULTI_SUB;
	if (!raw) return [];
	const entries: SubEntry[] = [];
	for (const part of raw.split(",")) {
		const [provider, countStr] = part.trim().split(":");
		if (!provider || !PROVIDER_TEMPLATES[provider]) continue;
		const count = parseInt(countStr || "1", 10);
		if (isNaN(count) || count < 1) continue;
		for (let i = 0; i < count; i++) {
			entries.push({ provider, index: 0 });
		}
	}
	return entries;
}

function mergeConfigs(fileConfig: MultiPassConfig, envEntries: SubEntry[]): SubEntry[] {
	const merged = [...fileConfig.subscriptions];
	for (const envEntry of envEntries) {
		const existingCount = merged.filter((s) => s.provider === envEntry.provider).length;
		const envCountForProvider = envEntries.filter((e) => e.provider === envEntry.provider).length;
		if (existingCount < envCountForProvider) {
			const usedIndices = merged
				.filter((s) => s.provider === envEntry.provider)
				.map((s) => s.index);
			let nextIndex = 2;
			while (usedIndices.includes(nextIndex)) nextIndex++;
			merged.push({ provider: envEntry.provider, index: nextIndex });
		}
	}
	return merged;
}

function normalizeEntries(entries: SubEntry[]): SubEntry[] {
	const byProvider = new Map<string, SubEntry[]>();
	for (const entry of entries) {
		const list = byProvider.get(entry.provider) || [];
		list.push(entry);
		byProvider.set(entry.provider, list);
	}
	const result: SubEntry[] = [];
	for (const [, list] of byProvider) {
		const usedIndices = new Set(list.filter((e) => e.index > 0).map((e) => e.index));
		let nextIndex = 2;
		for (const entry of list) {
			if (entry.index > 0) {
				result.push(entry);
			} else {
				while (usedIndices.has(nextIndex)) nextIndex++;
				result.push({ ...entry, index: nextIndex });
				usedIndices.add(nextIndex);
				nextIndex++;
			}
		}
	}
	return result;
}

// ==========================================================================
// Provider name helpers
// ==========================================================================

function subProviderName(entry: SubEntry): string {
	return `${entry.provider}-${entry.index}`;
}

function subDisplayName(entry: SubEntry): string {
	const template = PROVIDER_TEMPLATES[entry.provider];
	const providerName = `${template?.displayName || entry.provider} #${entry.index}`;
	if (!entry.label) return providerName;
	return `${entry.label} — ${providerName}`;
}

function subscriptionLoginName(entry: SubEntry): string {
	return PROVIDER_TEMPLATES[entry.provider]?.buildOAuth?.(entry.index).name
		?? subProviderName(entry);
}

/** Get the base provider type from a provider name, e.g. "openai-codex-2" -> "openai-codex" */
function getBaseProvider(providerName: string): string | undefined {
	// Direct match
	if (PROVIDER_TEMPLATES[providerName]) return providerName;
	// Strip trailing -N
	const match = providerName.match(/^(.+)-(\d+)$/);
	if (match && PROVIDER_TEMPLATES[match[1]]) return match[1];
	return undefined;
}

// ==========================================================================
// Model cloning
// ==========================================================================

function cloneModels(originalProvider: string, index: number) {
	const models = getModels(originalProvider as any) as Model<Api>[];
	return models.map((m) => ({
		id: m.id,
		name: `${m.name} (#${index})`,
		api: m.api,
		reasoning: m.reasoning,
		thinkingLevelMap: m.thinkingLevelMap ? { ...m.thinkingLevelMap } : undefined,
		input: m.input as ("text" | "image")[],
		cost: { ...m.cost },
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		headers: m.headers ? { ...m.headers } : undefined,
		compat: m.compat,
	}));
}

/**
 * Read the base provider's persisted remote-catalog overlay
 * (~/.pi/agent/models-store.json). pi refreshes this file for builtin
 * providers (pi.dev catalog, `pi update --models`, periodic re-checks);
 * extension-registered providers never receive that overlay, so
 * subscriptions mirror it from here.
 */
function storedOverlayModels(baseProvider: string): Model<Api>[] {
	try {
		const storePath = join(getAgentDir(), "models-store.json");
		if (!existsSync(storePath)) return [];
		const raw = JSON.parse(readFileSync(storePath, "utf8")) as Record<
			string,
			{ models?: unknown }
		>;
		const entry = raw[baseProvider];
		if (!entry || !Array.isArray(entry.models)) return [];
		return entry.models.filter(
			(m): m is Model<Api> =>
				!!m && typeof m === "object" && typeof (m as Model<Api>).id === "string",
		);
	} catch {
		return [];
	}
}

/**
 * Live model list for a subscription provider: the static builtin catalog
 * merged with the base provider's persisted remote-catalog overlay (overlay
 * entries win, mirroring pi's own catalog merge). Returned from
 * `refreshModels` so catalog additions (e.g. gpt-6-astra) and metadata
 * updates reach extra accounts on every model refresh cycle without a
 * pi-multi-pass release.
 */
function liveSubscriptionModels(entry: SubEntry, name: string): Model<Api>[] {
	const builtin = getModels(entry.provider as any) as Model<Api>[];
	const overlay = storedOverlayModels(entry.provider);
	const merged = [...builtin];
	for (const model of overlay) {
		const existing = merged.findIndex((m) => m.id === model.id);
		if (existing >= 0) merged[existing] = model;
		else merged.push(model);
	}
	return merged.map((m) => ({
		...m,
		provider: name,
		name: `${m.name} (#${entry.index})`,
	}));
}

// ==========================================================================
// Register a single subscription as a provider
// ==========================================================================

function registerSub(pi: ExtensionAPI, entry: SubEntry): void {
	const template = PROVIDER_TEMPLATES[entry.provider];
	if (!template) return;

	const name = subProviderName(entry);
	const oauth = template.buildOAuth?.(entry.index);
	const modifyModels = oauth ? template.buildModifyModels?.(name) : undefined;
	const builtinModels = getModels(entry.provider as any) as Model<Api>[];
	const baseUrl = builtinModels[0]?.baseUrl || "";
	const models = cloneModels(entry.provider, entry.index);

	// Static `models` is only the startup baseline; refreshModels swaps in the
	// live merged catalog (builtin + remote overlay) on every refresh cycle.
	pi.registerProvider(name, {
		baseUrl,
		api: builtinModels[0]?.api,
		apiKey: template.apiKey,
		oauth: oauth && modifyModels ? { ...oauth, modifyModels } : oauth,
		models,
		refreshModels: async () => liveSubscriptionModels(entry, name),
	});
}

// ==========================================================================
// Pool rotation engine
// ==========================================================================

// Every pattern here is a reason to ROTATE TO ANOTHER ACCOUNT. It is not a
// "was this a 429" test, despite the name: an account that is out of money and
// an account that is over its rate limit are the same event for this extension,
// and both must hand the turn to the next pool member or chain entry.
//
// Do not restrict this to 429/5xx. Anthropic reports subscription exhaustion as
// a *400 invalid_request_error* carrying "You're out of extra usage. Ask your
// workspace admin to add more so you can keep going." - no "limit", no "quota",
// no "429". Observed 2026-09-02 on Joel's `anthropic` account: the message hit
// none of the original eight patterns, so `handleError` returned false on its
// second line and the pool/chain was never consulted. The session died on a
// live `openai-codex` account that was one chain entry away. See
// tests/error-classification-check.mjs, which asserts against the real strings.
const RATE_LIMIT_PATTERNS = [
	/usage.?limit/i,
	/rate.?limit/i,
	/limit.*reached/i,
	/too many requests/i,
	/overloaded/i,
	/capacity/i,
	/429/,
	/quota/i,
	// Subscription/credit exhaustion, which providers do not phrase as a limit.
	/out of (extra )?usage/i,
	/credit balance is too low/i,
	/insufficient[_ ]credit/i,
];

// Persisted in multi-pass-auth-state.json (lib/auth-state.mjs), shared with
// scripts/keepalive.mjs, so a rejected sign-in survives restarts until the
// stored credential changes (new login or successful refresh).
const providersRequiringReauthentication = {
	has(name: string): boolean {
		return isSignInExpired(getAgentDir(), name, readStoredCredential(name));
	},
	/** Returns true when newly recorded, so the action line is shown once. */
	add(name: string): boolean {
		return markSignInExpired(getAgentDir(), name, readStoredCredential(name));
	},
	delete(name: string): void {
		clearSignInExpired(getAgentDir(), name);
	},
};

/**
 * True when the provider error means "this account cannot serve this turn, try
 * another one" - rate limited, over quota, or out of credit.
 */
function isRateLimitError(errorMessage: string): boolean {
	return RATE_LIMIT_PATTERNS.some((p) => p.test(errorMessage));
}

function isTerminalOAuthRefreshError(errorMessage: string): boolean {
	return isTerminalRefreshError(errorMessage);
}

const REJECTED_ACCESS_TOKEN_PATTERNS = [
	/token has expired/i,
	/\b401\b/,
	/authentication[_ ]error/i,
	/invalid[_ ]access[_ ]token/i,
	/unauthori[sz]ed/i,
];

/**
 * The provider refused the access token itself (revoked, signed out
 * elsewhere), as opposed to a failed refresh, which pi reports as
 * "OAuth refresh failed".
 */
function isRejectedAccessTokenError(errorMessage: string): boolean {
	if (isTerminalOAuthRefreshError(errorMessage) || /OAuth refresh failed/i.test(errorMessage)) return false;
	return REJECTED_ACCESS_TOKEN_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

/**
 * Mark a rejected OAuth access token expired in auth.json, under pi's lock, so
 * pi's own refresh runs with the stored refresh token on the next request. pi
 * refreshes only on the local expiry, which a provider-side revocation does not
 * change. Writes only when the stored token is still the one that was
 * rejected and still dated valid: another process may have refreshed it.
 */
async function expireRejectedAccessToken(provider: string, now = Date.now()): Promise<boolean> {
	const seen = readStoredCredential(provider) as { type?: string; access?: string; expires?: number } | undefined;
	if (seen?.type !== "oauth" || typeof seen.expires !== "number" || seen.expires <= now) return false;
	return (await updateAuthJson(authJsonPath(), (data: Record<string, unknown>) => {
		const current = data[provider] as { type?: string; access?: string } | undefined;
		if (current?.type !== "oauth" || current.access !== seen.access) return false;
		data[provider] = { ...current, expires: 0 };
	})) === true;
}

/** One line for a dead refresh token, still matched by isTerminalOAuthRefreshError. */
function collapseOAuthRefreshError(errorMessage: string, provider?: string): string | undefined {
	if (!isTerminalOAuthRefreshError(errorMessage)) return undefined;
	const who = errorMessage.match(/OAuth refresh failed for ([\w.-]+)/)?.[1] ?? provider;
	const state = /revoked/i.test(errorMessage) ? "revoked" : /expired/i.test(errorMessage) ? "expired" : "invalid";
	const code = errorMessage.match(/invalid_grant|invalid_refresh_token/i)?.[0];
	return `OAuth refresh failed${who ? ` for ${who}` : ""}: refresh token ${state}${code ? ` (${code})` : ""}`;
}

/**
 * Errors that are unambiguously "this account has no capacity left", and so are
 * safe to publish to the shared ledger where every other pi process will act on
 * them for the next five minutes.
 *
 * `out of (extra )?usage` is deliberately NOT here. Anthropic's OAuth endpoint
 * returns `400 "You're out of extra usage. Ask your workspace admin to add
 * more"` when it refuses the request for reasons that have nothing to do with
 * billing - the same account, the same model and the same minute returns 200
 * once pi's system prompt is reworded (see
 * ~/.pi/agent/extensions/anthropic-oauth-prompt-fix.ts, which bisected it to two
 * lines). Measured 2026-09-02: `pi -p` succeeds while `pi --no-extensions -p`
 * fails, back to back.
 *
 * Rotating locally on it is still right - the next account might not trip
 * whatever refused this one. Persisting it is not: one refusal would mark a
 * healthy funded account dead for every process on the machine, which is
 * exactly how two planners ended up on codex until codex capped.
 */
const LEDGER_WORTHY_PATTERNS = [
	/usage.?limit/i,
	/rate.?limit/i,
	/limit.*reached/i,
	/too many requests/i,
	/quota/i,
	/429/,
];

function isLedgerWorthyLimit(errorMessage: string): boolean {
	return LEDGER_WORTHY_PATTERNS.some((p) => p.test(errorMessage));
}

/** Statuses under 500 that pi 0.84.4 retries. Anything else 4xx it gives up on. */
const PI_RETRYABLE_STATUSES = new Set([408, 409, 429]);

/**
 * The HTTP status pi folded into `errorMessage`.
 *
 * The assistant message carries no status field - captured 2026-09-02, its keys
 * are role, content, api, provider, model, usage, stopReason, timestamp,
 * errorMessage - and pi formats the message as `${status} ${body}`:
 *
 *   400 {"type":"error","error":{"type":"invalid_request_error", ...
 *
 * So the status has to be read back off the string. Returns undefined when the
 * message carries no status, which callers must treat as "unknown".
 */
function parseHttpStatus(errorMessage: string): number | undefined {
	const leading = errorMessage.match(/^\s*(?:Error:\s*)?(\d{3})\b/);
	if (leading) return Number(leading[1]);
	const field = errorMessage.match(/"status"\s*:\s*(\d{3})\b/);
	if (field) return Number(field[1]);
	return undefined;
}

/**
 * The status an Anthropic-style `error.type` corresponds to, for the messages
 * that arrive without one.
 *
 * Measured across this machine's session history on 2026-09-02: every
 * `overloaded_error` and `api_error` was recorded with no status prefix, while
 * `rate_limit_error` always carried its 429 and `invalid_request_error` its 400.
 * The type is the reliable signal, the prefix is not.
 *
 * Anything absent from this map has no inferable status - including a bare
 * provider string like Codex's `Codex error: The usage limit has been reached`,
 * which is the case this exists to get right.
 */
const ERROR_TYPE_STATUS: Record<string, number> = {
	overloaded_error: 529,
	api_error: 500,
	rate_limit_error: 429,
	invalid_request_error: 400,
	authentication_error: 401,
	permission_error: 403,
	not_found_error: 404,
};

function inferStatusFromErrorType(errorMessage: string): number | undefined {
	const match = errorMessage.match(/"type"\s*:\s*"([a-z_]+_error)"/);
	return match ? ERROR_TYPE_STATUS[match[1]] : undefined;
}

/**
 * Will pi re-run this turn by itself?
 *
 * pi 0.84.4, dist/bundle/chunks/chunk-XNGRGP62.js, has TWO gates and both must
 * pass before anything is retried:
 *
 *   isProviderError(e)  = e instanceof Error && "status" in e && "headers" in e
 *   isRetryableProviderError(e) = x-should-retry header, else 408/409/429/>=500
 *   if (!isProviderError(e) || !isRetryableProviderError(e)) throw e;
 *
 * The first gate is the one that matters here: an error carrying no status is
 * not even a candidate, so pi throws it immediately.
 *
 * This decides whether failover has to replay the prompt after switching
 * accounts, and the first version of it defaulted an unrecognised message to
 * `true` - "assume pi handles it" - as the conservative choice against sending
 * the prompt twice. That was provably wrong, and it cost a real run.
 *
 * Codex reports its cap as the bare string `Codex error: The usage limit has
 * been reached`: no status, no JSON body. Measured 2026-09-02 on a worker
 * sub-agent: four tool calls on openai-codex/gpt-5.5, the cap, a correct
 * rotation to anthropic/claude-opus-5 - and then the session file ends. Not one
 * request on the new account. Nobody replayed, because this function claimed pi
 * would, and pi had already thrown the error for want of a status.
 *
 * So no status means pi will NOT retry, and the caller must. Only a parsed,
 * pi-retryable status returns true.
 */
function piWillRetryTurn(errorMessage: string): boolean {
	const status = parseHttpStatus(errorMessage) ?? inferStatusFromErrorType(errorMessage);
	if (status === undefined) return false;
	if (status >= 500) return true;
	return PI_RETRYABLE_STATUSES.has(status);
}

/**
 * Is spending another request on the SAME account worth it?
 *
 * Only for a 400. That is not the same question as "will pi retry this", and
 * conflating the two is what produced the run in the screenshot on 2026-09-03:
 * three pointless 2s retries against `Codex error: The usage limit has been
 * reached` before rotating, because that string carries no status and so
 * `!piWillRetryTurn` was true.
 *
 * The three classes, each measured (ADR 0001 has the counts):
 *
 *   - **400 `invalid_request_error`** - Anthropic refusing a request whose
 *     prompt it did not attribute to Claude Code, reported as a workspace spend
 *     limit. The same account, model and minute answers 200 once the prompt is
 *     reworded. A per-request refusal, so retrying in place is the cheapest
 *     discriminator and frequently works.
 *   - **429 `rate_limit_error`** - the real allowance, and pi has already
 *     exhausted its own retries before we see it. Retrying adds nothing.
 *   - **no status** (Codex's cap) - a capacity fact, not a per-request one.
 *     Nothing on this account will serve the turn until the cap resets, so the
 *     only useful move is to rotate now.
 *
 * The replay after rotating still keys off `piWillRetryTurn`: a statusless
 * error is not retried in place, but it must still be replayed on the account
 * we rotate to, or the turn stops dead (tests/no-status-replay-check.mjs).
 */
function retryInPlaceHelps(errorMessage: string): boolean {
	const status = parseHttpStatus(errorMessage) ?? inferStatusFromErrorType(errorMessage);
	return status === 400;
}

// ==========================================================================
// Schedule evaluation helpers
// ==========================================================================

const JS_DAY_TO_DOW: DayOfWeek[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function getDayOfWeek(date: Date): DayOfWeek {
	return JS_DAY_TO_DOW[date.getDay()];
}

function isInHourRange(hour: number, range: [number, number]): boolean {
	const [start, end] = range;
	if (start <= end) {
		// Normal range, e.g. [9, 17] = 09:00-16:59
		return hour >= start && hour < end;
	}
	// Wrapping range, e.g. [22, 6] = 22:00-05:59
	return hour >= start || hour < end;
}

function isInDateRange(date: Date, range: { from?: string; to?: string }): boolean {
	const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
	if (range.from && dateStr < range.from) return false;
	if (range.to && dateStr > range.to) return false;
	return true;
}

function isInScheduleWindow(window: ScheduleWindow, now: Date): boolean {
	if (window.days && window.days.length > 0) {
		if (!window.days.includes(getDayOfWeek(now))) return false;
	}
	if (window.hours) {
		if (!isInHourRange(now.getHours(), window.hours)) return false;
	}
	if (window.dateRange) {
		if (!isInDateRange(now, window.dateRange)) return false;
	}
	return true;
}

/** Calculate ms until the current window closes. Returns Infinity if window
 *  has no hour constraint (open-ended). */
function getWindowRemainingMs(window: ScheduleWindow, now: Date): number {
	if (!window.hours) return Infinity;
	const [, end] = window.hours;
	const endToday = new Date(now);
	endToday.setHours(end, 0, 0, 0);
	let remaining = endToday.getTime() - now.getTime();
	if (remaining <= 0) {
		// End is tomorrow (wrapped range like [22, 6])
		remaining += 24 * 60 * 60 * 1000;
	}
	return remaining;
}

interface ScheduledMemberState {
	provider: string;
	role: "preferred" | "default" | "overflow";
	active: boolean;
	shortestRemainingMs: number;
}

function getScheduledMemberState(
	provider: string,
	schedule: MemberSchedule | undefined,
	now: Date,
): ScheduledMemberState {
	if (!schedule) {
		return { provider, role: "default", active: true, shortestRemainingMs: Infinity };
	}
	const role: "preferred" | "default" | "overflow" = schedule.role || "default";
	if (role === "overflow") {
		return { provider, role, active: true, shortestRemainingMs: Infinity };
	}

	const windows = schedule.windows || [];
	if (windows.length === 0) {
		return { provider, role, active: true, shortestRemainingMs: Infinity };
	}

	let anyActive = false;
	let shortestRemainingMs = Infinity;
	for (const w of windows) {
		if (isInScheduleWindow(w, now)) {
			anyActive = true;
			const remaining = getWindowRemainingMs(w, now);
			if (remaining < shortestRemainingMs) shortestRemainingMs = remaining;
		}
	}

	return { provider, role, active: anyActive, shortestRemainingMs };
}

/** Sort available members by schedule priority:
 *  1. Preferred members in their active window (shortest remaining first)
 *  2. Default members (always available)
 *  3. Overflow members (last resort) */
function getScheduledMemberOrder(
	pool: PoolConfig,
	available: string[],
	now: Date,
): string[] {
	const memberSchedule = pool.memberSchedule || {};
	const states = available.map((provider) =>
		getScheduledMemberState(provider, memberSchedule[provider], now),
	);

	const preferred = states
		.filter((s) => s.role === "preferred" && s.active)
		.sort((a, b) => a.shortestRemainingMs - b.shortestRemainingMs);
	const defaults = states.filter((s) => s.role === "default");
	const overflow = states.filter((s) => s.role === "overflow");
	// Preferred members NOT in their window are skipped entirely
	return [...preferred, ...defaults, ...overflow].map((s) => s.provider);
}

// ==========================================================================
// Custom selector script loader
// ==========================================================================

const selectorCache = new Map<string, PoolSelectorFn | null>();

function resolveSelectorScriptPath(scriptPath: string): string {
	if (isAbsolute(scriptPath)) return scriptPath;
	if (scriptPath.startsWith("~/")) {
		const home = process.env.HOME || process.env.USERPROFILE || "";
		return join(home, scriptPath.slice(2));
	}
	// Resolve relative to global config directory
	return join(getAgentDir(), scriptPath);
}

async function loadSelectorScript(scriptPath: string): Promise<PoolSelectorFn | null> {
	const resolved = resolveSelectorScriptPath(scriptPath);
	const cached = selectorCache.get(resolved);
	if (cached !== undefined) return cached;

	if (!existsSync(resolved)) {
		selectorCache.set(resolved, null);
		return null;
	}

	try {
		const mod = await import(pathToFileURL(resolved).href);
		const fn: PoolSelectorFn = typeof mod.default === "function"
			? mod.default
			: typeof mod === "function"
				? mod
				: null;
		selectorCache.set(resolved, fn);
		return fn;
	} catch {
		selectorCache.set(resolved, null);
		return null;
	}
}

async function runCustomSelector(
	pool: PoolConfig,
	available: string[],
	currentProvider: string,
	modelId: string,
	prompt?: string,
): Promise<string | undefined> {
	if (!pool.selectorScript) return undefined;
	const fn = await loadSelectorScript(pool.selectorScript);
	if (!fn) return undefined;

	const now = new Date();
	const ctx: PoolSelectorContext = {
		members: [...available],
		currentProvider,
		modelId,
		pool: { name: pool.name, baseProvider: pool.baseProvider, members: [...pool.members] },
		timestamp: now.getTime(),
		hour: now.getHours(),
		day: getDayOfWeek(now),
		prompt,
	};

	try {
		const result = await fn(ctx);
		if (typeof result === "string" && available.includes(result)) return result;
		if (Array.isArray(result)) {
			const first = result.find((r) => typeof r === "string" && available.includes(r));
			if (first) return first;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

// ==========================================================================
// Pool rotation engine
// ==========================================================================

interface PoolState {
	/** Current index into pool.members */
	currentIndex: number;
	/** Members that are temporarily "exhausted" (hit limit), with timestamps */
	exhausted: Map<string, number>;
	/** Cooldown period in ms before retrying an exhausted member */
	cooldownMs: number;
	/** Members whose own error named a reset time ("Try again in ~N min"): skipped until then. */
	blockedUntil: Map<string, number>;
}

/**
 * The wait a provider names in its own refusal, in ms. Codex says "Try again in
 * ~5053 min" for a usage cap that lasts days; the pool cooldown (often 0) would
 * otherwise make that account look eligible again on the very next turn.
 */
export function parseRetryAfterMs(errorMessage: string): number | undefined {
	const match = errorMessage.match(
		/try again in\s*~?\s*(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i,
	);
	if (!match) return undefined;
	const amount = Number.parseFloat(match[1]);
	const unit = match[2].toLowerCase();
	const scale = unit.startsWith("s") ? 1_000
		: unit.startsWith("m") ? 60_000
		: unit.startsWith("h") ? 3_600_000
		: 86_400_000;
	const ms = amount * scale;
	return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

// ── Shared exhaustion ledger ───────────────────────────────────────────────
//
// `state.exhausted` is per-process, and pi runs many processes: one per pane,
// one per sub-agent. Each learned "this account is out of credit" the only way
// available to it - by spending a request and failing. Five sub-agents against
// two dead accounts is ten wasted calls per wave, every wave, and a parent that
// already knew could not tell them.
//
// The ledger is a flat `{ provider: firstFailureMs }` file next to the config.
// Deliberately dumb: last write wins, no locking, and a lost write costs one
// extra failed request rather than correctness. It is a cache of a fact the
// provider will happily repeat.

const EXHAUSTED_LEDGER_CACHE_MS = 1_000;
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
/** Entries older than this are pruned on write; the cooldown is much shorter. */
const EXHAUSTED_LEDGER_MAX_AGE_MS = 60 * 60 * 1000;

let exhaustedLedgerCache: { readAt: number; data: Record<string, number> } | null = null;

function exhaustedLedgerPath(): string {
	return join(getAgentDir(), "multi-pass-exhausted.json");
}

/** Read the ledger, memoised for a second so a planning loop is not IO-bound. */
function readExhaustedLedger(): Record<string, number> {
	const now = Date.now();
	if (exhaustedLedgerCache && now - exhaustedLedgerCache.readAt < EXHAUSTED_LEDGER_CACHE_MS) {
		return exhaustedLedgerCache.data;
	}
	const data: Record<string, number> = {};
	try {
		const raw = JSON.parse(readFileSync(exhaustedLedgerPath(), "utf-8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			for (const [provider, at] of Object.entries(raw)) {
				if (typeof at === "number" && Number.isFinite(at)) data[provider] = at;
			}
		}
	} catch {
		// Missing or corrupt: an empty ledger just means everyone re-learns.
	}
	exhaustedLedgerCache = { readAt: now, data };
	return data;
}

function recordExhaustedInLedger(provider: string, at: number): void {
	const data: Record<string, number> = { ...readExhaustedLedger(), [provider]: at };
	for (const [name, ts] of Object.entries(data)) {
		if (at - ts > EXHAUSTED_LEDGER_MAX_AGE_MS) delete data[name];
	}
	const path = exhaustedLedgerPath();
	try {
		// Write-then-rename: another process reading mid-write gets the old file
		// rather than half of this one.
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(data, null, 1), "utf-8");
		renameSync(tmp, path);
		exhaustedLedgerCache = { readAt: Date.now(), data };
	} catch {
		// A read-only home directory must not break failover.
	}
}

// -- No-rotate env guard and headless/rotation audit log -------------------

/**
 * When MULTI_PASS_NO_ROTATE is set to a truthy value (anything non-empty
 * other than "0", "false", "no", "off"), numbered subscription providers still
 * register as usual, while automatic pool/chain rotation and proactive switches
 * are disabled.
 */
function isNoRotateEnabled(): boolean {
	const raw = process.env.MULTI_PASS_NO_ROTATE?.trim().toLowerCase();
	if (!raw) return false;
	return raw !== "0" && raw !== "false" && raw !== "no" && raw !== "off";
}

function auditLogPath(): string {
	const override = process.env.MULTI_PASS_AUDIT_LOG?.trim();
	if (override) return override;
	return join(getAgentDir(), "multi-pass-audit.jsonl");
}

function isHeadlessInvocation(ctx: ExtensionContext): boolean {
	if (ctx.hasUI === false) return true;
	const mode = (ctx as { mode?: string }).mode;
	if (mode === "print" || mode === "json") return true;
	const sessionManager = (ctx as { sessionManager?: { getSessionFile?: () => string | undefined } }).sessionManager;
	if (sessionManager && typeof sessionManager.getSessionFile === "function") {
		if (!sessionManager.getSessionFile()) return true;
	}
	return false;
}

const AUDIT_USAGE_KEYS = [
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
	"reasoning",
	"totalTokens",
] as const;

type AuditUsageKey = (typeof AUDIT_USAGE_KEYS)[number];
type AuditUsage = Partial<Record<AuditUsageKey, number>>;

function extractAuditUsage(messages: readonly unknown[]): AuditUsage | undefined {
	const totals: AuditUsage = {};
	let found = false;
	for (const msg of messages) {
		if (!msg || typeof msg !== "object") continue;
		if ((msg as { role?: unknown }).role !== "assistant") continue;
		const rawUsage = (msg as { usage?: unknown }).usage;
		if (!rawUsage || typeof rawUsage !== "object") continue;
		for (const key of AUDIT_USAGE_KEYS) {
			const val = (rawUsage as Record<string, unknown>)[key];
			if (typeof val === "number" && Number.isFinite(val)) {
				totals[key] = (totals[key] ?? 0) + val;
				found = true;
			}
		}
	}
	return found ? totals : undefined;
}

interface AuditLogInput {
	headless: boolean;
	rotated: boolean;
	requestedProvider: string | null;
	requestedModel: string | null;
	servedProvider: string | null;
	servedModel: string | null;
	stopReason: string | null;
	usage?: AuditUsage;
}

/**
 * Append one compact JSONL audit record (allowlisted metadata + numeric token
 * counts only; never prompts, secrets, emails, or credentials). Best-effort so
 * filesystem errors never interrupt a pi turn.
 */
function appendAuditLog(input: AuditLogInput): void {
	try {
		const path = auditLogPath();
		const dir = dirname(path);
		if (dir && !existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		const record: Record<string, unknown> = {
			ts: new Date().toISOString(),
			pid: process.pid,
			ppid: process.ppid,
			headless: Boolean(input.headless),
			rotated: Boolean(input.rotated),
			requestedProvider: input.requestedProvider ?? null,
			requestedModel: input.requestedModel ?? null,
			servedProvider: input.servedProvider ?? null,
			servedModel: input.servedModel ?? null,
			stopReason: input.stopReason ?? null,
		};
		if (input.usage) {
			record.usage = input.usage;
		}
		appendFileSync(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch {
		// Best-effort: audit logging must never break a pi turn.
	}
}

interface RoutingTraceEntry {
	timestamp: number;
	message: string;
}

const MAX_ROUTING_TRACE_ENTRIES = 100;

function summarizeTraceError(errorMessage: string): string {
	const status = parseHttpStatus(errorMessage);
	if (status !== undefined) return `HTTP ${status}`;
	if (/usage.?limit/i.test(errorMessage)) return "usage limit";
	if (/rate.?limit|too many requests/i.test(errorMessage)) return "rate limit";
	if (/overloaded/i.test(errorMessage)) return "overloaded";
	if (/capacity/i.test(errorMessage)) return "capacity";
	if (/quota/i.test(errorMessage)) return "quota";
	return "provider error";
}

class PoolManager {
	private pools: Map<string, PoolConfig> = new Map();
	private poolStates: Map<string, PoolState> = new Map();
	/** Map from provider name -> pool name (for quick lookup) */
	private providerToPool: Map<string, string> = new Map();
	private pi: ExtensionAPI;
	private cascadeState: FailoverCascadeState | null = null;
	/**
	 * The prompt this extension just queued as a follow-up replay. Only that
	 * replay continues the running cascade; any other run, even one with the same
	 * text (a loop fires the same prompt every few hours), starts a fresh one.
	 */
	private expectedReplay: string | null = null;
	private traceEnabled = false;
	private routingTrace: RoutingTraceEntry[] = [];

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	startTrace(): void {
		this.routingTrace = [];
		this.traceEnabled = true;
	}

	stopTrace(): void {
		this.traceEnabled = false;
	}

	clearTrace(): void {
		this.routingTrace = [];
	}

	isTraceEnabled(): boolean {
		return this.traceEnabled;
	}

	getRoutingTrace(): RoutingTraceEntry[] {
		return this.routingTrace.map((entry) => ({ ...entry }));
	}

	recordTrace(message: string): void {
		if (!this.traceEnabled) return;
		this.routingTrace.push({ timestamp: Date.now(), message });
		if (this.routingTrace.length > MAX_ROUTING_TRACE_ENTRIES) {
			this.routingTrace.splice(0, this.routingTrace.length - MAX_ROUTING_TRACE_ENTRIES);
		}
	}

	private getOrCreatePoolState(poolName: string): PoolState {
		let state = this.poolStates.get(poolName);
		if (!state) {
			state = {
				currentIndex: 0,
				exhausted: new Map(),
				cooldownMs: DEFAULT_COOLDOWN_MS,
				blockedUntil: new Map(),
			};
			this.poolStates.set(poolName, state);
		}
		return state;
	}

	loadPools(configs: PoolConfig[]): void {
		this.pools.clear();
		this.providerToPool.clear();

		const activePoolNames = new Set<string>();
		for (const pool of configs) {
			if (!pool.enabled) continue;
			activePoolNames.add(pool.name);
			this.pools.set(pool.name, pool);

			const state = this.getOrCreatePoolState(pool.name);
			state.cooldownMs = typeof pool.cooldownMs === "number" && pool.cooldownMs >= 0 ? pool.cooldownMs : DEFAULT_COOLDOWN_MS;
			state.currentIndex = pool.members.length > 0 ? state.currentIndex % pool.members.length : 0;
			for (const member of Array.from(state.exhausted.keys())) {
				if (!pool.members.includes(member)) {
					state.exhausted.delete(member);
				}
			}
			for (const member of Array.from(state.blockedUntil.keys())) {
				if (!pool.members.includes(member)) state.blockedUntil.delete(member);
			}

			// Map each member to this pool
			for (const member of pool.members) {
				this.providerToPool.set(member, pool.name);
			}
		}

		for (const poolName of Array.from(this.poolStates.keys())) {
			if (!activePoolNames.has(poolName)) {
				this.poolStates.delete(poolName);
			}
		}
	}

	/** Find pool for a given provider name */
	getPoolForProvider(providerName: string): PoolConfig | undefined {
		const poolName = this.providerToPool.get(providerName);
		return poolName ? this.pools.get(poolName) : undefined;
	}

	/** Get available (non-exhausted, authenticated) members of a pool */
	/**
	 * When this provider was last seen exhausted, by this process or any other.
	 * The ledger is what lets a sub-agent skip an account its parent already
	 * killed, instead of paying a request to discover the same thing.
	 */
	private exhaustedAt(state: PoolState, provider: string): number | undefined {
		const local = state.exhausted.get(provider);
		const shared = readExhaustedLedger()[provider];
		if (local === undefined) return shared;
		if (shared === undefined) return local;
		return Math.max(local, shared);
	}

	/** Reset time the provider named in its last refusal, while still in the future. */
	getBlockedUntil(provider: string): number | undefined {
		const poolName = this.providerToPool.get(provider);
		if (!poolName) return undefined;
		const state = this.getOrCreatePoolState(poolName);
		const until = state.blockedUntil.get(provider);
		if (until === undefined) return undefined;
		if (Date.now() >= until) {
			state.blockedUntil.delete(provider);
			return undefined;
		}
		return until;
	}

	getAvailableMembers(
		pool: PoolConfig,
		authStorage: AuthCompat,
	): string[] {
		const state = this.getOrCreatePoolState(pool.name);
		const now = Date.now();
		return pool.members.filter((member) => {
			if (!authStorage.hasAuth(member)) return false;
			if (isProviderDisabled(member)) return false;
			if (this.getBlockedUntil(member) !== undefined) return false;
			const exhaustedAt = this.exhaustedAt(state, member);
			if (exhaustedAt && now - exhaustedAt < state.cooldownMs) return false;
			if (exhaustedAt && now - exhaustedAt >= state.cooldownMs) {
				state.exhausted.delete(member);
			}
			return true;
		});
	}

	isMemberExhausted(pool: PoolConfig, provider: string): boolean {
		if (this.getBlockedUntil(provider) !== undefined) return true;
		const state = this.getOrCreatePoolState(pool.name);
		const exhaustedAt = this.exhaustedAt(state, provider);
		if (!exhaustedAt) return false;
		if (Date.now() - exhaustedAt >= state.cooldownMs) {
			state.exhausted.delete(provider);
			return false;
		}
		return true;
	}

	getEnabledChains(config: MultiPassConfig): ChainConfig[] {
		return config.chains.filter((chain) => chain.enabled);
	}

	findApplicableChain(poolName: string, config: MultiPassConfig): {
		chain: ChainConfig;
		index: number;
	} | undefined {
		for (const chain of this.getEnabledChains(config)) {
			const index = chain.entries.findIndex((entry) => entry.pool === poolName);
			if (index >= 0) {
				return { chain, index };
			}
		}
		return undefined;
	}

	buildFailoverPlan(
		currentModel: Model<Api>,
		config: MultiPassConfig,
		authStorage: AuthCompat,
		options?: FailoverPlanOptions,
	): FailoverPlan {
		const attemptedProviders = options?.attemptedProviders ?? new Set<string>();
		const visitedChainIndexes = options?.visitedChainIndexes ?? new Set<number>();
		const pool = this.getPoolForProvider(currentModel.provider);
		if (!pool) {
			return { candidates: [], skips: [] };
		}

		const skips: FailoverSkip[] = [];
		const candidates: FailoverCandidate[] = [];
		const poolSize = pool.members.length;
		const currentIndex = pool.members.indexOf(currentModel.provider);
		const startIndex = currentIndex >= 0 ? currentIndex : 0;

		for (let step = 1; step <= poolSize; step++) {
			const candidateIndex = poolSize <= 0 ? -1 : (startIndex + step) % poolSize;
			if (candidateIndex < 0) break;
			const candidate = pool.members[candidateIndex];
			if (candidate === currentModel.provider) continue;
			if (attemptedProviders.has(candidate)) {
				skips.push({
					type: "pool-member",
					poolName: pool.name,
					reason: "already-attempted",
					detail: `${candidate} skipped (already attempted this turn)`,
				});
				continue;
			}
			const skip = classifyPoolMemberSkip(
				pool.name,
				candidate,
				authStorage,
				this.isMemberExhausted(pool, candidate),
			);
			if (skip) {
				skips.push(skip);
				continue;
			}
			candidates.push({
				poolName: pool.name,
				provider: candidate,
				modelId: currentModel.id,
				source: "pool",
			});
		}

		const applicable = this.findApplicableChain(pool.name, config);
		if (!applicable) {
			return { pool, candidates, skips };
		}

		// Traverse the chain as a ring, starting after the entry we are on.
		//
		// This used to stop at the end of the array, which made the last entry a
		// dead end: with chain "all" = [0] anthropic, [1] codex, a session on codex
		// got applicable.index = 1, the loop began at 2, and ran zero times. Not
		// "no eligible member" - no candidate was ever considered, so a funded
		// anthropic pool was unreachable. Two planners died that way on 2026-09-02
		// after 14 minutes of work, with credit sitting on the accounts one entry
		// away, reported as "Failover exhausted after openai-codex".
		//
		// A chain is the set of routes across providers, so which entry you happen
		// to start on must not decide which routes exist.
		//
		// Bounded by state that already existed rather than by the array end:
		// visitedChainIndexes considers each entry at most once per turn, and
		// attemptedProviders refuses an account already tried. Modulo arithmetic
		// over entries.length - 1 steps therefore cannot revisit or spin, and the
		// entry we started from is excluded because its own members were handled by
		// same-pool rotation above.
		const entryCount = applicable.chain.entries.length;
		for (let step = 1; step < entryCount; step++) {
			const chainIndex = (applicable.index + step) % entryCount;
			const entry = applicable.chain.entries[chainIndex];
			if (visitedChainIndexes.has(chainIndex)) {
				skips.push({
					type: "chain-entry",
					poolName: entry.pool,
					reason: "already-visited-chain-entry",
					detail: `${entry.pool} -> ${entry.model} skipped (chain entry already visited this turn)`,
					chainName: applicable.chain.name,
					chainIndex,
				});
				continue;
			}
			const entrySkip = classifyChainEntrySkip(applicable.chain, chainIndex, entry, config);
			if (entrySkip) {
				skips.push(entrySkip);
				continue;
			}
			const targetPool = config.pools.find((candidate) => candidate.name === entry.pool);
			if (!targetPool) {
				skips.push({
					type: "chain-entry",
					poolName: entry.pool,
					reason: "missing-pool",
					detail: `${entry.pool} -> ${entry.model} skipped (pool missing)`,
					chainName: applicable.chain.name,
					chainIndex,
				});
				continue;
			}
			let foundEligible = false;
			for (const member of targetPool.members) {
				if (attemptedProviders.has(member)) {
					skips.push({
						type: "pool-member",
						poolName: targetPool.name,
						reason: "already-attempted",
						detail: `${member} skipped (already attempted this turn)`,
						chainName: applicable.chain.name,
						chainIndex,
					});
					continue;
				}
				const memberSkip = classifyPoolMemberSkip(
					targetPool.name,
					member,
					authStorage,
					this.isMemberExhausted(targetPool, member),
				);
				if (memberSkip) {
					skips.push({
						...memberSkip,
						chainName: applicable.chain.name,
						chainIndex,
					});
					continue;
				}
				foundEligible = true;
				// A chain entry was designed as "pool + the model to use there". Read
				// as "pool + how to translate into it", entry.model becomes the
				// fallback and the session keeps its tier across the hop. Same-pool
				// rotation above already keeps currentModel.id; this makes the two
				// agree instead of contradicting each other 70 lines apart.
				const tierSourceBase = options?.originModel?.baseProvider ?? (pool.baseProvider || currentModel.provider);
				const tierSourceModelId = options?.originModel?.modelId ?? currentModel.id;
				const tierModel = resolveTierEquivalent(
					config.tiers,
					tierSourceBase,
					tierSourceModelId,
					targetPool.baseProvider || member,
				);
				// Fall back to the configured entry model if this member lacks the tier model.
				const tierModelUsable =
					tierModel !== undefined &&
					(registryRef?.find(member, tierModel) !== undefined || registryRef === undefined);
				const useTier = tierModel !== undefined && tierModelUsable;
				candidates.push({
					poolName: targetPool.name,
					provider: member,
					modelId: useTier ? (tierModel as string) : entry.model,
					source: "chain",
					chainName: applicable.chain.name,
					chainIndex,
					// Only annotate when a tier table exists, so configs without one
					// keep byte-identical status lines.
					...(config.tiers
						? useTier
							? {
								modelSource: "tier" as const,
								tierName: findTierName(
									config.tiers,
									tierSourceBase,
									tierSourceModelId,
								),
							}
							: { modelSource: "chain-default" as const }
						: {}),
				});
			}
			if (!foundEligible) {
				skips.push({
					type: "chain-entry",
					poolName: targetPool.name,
					reason: "no-eligible-members",
					detail: `${targetPool.name} -> ${entry.model} skipped (no eligible members)`,
					chainName: applicable.chain.name,
					chainIndex,
				});
			}
		}

		return {
			pool,
			chain: applicable.chain,
			currentChainIndex: applicable.index,
			candidates,
			skips,
		};
	}

	/** Mark a member as exhausted (hit rate limit) */
	markExhausted(providerName: string, errorMessage?: string): void {
		const poolName = this.providerToPool.get(providerName);
		if (!poolName) return;
		const state = this.getOrCreatePoolState(poolName);
		const at = Date.now();
		state.exhausted.set(providerName, at);
		const retryAfterMs = errorMessage === undefined ? undefined : parseRetryAfterMs(errorMessage);
		if (retryAfterMs !== undefined) state.blockedUntil.set(providerName, at + retryAfterMs);
		// Publish only an unambiguous capacity error, so every other pi process and
		// every sub-agent spawned from now on skips this account instead of
		// rediscovering it. An ambiguous refusal stays in this process: see
		// LEDGER_WORTHY_PATTERNS for why a false entry is worse than none.
		if (errorMessage === undefined || isLedgerWorthyLimit(errorMessage)) {
			recordExhaustedInLedger(providerName, at);
		}
	}

	/** Get the next available member in a pool, skipping the current one */
	getNextMember(
		pool: PoolConfig,
		currentProvider: string,
		authStorage: AuthCompat,
	): string | undefined {
		const state = this.getOrCreatePoolState(pool.name);
		const available = this.getAvailableMembers(pool, authStorage);
		if (available.length === 0) return undefined;

		const poolSize = pool.members.length;
		if (poolSize <= 1) {
			return available[0] === currentProvider ? undefined : available[0];
		}

		const currentIndex = pool.members.indexOf(currentProvider);
		const startIndex = currentIndex >= 0 ? currentIndex : state.currentIndex % poolSize;

		for (let step = 1; step <= poolSize; step++) {
			const candidateIndex = (startIndex + step) % poolSize;
			const candidate = pool.members[candidateIndex];
			if (candidate === currentProvider) continue;
			if (!available.includes(candidate)) continue;
			state.currentIndex = candidateIndex;
			return candidate;
		}

		return undefined;
	}

	/**
	 * Pick the best member using built-in quota checkers: the one whose
	 * weekly quota is worth most per hour before it resets (see
	 * pickExpiringFirst). When no member qualifies, the one with the most
	 * remaining quota. Returns undefined if no quota data is available
	 * (caller should fall back to round-robin).
	 *
	 * `includeCurrent` ranks the current provider too, for session start. There
	 * a pool where nobody qualifies yields undefined, so the session stays put.
	 */
	async getQuotaBestMember(
		pool: PoolConfig,
		currentProvider: string,
		authStorage: AuthCompat,
		excludeProviders?: Set<string>,
		options?: { includeCurrent?: boolean; signal?: AbortSignal },
	): Promise<string | undefined> {
		const available = this.getAvailableMembers(pool, authStorage);
		const eligible = available.filter(
			(member) =>
				(options?.includeCurrent || member !== currentProvider) && !(excludeProviders?.has(member)),
		);
		if (eligible.length === 0) return undefined;
		// If only one candidate, skip the network calls.
		if (eligible.length === 1) return eligible[0];

		const accounts: QuotaAccount[] = eligible.map((providerName) => ({
			providerName,
			baseProvider: getBaseProvider(providerName) || providerName,
			displayName: providerName,
			auth: authStorage.get(providerName) as AuthStorageEntry | undefined,
		}));

		try {
			const results = await runQuotaChecks(accounts, options?.signal);
			if (results.length === 0) return undefined;
			const expiring = pickExpiringFirst(results, Date.now());
			if (expiring || options?.includeCurrent) return expiring;
			// runQuotaChecks returns sorted best-first.
			const best = results[0];
			// Only use quota selection when the best result has real data.
			if (best.kind === "error" || best.kind === "missing-auth") return undefined;
			return best.account.providerName;
		} catch {
			// Network failure etc. -- fall back to round-robin.
			return undefined;
		}
	}

	/**
	 * Reorder failover plan candidates based on the pool's strategy.
	 * Mutates plan.candidates in place.
	 */
	private async reorderCandidatesByStrategy(
		pool: PoolConfig,
		plan: FailoverPlan,
		currentModel: Model<Api>,
		ctx: ExtensionContext,
		cascade: FailoverCascadeState,
		lastUserPrompt: string | null,
	): Promise<void> {
		const strategy = pool.strategy || "round-robin";
		if (strategy === "round-robin") return;

		const poolCandidates = plan.candidates.filter(
			(c) => c.source === "pool" && c.poolName === pool.name,
		);
		if (poolCandidates.length < 2 && strategy !== "custom") return;

		if (strategy === "quota-first") {
			try {
				const best = await this.getQuotaBestMember(
					pool,
					currentModel.provider,
					getAuthStorage(ctx),
					cascade.attemptedProviders,
				);
				if (best) {
					const bestIdx = plan.candidates.findIndex(
						(c) => c.provider === best && c.source === "pool",
					);
					if (bestIdx > 0) {
						const [moved] = plan.candidates.splice(bestIdx, 1);
						plan.candidates.unshift(moved);
						this.recordTrace(`${best} ranked first by quota-first in pool ${pool.name}`);
					}
				}
			} catch {
				// Quota check failed -- proceed with default order.
			}
			return;
		}

		if (strategy === "scheduled") {
			const available = poolCandidates.map((c) => c.provider);
			const ordered = getScheduledMemberOrder(pool, available, new Date());
			if (ordered.length === 0) return;

			// Rebuild pool candidates in schedule order, keep chain candidates at the end.
			const chainCandidates = plan.candidates.filter(
				(c) => c.source === "chain" || c.poolName !== pool.name,
			);
			const reordered = ordered
				.map((provider) => poolCandidates.find((c) => c.provider === provider))
				.filter((c): c is FailoverCandidate => Boolean(c));
			plan.candidates = [...reordered, ...chainCandidates];

			const first = ordered[0];
			if (first) {
				this.recordTrace(`${first} ranked first by schedule in pool ${pool.name}`);
			}
			return;
		}

		if (strategy === "custom") {
			const available = poolCandidates.map((c) => c.provider);
			try {
				const best = await runCustomSelector(
					pool,
					available,
					currentModel.provider,
					currentModel.id,
					lastUserPrompt || undefined,
				);
				if (best) {
					const bestIdx = plan.candidates.findIndex(
						(c) => c.provider === best && c.source === "pool",
					);
					if (bestIdx > 0) {
						const [moved] = plan.candidates.splice(bestIdx, 1);
						plan.candidates.unshift(moved);
						this.recordTrace(`${best} ranked first by custom selector in pool ${pool.name}`);
					}
				}
			} catch {
				// Custom selector failed -- proceed with default order.
			}
			return;
		}
	}

	private buildOriginModel(currentModel?: Model<Api>): { baseProvider: string; modelId: string } | undefined {
		if (!currentModel) return undefined;
		const pool = this.getPoolForProvider(currentModel.provider);
		return {
			baseProvider: pool?.baseProvider || getBaseProvider(currentModel.provider) || currentModel.provider,
			modelId: currentModel.id,
		};
	}

	private ensureCascadeState(prompt: string | null, currentModel: Model<Api>): FailoverCascadeState {
		// A continuation without user text still owns a single retry cascade.
		prompt ??= "";

		if (!this.cascadeState || this.cascadeState.prompt !== prompt) {
			this.cascadeState = {
				prompt,
				attemptedProviders: new Set([currentModel.provider]),
				visitedChainIndexes: new Set<number>(),
				retriedInPlace: new Map<string, number>(),
				originModel: this.buildOriginModel(currentModel),
			};
		} else {
			this.cascadeState.attemptedProviders.add(currentModel.provider);
			if (!this.cascadeState.originModel) {
				this.cascadeState.originModel = this.buildOriginModel(currentModel);
			}
		}

		return this.cascadeState;
	}

	isExpectedReplay(prompt: string | null): boolean {
		return prompt !== null && this.expectedReplay === prompt;
	}

	startTurn(prompt: string | null, currentModel?: Model<Api>): void {
		const isReplay = prompt !== null && this.expectedReplay === prompt;
		this.expectedReplay = null;
		if (!prompt) {
			this.cascadeState = null;
			return;
		}
		if (!this.cascadeState || this.cascadeState.prompt !== prompt || !isReplay) {
			this.cascadeState = {
				prompt,
				attemptedProviders: new Set(currentModel ? [currentModel.provider] : []),
				visitedChainIndexes: new Set<number>(),
				retriedInPlace: new Map<string, number>(),
				originModel: this.buildOriginModel(currentModel),
			};
			if (currentModel) {
				const pool = this.getPoolForProvider(currentModel.provider);
				const source = pool ? `pool ${pool.name} (${pool.strategy || "round-robin"})` : "current model";
				this.recordTrace(`turn started on ${currentModel.provider} (${currentModel.id}) via ${source}`);
			}
			return;
		}
		if (currentModel) {
			this.cascadeState.attemptedProviders.add(currentModel.provider);
		}
	}

	clearCascadeState(): void {
		this.cascadeState = null;
	}

	getCascadeStateSnapshot():
		| { prompt: string; attemptedProviders: string[]; visitedChainIndexes: number[] }
		| null {
		if (!this.cascadeState) return null;
		return {
			prompt: this.cascadeState.prompt,
			attemptedProviders: [...this.cascadeState.attemptedProviders],
			visitedChainIndexes: [...this.cascadeState.visitedChainIndexes],
		};
	}

	/**
	 * For a rate limit or rejected OAuth refresh in a pool, switch to the first
	 * usable candidate in the ordered failover plan.
	 * Returns true if rotation happened.
	 */
	async handleError(
		errorMessage: string,
		currentModel: Model<Api> | undefined,
		ctx: ExtensionContext,
		lastUserPrompt: string | null,
		config: MultiPassConfig,
	): Promise<boolean> {
		if (!currentModel) return false;
		if (isNoRotateEnabled()) {
			this.recordTrace("rotation skipped (MULTI_PASS_NO_ROTATE=1)");
			return false;
		}
		// A dead refresh token cannot serve this turn either: fail over, never retry in place.
		const rejectedToken = isRejectedAccessTokenError(errorMessage);
		if (!isRateLimitError(errorMessage) && !isTerminalOAuthRefreshError(errorMessage) && !rejectedToken) return false;

		// A rejected access token: have pi refresh it and replay once on the same
		// account. pi does not retry the turn itself. A second rejection rotates.
		if (rejectedToken && lastUserPrompt) {
			const cascade = this.ensureCascadeState(lastUserPrompt, currentModel);
			cascade.forcedRefresh ??= new Set();
			if (!cascade.forcedRefresh.has(currentModel.provider)) {
				cascade.forcedRefresh.add(currentModel.provider);
				if (await expireRejectedAccessToken(currentModel.provider)) {
					this.recordTrace(`${currentModel.provider} rejected its access token; refreshing it and retrying the same account`);
					this.expectedReplay = lastUserPrompt;
					this.pi.sendUserMessage(lastUserPrompt, { deliverAs: "followUp" });
					return true;
				}
			}
		}

		const pool = this.getPoolForProvider(currentModel.provider);
		if (!pool) return false;

		this.recordTrace(`${currentModel.provider} failed with ${summarizeTraceError(errorMessage)}`);
		const cascade = this.ensureCascadeState(lastUserPrompt, currentModel);

		// Give this account one more go before writing it off.
		//
		// Only on a 400, which is the one error class where the same account can
		// answer the same request seconds later (docs/adr/0001). A 429 arrives
		// after pi exhausted its own retries, and a statusless cap like Codex's
		// means the account has no capacity at all - retrying either one burns
		// requests and delays the rotation that would have worked. See
		// retryInPlaceHelps.
		//
		// Deliberately before markExhausted: a blip must not reach the shared
		// ledger, because that would evict a healthy account for every other
		// process on the machine.
		const inPlaceDelay = retryInPlaceDelayMs();
		const inPlaceMax = retryInPlaceAttempts();
		const inPlaceSpent = cascade.retriedInPlace.get(currentModel.provider) ?? 0;
		if (
			inPlaceDelay > 0 &&
			inPlaceMax > 0 &&
			lastUserPrompt &&
			retryInPlaceHelps(errorMessage) &&
			!isTerminalOAuthRefreshError(errorMessage) &&
			inPlaceSpent < inPlaceMax
		) {
			const attempt = inPlaceSpent + 1;
			cascade.retriedInPlace.set(currentModel.provider, attempt);
			this.recordTrace(
				`${currentModel.provider} refused this request; retrying the same account in ${Math.round(inPlaceDelay / 1000)}s (attempt ${attempt} of ${inPlaceMax}) before rotating`,
			);
			ctx.ui.setStatus(
				"multi-pass",
				`pool:${pool.name} | retrying ${currentModel.provider} (${currentModel.id}) ${attempt}/${inPlaceMax}`,
			);
			await new Promise((resolve) => setTimeout(resolve, inPlaceDelay));
			this.expectedReplay = lastUserPrompt;
			this.pi.sendUserMessage(lastUserPrompt, { deliverAs: "followUp" });
			return true;
		}

		// Mark current as exhausted before planning the cascade.
		this.markExhausted(currentModel.provider, errorMessage);
		cascade.failures ??= new Map();
		cascade.failures.set(
			currentModel.provider,
			isTerminalOAuthRefreshError(errorMessage) || rejectedToken ? "sign-in expired" : "rate-limited",
		);

		const plan = this.buildFailoverPlan(
			currentModel,
			config,
			getAuthStorage(ctx),
			{
				attemptedProviders: cascade.attemptedProviders,
				visitedChainIndexes: cascade.visitedChainIndexes,
				originModel: cascade.originModel,
			},
		);

		// Strategy-aware reordering of pool candidates before failover.
		await this.reorderCandidatesByStrategy(
			pool,
			plan,
			currentModel,
			ctx,
			cascade,
			lastUserPrompt,
		);

		// Normal rotation is not a warning: skips and hops go to the routing
		// trace (/pool trace), and the turn gets one status line at the end.
		// Reasons Joel must fix are kept for the exhausted line.
		const labels = loadEffectiveConfig(ctx.cwd);
		const actions: string[] = [];
		for (const skip of plan.skips) {
			this.recordTrace(skip.detail);
			const action = formatSkipAction(skip, labels);
			if (action) actions.push(action);
		}

		let nextCandidate: FailoverCandidate | undefined;
		for (const candidate of plan.candidates) {
			const model = ctx.modelRegistry.find(candidate.provider, candidate.modelId);
			if (!model) {
				this.recordTrace(`${candidate.provider} -> ${candidate.modelId} skipped (model missing at runtime)`);
				actions.push(`${candidate.provider} has no model ${candidate.modelId} (fix the model in /pool chain)`);
				continue;
			}
			if (!(await setModelKeepThinking(this.pi, model))) {
				this.recordTrace(`${candidate.provider} skipped (authentication unavailable during switch)`);
				actions.push(`${candidate.provider} not signed in (${formatLoginCommand(candidate.provider, labels)})`);
				continue;
			}
			nextCandidate = candidate;
			break;
		}
		if (!nextCandidate) {
			ctx.ui.notify(formatFailoverExhausted(pool.name, currentModel.provider, actions), "warning");
			ctx.ui.setStatus("multi-pass", formatFailoverStatus(null, pool.name));
			this.recordTrace(`failover exhausted in pool ${pool.name}`);
			return false;
		}

		cascade.attemptedProviders.add(nextCandidate.provider);
		if (typeof nextCandidate.chainIndex === "number") {
			cascade.visitedChainIndexes.add(nextCandidate.chainIndex);
		}

		this.recordTrace(formatFailoverTransition(pool.name, currentModel.provider, nextCandidate, errorMessage));
		ctx.ui.setStatus("multi-pass", formatFailoverSummary(nextCandidate, cascade.failures));
		const route = nextCandidate.source === "chain"
			? `chain ${nextCandidate.chainName}#${(nextCandidate.chainIndex ?? 0) + 1}`
			: `pool ${nextCandidate.poolName} (${pool.strategy || "round-robin"})`;
		this.recordTrace(`selected ${nextCandidate.provider} (${nextCandidate.modelId}) via ${route}`);

		// Switching the model is not the same as running the turn. pi retries the
		// failed turn on the new account only for the statuses in piWillRetryTurn;
		// a 400 - which is how Anthropic reports subscription exhaustion - it never
		// retries. Measured 2026-09-02 in a real pane: the cascade
		// anthropic -> anthropic-2 -> openai-codex needed three separate prompts,
		// one per rotation, because each rotation stopped here.
		//
		// A human presses Enter again and barely notices. A sub-agent cannot: it
		// ends up parked on a healthy account with its task unexecuted, printing no
		// completion sentinel, and its parent polls it until timeout. So replay,
		// but only when pi will not - c9f4b3f removed the unconditional replay for
		// the opposite reason, one duplicate follow-up per failed account, and
		// tests/failover-turn-integrity-check.mjs still guards that direction.
		//
		// "followUp" rather than "steer": this is a new turn on the new provider,
		// not an injection into the turn that just failed. Without deliverAs, pi
		// 0.84.4 throws "Agent is already processing", because failover runs while
		// the failed turn is still streaming.
		if (lastUserPrompt && !piWillRetryTurn(errorMessage)) {
			this.expectedReplay = lastUserPrompt;
			this.pi.sendUserMessage(lastUserPrompt, { deliverAs: "followUp" });
			this.recordTrace("queued follow-up because pi will not retry this error");
		} else if (piWillRetryTurn(errorMessage)) {
			this.recordTrace("waiting for pi to retry the turn");
		} else {
			this.recordTrace("turn cannot be replayed because no prompt was captured");
		}

		return true;
	}

	/**
	 * Before a run starts on an account whose own refusal named a reset time still
	 * in the future, move to the first eligible failover candidate instead of
	 * spending a request the provider already said it will refuse. Returns true
	 * when the model changed.
	 */
	async leaveBlockedProvider(ctx: ExtensionContext, config: MultiPassConfig): Promise<boolean> {
		if (isNoRotateEnabled()) return false;
		const currentModel = ctx.model;
		if (!currentModel) return false;
		const until = this.getBlockedUntil(currentModel.provider);
		if (until === undefined) return false;
		const plan = this.buildFailoverPlan(currentModel, config, getAuthStorage(ctx), {
			originModel: this.buildOriginModel(currentModel),
		});
		for (const skip of plan.skips) this.recordTrace(skip.detail);
		for (const candidate of plan.candidates) {
			const model = ctx.modelRegistry.find(candidate.provider, candidate.modelId);
			if (!model || !(await setModelKeepThinking(this.pi, model))) continue;
			const reason = `${currentModel.provider} blocked until ${new Date(until).toISOString()}`;
			this.recordTrace(`turn moved off ${reason}; selected ${candidate.provider} (${candidate.modelId})`);
			ctx.ui.setStatus("multi-pass", `switched to ${candidate.provider} (${reason})`);
			return true;
		}
		this.recordTrace(`${currentModel.provider} blocked until ${new Date(until).toISOString()}; no eligible target`);
		return false;
	}

	getPoolConfigs(): PoolConfig[] {
		return Array.from(this.pools.values());
	}

	getAllPoolConfigs(config: MultiPassConfig): PoolConfig[] {
		return config.pools || [];
	}
}

// ==========================================================================
// /subs command handlers
// ==========================================================================

function getSubscriptionSource(config: MultiPassConfig, entry: SubEntry): "config" | "env" {
	return config.subscriptions.find(
		(s) => s.provider === entry.provider && s.index === entry.index,
	)
		? "config"
		: "env";
}

function formatSubscriptionMeta(
	entry: SubEntry,
	config: MultiPassConfig,
	authStorage: AuthCompat,
): string {
	const name = subProviderName(entry);
	const hasAuth = authStorage.hasAuth(name);
	const status = providersRequiringReauthentication.has(name)
		? "[sign-in expired]"
		: hasAuth
			? "[logged in]"
			: "[not logged in]";
	const source = getSubscriptionSource(config, entry);
	return `${status} (${source})`;
}

function formatSubscriptionListLine(
	entry: SubEntry,
	config: MultiPassConfig,
	authStorage: AuthCompat,
): string {
	return `${subDisplayName(entry)} -- ${formatSubscriptionMeta(entry, config, authStorage)}`;
}

function normalizeSwitchAllowedProviderNames(cwd: string): string[] | undefined {
	const project = loadProjectConfig(cwd);
	if (!project?.allowedSubs || project.allowedSubs.length === 0) return undefined;
	const normalized = [...new Set(project.allowedSubs.map((value) => value.trim()).filter(Boolean))];
	return normalized.length > 0 ? normalized : undefined;
}

function getSwitchableProviderOptions(
	ctx: ExtensionContext | ExtensionCommandContext,
): Array<{ providerName: string; label: string; description: string }> {
	const effective = loadEffectiveConfig(ctx.cwd);
	const allowedProviderNames = normalizeSwitchAllowedProviderNames(ctx.cwd);
	const allowed = allowedProviderNames ? new Set(allowedProviderNames) : undefined;
	const options: Array<{ providerName: string; label: string; description: string }> = [];
	const seen = new Set<string>();
	const push = (providerName: string, label: string, description: string) => {
		if (allowed && !allowed.has(providerName)) return;
		if (!getAuthStorage(ctx).hasAuth(providerName)) return;
		if (seen.has(providerName)) return;
		seen.add(providerName);
		options.push({ providerName, label, description });
	};

	for (const providerName of SUPPORTED_PROVIDERS) {
		push(
			providerName,
			getProviderDisplayName(providerName, effective.subscriptions, effective.providerLabels),
			"base provider",
		);
	}
	for (const entry of effective.subscriptions) {
		const providerName = subProviderName(entry);
		push(
			providerName,
			getProviderDisplayName(providerName, effective.subscriptions, effective.providerLabels),
			"extra subscription",
		);
	}
	for (const pool of effective.pools) {
		if (!pool.enabled) continue;
		for (const member of pool.members) {
			const labeled = getProviderDisplayName(member, effective.subscriptions, effective.providerLabels);
			push(
				member,
				labeled !== member ? labeled : `${pool.name} (${member})`,
				`pool: ${pool.name}`,
			);
		}
	}
	return options;
}

function resolveProviderFamily(providerName: string, pools: PoolConfig[]): string {
	const base = getBaseProvider(providerName);
	if (base) return base;
	const pool = pools.find((p) => p.members.includes(providerName) || p.baseProvider === providerName);
	return pool?.baseProvider || providerName;
}

function resolveChainDefaultModelId(effective: EffectiveConfig, providerName: string): string | undefined {
	for (const chain of effective.chains) {
		if (!chain.enabled) continue;
		for (const entry of chain.entries) {
			if (!entry.enabled || !entry.model) continue;
			const pool = effective.pools.find((p) => p.name === entry.pool && p.enabled);
			if (!pool) continue;
			if (pool.members.includes(providerName) || pool.baseProvider === providerName) {
				return entry.model;
			}
		}
	}
	return undefined;
}

// Resolve before setModelKeepThinking so the session and confirmation see one target.
function resolveSwitchTargetModel(
	ctx: ExtensionContext | ExtensionCommandContext,
	providerName: string,
	preferredModelId?: string,
	currentProvider?: string,
): Model<Api> | undefined {
	if (!getAuthStorage(ctx).hasAuth(providerName)) return undefined;
	const catalog = ctx.modelRegistry.getAvailable?.() ?? ctx.modelRegistry.getAll?.() ?? [];
	const models = catalog.filter(model => model.provider === providerName);
	const pick = (id: string) => {
		if (/^(?:anthropic|openai(?:-codex)?)(?:-\d+)?$/.test(providerName)) {
			const family = (name: string) => name.split(/[-.]/).filter(part => !/^\d+$/.test(part)).join("-");
			const version = (name: string) => name.replace(/-\d{8}$/, "").match(/\d+/g)?.join(".") ?? "";
			const wanted = family(id);
			const [latest] = models.filter(model => family(model.id) === wanted).sort((a, b) =>
				version(b.id).localeCompare(version(a.id), "en", { numeric: true }) ||
				Number(/-\d{8}$/.test(a.id)) - Number(/-\d{8}$/.test(b.id)));
			if (latest) return latest;
		}
		return ctx.modelRegistry.find(providerName, id);
	};
	const effective = loadEffectiveConfig(ctx.cwd);
	const sameFamily = currentProvider && resolveProviderFamily(currentProvider, effective.pools) ===
		resolveProviderFamily(providerName, effective.pools);
	const chainId = sameFamily ? undefined : resolveChainDefaultModelId(effective, providerName);
	for (const id of [chainId, preferredModelId]) {
		const chosen = id && pick(id);
		if (chosen) return chosen;
	}
	const baseProvider = getBaseProvider(providerName);
	if (baseProvider) {
		for (const baseModel of getModels(baseProvider as any) as Model<Api>[]) {
			const candidate = pick(baseModel.id);
			if (candidate) return candidate;
		}
	}
	return models.length ? pick(models[0].id) : undefined;
}

async function handleSubsSwitch(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	requestedProviderName?: string,
): Promise<void> {
	const options = getSwitchableProviderOptions(ctx);
	if (options.length === 0) {
		const allowedProviderNames = normalizeSwitchAllowedProviderNames(ctx.cwd);
		const suffix = allowedProviderNames && allowedProviderNames.length > 0
			? ` for this project restriction (${allowedProviderNames.join(", ")})`
			: "";
		ctx.ui.notify(`No authenticated subscriptions are available to switch${suffix}.`, "info");
		return;
	}

	let providerName = requestedProviderName?.trim();
	if (!providerName) {
		providerName = await showWrappedSelect(ctx, {
			title: "Switch Subscription",
			subtitle: "Select the subscription/provider to use now.",
			items: options.map((option) => ({
				value: option.providerName,
				label: option.label,
				description: option.description,
			})),
			initialValue: ctx.model?.provider,
			confirmHint: "switch",
			cancelHint: "back",
		});
		if (!providerName) return;
	}

	const selected = options.find((option) => option.providerName === providerName);
	if (!selected) {
		ctx.ui.notify(`Subscription not available for switching: ${providerName}`, "error");
		return;
	}

	const nextModel = resolveSwitchTargetModel(ctx, selected.providerName, ctx.model?.id, ctx.model?.provider);
	if (!nextModel) {
		ctx.ui.notify(`No selectable models found for ${selected.label}.`, "error");
		return;
	}
	if (ctx.model?.provider === nextModel.provider && ctx.model?.id === nextModel.id) {
		ctx.ui.notify(`Already using ${selected.label} (${nextModel.id}).`, "info");
		return;
	}

	const success = await setModelKeepThinking(pi, nextModel);
	if (!success) {
		ctx.ui.notify(`Failed to switch to ${selected.label}.`, "error");
		return;
	}
	ctx.ui.notify(`Switched to ${selected.label} (${nextModel.id}).`, "info");
}

async function renameSubscriptionLabel(
	ctx: ExtensionCommandContext,
	config: MultiPassConfig,
	entry: SubEntry,
): Promise<void> {
	const previousName = subDisplayName(entry);
	const nextLabel = await ctx.ui.input(
		"Friendly label (optional)",
		entry.label || "e.g. work, personal, team, outlook",
	);
	if (nextLabel === undefined) return;

	entry.label = nextLabel.trim() || undefined;
	saveGlobalConfig(config);

	const nextName = subDisplayName(entry);
	if (nextName === previousName) {
		ctx.ui.notify(`No changes for ${nextName}.`, "info");
		return;
	}

	ctx.ui.notify(`Updated ${previousName} -> ${nextName}`, "info");
}

async function removeSubscriptionEntry(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	config: MultiPassConfig,
	entry: SubEntry,
	poolManager: PoolManager,
): Promise<void> {
	const confirmed = await ctx.ui.confirm(
		"Confirm removal",
		`Remove ${subDisplayName(entry)}?\nThis will also logout if authenticated.`,
	);
	if (!confirmed) return;

	const name = subProviderName(entry);
	if (getAuthStorage(ctx).hasAuth(name)) {
		await getAuthStorage(ctx).logout(name);
	}
	providersRequiringReauthentication.delete(name);
	pi.unregisterProvider(name);

	for (const pool of config.pools) {
		pool.members = pool.members.filter((member) => member !== name);
	}
	const removedPoolNames = new Set(
		config.pools.filter((pool) => pool.members.length === 0).map((pool) => pool.name),
	);
	config.pools = config.pools.filter((pool) => pool.members.length > 0);
	if (removedPoolNames.size > 0) {
		const pruned = pruneRemovedPoolReferences(config.chains, removedPoolNames);
		config.chains = pruned.chains;
	}
	config.subscriptions = config.subscriptions.filter(
		(candidate) => !(candidate.provider === entry.provider && candidate.index === entry.index),
	);

	saveGlobalConfig(config);
	ctx.modelRegistry.refresh();
	reloadPoolManagerForCurrentProject(ctx, poolManager);
	ctx.ui.notify(`Removed ${subDisplayName(entry)}`, "info");
}

async function showSubscriptionActions(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	config: MultiPassConfig,
	entry: SubEntry,
	poolManager: PoolManager,
): Promise<void> {
	const source = getSubscriptionSource(config, entry);
	if (source === "env") {
		await showWrappedSelect(ctx, {
			title: `Subscription: ${subDisplayName(entry)}`,
			subtitle: "This entry comes from MULTI_SUB and is read-only here.",
			items: [
				{
					value: subProviderName(entry),
					label: formatSubscriptionListLine(entry, config, getAuthStorage(ctx)),
				},
			],
			confirmHint: "back",
			cancelHint: "back",
		});
		return;
	}

	const name = subProviderName(entry);
	const authStorage = getAuthStorage(ctx);
	const hasAuth = authStorage.hasAuth(name);
	const auth = authStorage.get(name);
	const needsReauthentication = providersRequiringReauthentication.has(name);
	const actionItems: SelectItem[] = [
		{ value: "rename", label: "rename", description: "Change friendly label" },
		...(hasAuth && auth?.type === "oauth"
			? [{
				value: "reauthenticate",
				label: "re-authenticate",
				description: needsReauthentication
					? "Replace the rejected OAuth credential"
					: "Replace the saved OAuth credential",
			}]
			: []),
		hasAuth
			? { value: "logout", label: "logout", description: "Log out this subscription" }
			: { value: "login", label: "login", description: "Start the OAuth login for this subscription" },
		{ value: "remove", label: "remove", description: "Remove this subscription" },
	];

	const action = await showWrappedSelect(ctx, {
		title: subDisplayName(entry),
		subtitle: "Escape returns to the subscriptions list.",
		items: actionItems,
		confirmHint: "open",
		cancelHint: "back",
	});
	if (!action) return;

	if (action === "rename") {
		return renameSubscriptionLabel(ctx, config, entry);
	}
	if (action === "login") {
		await loginSubscription(ctx, entry);
		return;
	}
	if (action === "reauthenticate") {
		const confirmed = await ctx.ui.confirm(
			`Re-authenticate ${subDisplayName(entry)}`,
			"The saved OAuth credential will be removed before starting a new login. Continue?",
		);
		if (!confirmed) return;
		await authStorage.logout(name);
		providersRequiringReauthentication.delete(name);
		// Fork: start the OAuth flow right away (loginSubscription) instead of
		// sending the user to /login.
		await loginSubscription(ctx, entry);
		return;
	}
	if (action === "logout") {
		await authStorage.logout(name);
		providersRequiringReauthentication.delete(name);
		ctx.ui.notify(`Logged out of ${subDisplayName(entry)}`, "info");
		return;
	}
	if (action === "remove") {
		return removeSubscriptionEntry(pi, ctx, config, entry, poolManager);
	}
}

async function handleSubsList(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	config: MultiPassConfig,
	poolManager: PoolManager,
): Promise<void> {
	let preferredProviderName: string | undefined = ctx.model?.provider;

	while (true) {
		const envEntries = parseEnvConfig();
		const all = normalizeEntries(mergeConfigs(config, envEntries));

		if (all.length === 0) {
			ctx.ui.notify("No extra subscriptions configured. Use /subs add to create one.", "info");
			return;
		}

		const selectedProviderName = await showWrappedSelect(ctx, {
			title: "Extra Subscriptions",
			subtitle: "Select a subscription for quick actions.",
			items: all.map((entry) => ({
				value: subProviderName(entry),
				label: subDisplayName(entry),
				description: formatSubscriptionMeta(entry, config, getAuthStorage(ctx)),
			})),
			initialValue: preferredProviderName,
			confirmHint: "open",
			cancelHint: "close",
		});
		if (!selectedProviderName) return;

		preferredProviderName = selectedProviderName;
		const entry = all.find((candidate) => subProviderName(candidate) === selectedProviderName);
		if (!entry) continue;
		await showSubscriptionActions(pi, ctx, config, entry, poolManager);
	}
}

async function handleSubsAdd(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const providerItems: SelectItem[] = SUPPORTED_PROVIDERS.map((provider) => ({
		value: provider,
		label: provider,
		description: PROVIDER_TEMPLATES[provider]?.displayName,
	}));

	const provider = await showWrappedSelect(ctx, {
		title: "Select provider to add",
		items: providerItems,
		confirmHint: "select",
		cancelHint: "close",
	});
	if (!provider) return;

	if (!PROVIDER_TEMPLATES[provider]) {
		ctx.ui.notify(`Unknown provider: ${provider}`, "error");
		return;
	}

	const label = await ctx.ui.input("Label (optional)", "e.g. work, personal");

	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const allEntries = normalizeEntries(mergeConfigs(config, envEntries));
	const usedIndices = new Set(
		allEntries.filter((e) => e.provider === provider).map((e) => e.index),
	);
	let nextIndex = 2;
	while (usedIndices.has(nextIndex)) nextIndex++;

	const entry: SubEntry = {
		provider,
		index: nextIndex,
		label: label?.trim() || undefined,
	};

	config.subscriptions.push(entry);
	saveGlobalConfig(config);

	registerSub(pi, entry);
	ctx.modelRegistry.refresh();

	const loginNow = await ctx.ui.confirm(
		subDisplayName(entry),
		`Created ${subDisplayName(entry)}.\n\nLogin now?`,
	);

	if (loginNow) {
		await loginSubscription(ctx, entry);
	} else {
		ctx.ui.notify(`Added ${subDisplayName(entry)}. Use /subs login to authenticate.`, "info");
	}
}

async function handleSubsRemove(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const config = loadGlobalConfig();
	if (config.subscriptions.length === 0) {
		ctx.ui.notify("No saved subscriptions to remove.", "info");
		return;
	}

	const selectedProviderName = await showWrappedSelect(ctx, {
		title: "Remove subscription",
		subtitle: "Select a saved subscription to remove.",
		initialValue: ctx.model?.provider,
		items: config.subscriptions.map((entry) => ({
			value: subProviderName(entry),
			label: subDisplayName(entry),
			description: getAuthStorage(ctx).hasAuth(subProviderName(entry))
				? "logged in"
				: "not logged in",
		})),
		confirmHint: "remove",
		cancelHint: "back",
	});
	if (!selectedProviderName) return;

	const entry = config.subscriptions.find(
		(candidate) => subProviderName(candidate) === selectedProviderName,
	);
	if (!entry) return;

	return removeSubscriptionEntry(pi, ctx, config, entry, poolManager);
}

async function handleSubsLogin(ctx: ExtensionCommandContext): Promise<void> {
	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const all = normalizeEntries(mergeConfigs(config, envEntries));
	const authStorage = getAuthStorage(ctx);
	const loginCandidates = all.filter((entry) => {
		const name = subProviderName(entry);
		return !authStorage.hasAuth(name) || authStorage.get(name)?.type === "oauth";
	});

	if (loginCandidates.length === 0) {
		ctx.ui.notify(
			all.length === 0
				? "No subscriptions configured. Use /subs add first."
				: "All subscriptions use API keys and are already configured.",
			"info",
		);
		return;
	}

	const selectedProviderName = await showWrappedSelect(ctx, {
		title: "Login to subscription",
		subtitle: "Logged-in OAuth subscriptions can be re-authenticated.",
		initialValue: ctx.model?.provider,
		items: loginCandidates.map((entry) => {
			const name = subProviderName(entry);
			const hasAuth = authStorage.hasAuth(name);
			return {
				value: name,
				label: subDisplayName(entry),
				description: providersRequiringReauthentication.has(name)
					? "sign-in expired; re-authenticate"
					: hasAuth
						? "logged in; re-authenticate"
						: "not logged in",
			};
		}),
		confirmHint: "open",
		cancelHint: "back",
	});
	if (!selectedProviderName) return;

	const entry = loginCandidates.find(
		(candidate) => subProviderName(candidate) === selectedProviderName,
	);
	if (!entry) return;

	if (authStorage.hasAuth(selectedProviderName)) {
		const confirmed = await ctx.ui.confirm(
			`Re-authenticate ${subDisplayName(entry)}`,
			"The saved OAuth credential will be removed before starting a new login. Continue?",
		);
		if (!confirmed) return;
		await authStorage.logout(selectedProviderName);
		providersRequiringReauthentication.delete(selectedProviderName);
	}

	await loginSubscription(ctx, entry);
}

async function handleSubsLogout(ctx: ExtensionCommandContext): Promise<void> {
	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const all = normalizeEntries(mergeConfigs(config, envEntries));

	const loggedIn = all.filter((entry) =>
		getAuthStorage(ctx).hasAuth(subProviderName(entry)),
	);

	if (loggedIn.length === 0) {
		ctx.ui.notify("No subscriptions are currently logged in.", "info");
		return;
	}

	const selectedProviderName = await showWrappedSelect(ctx, {
		title: "Logout from subscription",
		subtitle: "Select a subscription to log out.",
		initialValue: ctx.model?.provider,
		items: loggedIn.map((entry) => ({
			value: subProviderName(entry),
			label: subDisplayName(entry),
			description: "logged in",
		})),
		confirmHint: "logout",
		cancelHint: "back",
	});
	if (!selectedProviderName) return;

	const entry = loggedIn.find((candidate) => subProviderName(candidate) === selectedProviderName);
	if (!entry) return;

	await getAuthStorage(ctx).logout(subProviderName(entry));
	providersRequiringReauthentication.delete(subProviderName(entry));
	ctx.ui.notify(`Logged out of ${subDisplayName(entry)}`, "info");
}

async function handleSubsStatus(ctx: ExtensionCommandContext): Promise<void> {
	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const all = normalizeEntries(mergeConfigs(config, envEntries));

	if (all.length === 0) {
		ctx.ui.notify("No extra subscriptions configured.", "info");
		return;
	}

	const lines: string[] = [];
	for (const entry of all) {
		const name = subProviderName(entry);
		const cred = getAuthStorage(ctx).get(name);
		const hasAuth = getAuthStorage(ctx).hasAuth(name);

		let status: string;
		if (providersRequiringReauthentication.has(name)) {
			status = "sign-in expired (use /subs login)";
		} else if (!hasAuth) {
			status = "not logged in";
		} else if (cred?.type === "oauth") {
			const expiresIn = typeof cred.expires === "number" ? cred.expires - Date.now() : 0;
			if (expiresIn > 0) {
				const mins = Math.round(expiresIn / 60000);
				status = `logged in (expires ${mins}m)`;
			} else {
				status = "logged in (token expired, will refresh)";
			}
		} else {
			status = "logged in (api key)";
		}

		const modelCount = (getModels(entry.provider as any) as Model<Api>[]).length;
		const source = config.subscriptions.find(
			(s) => s.provider === entry.provider && s.index === entry.index,
		)
			? "saved"
			: "env";

		// Check if in any pool
		const inPools = config.pools
			.filter((p) => p.members.includes(name))
			.map((p) => p.name);
		const poolInfo = inPools.length > 0 ? ` | pools: ${inPools.join(", ")}` : "";

		lines.push(
			`${subDisplayName(entry)} | ${status} | ${modelCount} models | ${source}${poolInfo}`,
		);
	}

	await showWrappedSelect(ctx, {
		title: "Subscription Status",
		subtitle: "Press Enter or Escape to go back.",
		items: lines.map((line, index) => ({ value: `${index}:${line}`, label: line })),
		confirmHint: "back",
		cancelHint: "back",
	});
}

// ==========================================================================
// /pool command handlers
// ==========================================================================

/** Get all provider names that belong to a base provider type (including the original) */
function getAllProvidersForBase(
	baseProvider: string,
	allSubs: SubEntry[],
): string[] {
	const providers = [baseProvider]; // original
	for (const entry of allSubs) {
		if (entry.provider === baseProvider) {
			providers.push(subProviderName(entry));
		}
	}
	return providers;
}

function createPoolValidationMessage(members: string[]): string | null {
	if (members.length < 1) {
		return "Pool needs at least 1 member.";
	}
	return null;
}

const SCHEDULE_WINDOW_FORMAT_HINT =
	'hours "9-17" or "09:00-17:00", days "mon-fri" or "sat", dates "2026-01-01..2026-01-31"';

/** Parse a human-friendly schedule window like "9-17 mon-fri" or "22-6". */
function parseScheduleWindowInput(raw: string): ScheduleWindow | null {
	const window: ScheduleWindow = {};
	const parts = raw.trim().split(/\s+/);

	for (const part of parts) {
		// Hour range: "9-17", "22-6", or clock form "09:00-17:00".
		// ScheduleWindow.hours holds whole hours only, so a clock form with
		// non-zero minutes is rejected rather than silently truncated.
		const hourMatch = part.match(/^(\d{1,2})(?::(\d{2}))?-(\d{1,2})(?::(\d{2}))?$/);
		if (hourMatch) {
			const start = parseInt(hourMatch[1], 10);
			const end = parseInt(hourMatch[3], 10);
			const startMinutes = hourMatch[2] ? parseInt(hourMatch[2], 10) : 0;
			const endMinutes = hourMatch[4] ? parseInt(hourMatch[4], 10) : 0;
			if (
				startMinutes === 0 &&
				endMinutes === 0 &&
				start >= 0 &&
				start <= 23 &&
				end >= 0 &&
				end <= 23
			) {
				window.hours = [start, end];
				continue;
			}
			return null;
		}
		// Day range: "mon-fri" or single day: "mon"
		const dayRangeMatch = part.match(/^([a-z]{3})-([a-z]{3})$/);
		if (dayRangeMatch) {
			const startDay = dayRangeMatch[1] as DayOfWeek;
			const endDay = dayRangeMatch[2] as DayOfWeek;
			const startIdx = ALL_DAYS.indexOf(startDay);
			const endIdx = ALL_DAYS.indexOf(endDay);
			if (startIdx >= 0 && endIdx >= 0) {
				const days: DayOfWeek[] = [];
				for (let i = startIdx; i !== (endIdx + 1) % 7; i = (i + 1) % 7) {
					days.push(ALL_DAYS[i]);
				}
				days.push(ALL_DAYS[endIdx]);
				window.days = [...new Set(days)];
				continue;
			}
		}
		// Single day
		if (ALL_DAYS.includes(part as DayOfWeek)) {
			window.days = window.days || [];
			if (!window.days.includes(part as DayOfWeek)) {
				window.days.push(part as DayOfWeek);
			}
			continue;
		}
		// Date range: "2025-01-01..2025-01-31"
		const dateMatch = part.match(/^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/);
		if (dateMatch) {
			window.dateRange = { from: dateMatch[1], to: dateMatch[2] };
		}
	}

	if (!window.hours && !window.days && !window.dateRange) return null;
	return window;
}

/**
 * Prompt for a "preferred" member's time window and build its schedule.
 *
 * Unparseable input used to be discarded in silence, which is worse than it
 * sounds: a member with role "preferred" and zero windows is treated as ALWAYS
 * active (getScheduledMemberState), so typing "09:00-18:00" in the wrong format
 * produced a pool that looked scheduled and behaved unscheduled. Now the input
 * is either understood, or the user is told it was not.
 */
async function promptPreferredMemberSchedule(
	ctx: ExtensionCommandContext,
	member: string,
): Promise<MemberSchedule> {
	const windowDef = await ctx.ui.input(
		`Time window for ${member}`,
		`${SCHEDULE_WINDOW_FORMAT_HINT} (empty = always active)`,
	);
	const schedule: MemberSchedule = { role: "preferred", windows: [] };
	const raw = windowDef?.trim();
	if (!raw) return schedule;

	const window = parseScheduleWindowInput(raw);
	if (window) {
		schedule.windows = [window];
		return schedule;
	}

	ctx.ui.notify(
		`Could not read "${raw}" as a time window, so ${member} stays always active. Accepted: ${SCHEDULE_WINDOW_FORMAT_HINT}.`,
		"warning",
	);
	return schedule;
}

/**
 * Staged "allowed subs" list for the project restriction editor.
 *
 * Seeded from the saved config on purpose: the editor exits into its save path
 * on both [Done - save] and Escape, so starting from an empty list meant merely
 * opening the screen and backing out wiped an existing restriction and reported
 * "Project restriction cleared".
 */
function initialAllowedSubs(projectConf: ProjectConfig | undefined, allProviderNames: string[]): string[] {
	const saved = projectConf?.allowedSubs ?? [];
	return saved.filter((provider) => allProviderNames.includes(provider));
}

function buildPoolConfig(input: {
	name: string;
	baseProvider: string;
	members: string[];
	enabled?: boolean;
	strategy?: PoolStrategy;
	memberSchedule?: Record<string, MemberSchedule>;
	selectorScript?: string;
}): { ok: true; pool: PoolConfig } | { ok: false; error: string } {
	const name = input.name.trim();
	if (!name) {
		return { ok: false, error: "Pool name is required." };
	}
	const validation = createPoolValidationMessage(input.members);
	if (validation) {
		return { ok: false, error: validation };
	}
	const pool: PoolConfig = {
		name,
		baseProvider: input.baseProvider,
		members: [...input.members],
		enabled: input.enabled ?? true,
	};
	if (input.strategy && input.strategy !== "round-robin") {
		pool.strategy = input.strategy;
	}
	if (input.memberSchedule && Object.keys(input.memberSchedule).length > 0) {
		pool.memberSchedule = input.memberSchedule;
	}
	if (input.selectorScript) {
		pool.selectorScript = input.selectorScript;
	}
	return { ok: true, pool };
}

function persistPoolConfig(
	config: MultiPassConfig,
	pool: PoolConfig,
): { action: "created" | "updated"; config: MultiPassConfig } {
	const existingIdx = config.pools.findIndex((candidate) => candidate.name === pool.name);
	if (existingIdx >= 0) {
		config.pools[existingIdx] = pool;
		return { action: "updated", config };
	}
	config.pools.push(pool);
	return { action: "created", config };
}

function reloadPoolManagerForCurrentProject(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): void {
	poolManager.loadPools(loadEffectiveConfig(ctx.cwd).pools);
}

function renamePoolReferences(
	chains: ChainConfig[],
	previousName: string,
	nextName: string,
): number {
	let updatedEntries = 0;
	for (const chain of chains) {
		for (const entry of chain.entries) {
			if (entry.pool !== previousName) continue;
			entry.pool = nextName;
			updatedEntries += 1;
		}
	}
	return updatedEntries;
}

function pruneRemovedPoolReferences(
	chains: ChainConfig[],
	removedPoolNames: Set<string>,
): { chains: ChainConfig[]; removedEntries: number; removedChains: number } {
	let removedEntries = 0;
	let removedChains = 0;

	for (const chain of chains) {
		const beforeCount = chain.entries.length;
		chain.entries = chain.entries.filter((entry) => !removedPoolNames.has(entry.pool));
		removedEntries += beforeCount - chain.entries.length;
	}

	const remainingChains = chains.filter((chain) => {
		if (chain.entries.length > 0) return true;
		removedChains += 1;
		return false;
	});

	return { chains: remainingChains, removedEntries, removedChains };
}

async function renamePoolConfig(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	config: MultiPassConfig,
	pool: PoolConfig,
): Promise<void> {
	const previousName = pool.name;
	const nextName = await ctx.ui.input("Pool name", pool.name);
	if (nextName === undefined) return;

	const trimmedName = nextName.trim();
	if (!trimmedName) {
		ctx.ui.notify("Pool name is required.", "warning");
		return;
	}
	if (trimmedName === previousName) {
		ctx.ui.notify(`No changes for pool "${previousName}".`, "info");
		return;
	}
	if (config.pools.some((candidate) => candidate.name === trimmedName)) {
		ctx.ui.notify(`Pool "${trimmedName}" already exists.`, "warning");
		return;
	}

	pool.name = trimmedName;
	const updatedEntries = renamePoolReferences(config.chains, previousName, trimmedName);
	saveGlobalConfig(config);
	reloadPoolManagerForCurrentProject(ctx, poolManager);
	ctx.ui.notify(
		updatedEntries > 0
			? `Renamed pool "${previousName}" -> "${trimmedName}" and updated ${updatedEntries} chain entr${updatedEntries === 1 ? "y" : "ies"}.`
			: `Renamed pool "${previousName}" -> "${trimmedName}".`,
		"info",
	);
}

async function editPoolMembers(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	config: MultiPassConfig,
	pool: PoolConfig,
): Promise<void> {
	const envEntries = parseEnvConfig();
	const allSubs = normalizeEntries(mergeConfigs(config, envEntries));
	const availableProviders = getAllProvidersForBase(pool.baseProvider, allSubs);
	const selectedMembers = [...pool.members];

	while (true) {
		const removableItems: SelectItem[] = selectedMembers.map((member) => ({
			value: `remove:${member}`,
			label: `remove ${member}`,
			description: getAuthStorage(ctx).hasAuth(member) ? "logged in" : "not logged in",
		}));
		const addableItems: SelectItem[] = availableProviders
			.filter((providerName) => !selectedMembers.includes(providerName))
			.map((providerName) => ({
				value: `add:${providerName}`,
				label: `add ${providerName}`,
				description: getAuthStorage(ctx).hasAuth(providerName)
					? "logged in"
					: "not logged in",
			}));

		const action = await showWrappedSelect(ctx, {
			title: `Pool Members: ${pool.name}`,
			subtitle: [
				`Base provider: ${pool.baseProvider}`,
				`Selected (${selectedMembers.length}): ${selectedMembers.join(", ") || "none"}`,
				"Choose add/remove entries, then save when done.",
			].join("\n"),
			items: [
				{
					value: "save",
					label: "save",
					description: "Persist member changes",
				},
				...removableItems,
				...addableItems,
			],
			confirmHint: "select",
			cancelHint: "back",
		});
		if (!action) return;

		if (action === "save") {
			const validation = createPoolValidationMessage(selectedMembers);
			if (validation) {
				ctx.ui.notify(validation, "warning");
				continue;
			}
			const changed = pool.members.length !== selectedMembers.length
				|| pool.members.some((member, index) => member !== selectedMembers[index]);
			if (!changed) {
				ctx.ui.notify(`No changes for pool "${pool.name}".`, "info");
				return;
			}
			pool.members = [...selectedMembers];
			saveGlobalConfig(config);
			reloadPoolManagerForCurrentProject(ctx, poolManager);
			ctx.ui.notify(
				`Updated pool "${pool.name}" with ${pool.members.length} member${pool.members.length === 1 ? "" : "s"}: ${pool.members.join(", ")}.`,
				"info",
			);
			return;
		}

		if (action.startsWith("remove:")) {
			const member = action.slice("remove:".length);
			const index = selectedMembers.indexOf(member);
			if (index >= 0) selectedMembers.splice(index, 1);
			continue;
		}

		if (action.startsWith("add:")) {
			const member = action.slice("add:".length);
			if (!selectedMembers.includes(member)) {
				selectedMembers.push(member);
			}
		}
	}
}

async function promptForPoolDefinition(
	ctx: ExtensionCommandContext,
	options?: {
		allowOverwrite?: boolean;
		resumeChainName?: string;
	},
): Promise<PoolConfig | undefined> {
	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const allSubs = normalizeEntries(mergeConfigs(config, envEntries));
	const providerLabels = SUPPORTED_PROVIDERS.map((p) => {
		const t = PROVIDER_TEMPLATES[p];
		return `${p} -- ${t.displayName}`;
	});

	const selectedProvider = await ctx.ui.select("Pool base provider", providerLabels);
	if (!selectedProvider) return undefined;
	const baseProvider = selectedProvider.split(" -- ")[0];

	const poolName = await ctx.ui.input("Pool name", `e.g. ${baseProvider}-pool`);
	if (!poolName?.trim()) return undefined;

	const allProviders = getAllProvidersForBase(baseProvider, allSubs);
	const authedProviders = allProviders.filter((p) =>
		getAuthStorage(ctx).hasAuth(p),
	);

	if (authedProviders.length === 0) {
		ctx.ui.notify(
			`No authenticated ${baseProvider} subscriptions found. Login first with /subs login.`,
			"warning",
		);
		return undefined;
	}

	const members: string[] = [];
	let selecting = true;
	while (selecting) {
		const remaining = allProviders.filter((p) => !members.includes(p));
		if (remaining.length === 0) break;

		const optionsList = [
			`--- Selected (${members.length}): ${members.join(", ") || "none"} ---`,
			...remaining.map((p) => {
				const authed = getAuthStorage(ctx).hasAuth(p);
				return `${p} ${authed ? "[logged in]" : "[not logged in]"}`;
			}),
			"[Done - create pool]",
		];

		const picked = await ctx.ui.select("Add members ([Done] saves, Esc cancels)", optionsList);
		if (!picked) {
			ctx.ui.notify(`Cancelled pool creation${poolName ? ` for "${poolName}"` : ""}.`, "info");
			return undefined;
		}
		if (picked.startsWith("---")) {
			continue;
		}
		if (picked === "[Done - create pool]") {
			if (members.length === 0) {
				ctx.ui.notify("Select at least one member.", "warning");
				continue;
			}
			selecting = false;
			continue;
		}

		const provName = picked.split(" ")[0];
		if (provName && allProviders.includes(provName)) {
			members.push(provName);
		}
	}

	// Ask for selection strategy
	const strategyItems = [
		"round-robin -- Rotate members sequentially (default)",
		"quota-first -- Prefer the member whose weekly quota expires soonest",
		"scheduled -- Use per-member time windows and priority roles",
		"custom -- Delegate to a JS selector script",
	];
	const strategyPick = await ctx.ui.select("Selection strategy", strategyItems);
	let strategy: PoolStrategy = "round-robin";
	if (strategyPick?.startsWith("quota-first")) strategy = "quota-first";
	else if (strategyPick?.startsWith("scheduled")) strategy = "scheduled";
	else if (strategyPick?.startsWith("custom")) strategy = "custom";

	// Collect strategy-specific config
	let memberSchedule: Record<string, MemberSchedule> | undefined;
	let selectorScript: string | undefined;

	if (strategy === "scheduled" && members.length > 0) {
		memberSchedule = {};
		for (const member of members) {
			const roleItems = [
				"default -- Always available (no schedule needed)",
				"preferred -- Only during time windows (burn quota when window active)",
				"overflow -- Last resort (used when preferred/default exhausted)",
			];
			const rolePick = await ctx.ui.select(`Role for ${member}`, roleItems);
			if (!rolePick) continue;

			let role: "preferred" | "overflow" | undefined;
			if (rolePick.startsWith("preferred")) role = "preferred";
			else if (rolePick.startsWith("overflow")) role = "overflow";

			if (role === "preferred") {
				memberSchedule[member] = await promptPreferredMemberSchedule(ctx, member);
			} else if (role === "overflow") {
				memberSchedule[member] = { role };
			}
			// "default" role = no entry needed
		}
		if (Object.keys(memberSchedule).length === 0) memberSchedule = undefined;
	}

	if (strategy === "custom") {
		const scriptPath = await ctx.ui.input(
			"Selector script path",
			"e.g. selectors/my-pool.js (relative to ~/.pi/agent/)",
		);
		if (scriptPath?.trim()) {
			selectorScript = scriptPath.trim();
			const resolved = resolveSelectorScriptPath(selectorScript);
			if (!existsSync(resolved)) {
				ctx.ui.notify(
					`Warning: script not found at ${resolved}. You can create it later.`,
					"warning",
				);
			}
		} else {
			ctx.ui.notify("No selector script provided. Pool will fall back to round-robin.", "warning");
			strategy = "round-robin";
		}
	}

	const built = buildPoolConfig({
		name: poolName,
		baseProvider,
		members,
		enabled: true,
		strategy,
		memberSchedule,
		selectorScript,
	});
	if (!built.ok) {
		ctx.ui.notify(built.error, "warning");
		return undefined;
	}

	const existing = config.pools.find((pool) => pool.name === built.pool.name);
	if (existing && !options?.allowOverwrite) {
		ctx.ui.notify(`Pool "${built.pool.name}" already exists.`, "warning");
		return undefined;
	}
	if (existing && options?.allowOverwrite) {
		const overwrite = await ctx.ui.confirm(
			"Pool exists",
			`Pool "${built.pool.name}" already exists. Overwrite?`,
		);
		if (!overwrite) return undefined;
	}

	if (options?.resumeChainName) {
		ctx.ui.notify(
			`Prepared pool "${built.pool.name}" for chain "${options.resumeChainName}".`,
			"info",
		);
	}

	return built.pool;
}

async function createAndPersistPool(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	options?: {
		allowOverwrite?: boolean;
		resumeChainName?: string;
	},
): Promise<PoolConfig | undefined> {
	const pool = await promptForPoolDefinition(ctx, options);
	if (!pool) return undefined;

	const config = loadGlobalConfig();
	const persisted = persistPoolConfig(config, pool);
	saveGlobalConfig(persisted.config);
	reloadPoolManagerForCurrentProject(ctx, poolManager);

	const resumeSuffix = options?.resumeChainName
		? ` Chain builder resumed for "${options.resumeChainName}".`
		: "";
	ctx.ui.notify(
		`${persisted.action === "created" ? "Created" : "Updated"} pool "${pool.name}" with ${pool.members.length} member${pool.members.length === 1 ? "" : "s"}: ${pool.members.join(", ")}.${resumeSuffix}`,
		"info",
	);
	return pool;
}

function getSelectableModelsForPool(pool: PoolConfig): string[] {
	const liveModels = registryRef?.getAll?.();
	if (liveModels) {
		return [...new Set(liveModels.filter((model) => model.provider === pool.baseProvider || pool.members.includes(model.provider)).map((model) => model.id))];
	}
	return (getModels(pool.baseProvider as any) as Model<Api>[]).map((model) => model.id);
}

function createChainValidationError(
	config: MultiPassConfig,
	chain: ChainConfig,
): string | null {
	if (!chain.name.trim()) {
		return "Chain name is required.";
	}
	if (findChainByName(config.chains, chain.name)) {
		return `Chain "${chain.name}" already exists.`;
	}
	if (chain.entries.length === 0) {
		return `Chain "${chain.name}" needs at least 1 entry.`;
	}

	for (const entry of chain.entries) {
		const pool = config.pools.find((candidate) => candidate.name === entry.pool);
		if (!pool) {
			return `Chain entry pool "${entry.pool}" does not exist.`;
		}
		const selectableModels = getSelectableModelsForPool(pool);
		if (selectableModels.length === 0) {
			return `Pool "${pool.name}" has no selectable models for ${pool.baseProvider}.`;
		}
		if (!selectableModels.includes(entry.model)) {
			return `Model "${entry.model}" is not available for pool "${pool.name}".`;
		}
	}

	return null;
}

function buildChainConfig(
	config: MultiPassConfig,
	input: { name: string; entries: ChainEntryConfig[]; enabled?: boolean },
): { ok: true; chain: ChainConfig } | { ok: false; error: string } {
	const chain: ChainConfig = {
		name: input.name.trim(),
		entries: input.entries.map((entry) => ({ ...entry })),
		enabled: input.enabled ?? true,
	};
	const validationError = createChainValidationError(config, chain);
	if (validationError) {
		return { ok: false, error: validationError };
	}
	return { ok: true, chain };
}

async function handlePoolCreate(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	await createAndPersistPool(ctx, poolManager, { allowOverwrite: true });
}

async function inspectPoolConfig(
	ctx: ExtensionCommandContext,
	pool: PoolConfig,
	poolManager: PoolManager,
): Promise<void> {
	await showWrappedSelect(ctx, {
		title: `Pool Status: ${pool.name}`,
		subtitle: "Press Enter or Escape to go back to the pools list.",
		items: formatPoolStatusLines(pool, getAuthStorage(ctx), poolManager)
			.map((line, index) => ({ value: `${index}:${line}`, label: line })),
		confirmHint: "back",
		cancelHint: "back",
	});
}

async function togglePoolConfig(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	config: MultiPassConfig,
	pool: PoolConfig,
): Promise<void> {
	pool.enabled = !pool.enabled;
	saveGlobalConfig(config);
	reloadPoolManagerForCurrentProject(ctx, poolManager);
	ctx.ui.notify(`Pool "${pool.name}" is now ${pool.enabled ? "enabled" : "disabled"}`, "info");
}

async function changePoolStrategy(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	config: MultiPassConfig,
	pool: PoolConfig,
): Promise<void> {
	const current = pool.strategy || "round-robin";
	const items: SelectItem[] = [
		{
			value: "round-robin",
			label: "round-robin",
			description: "Rotate members sequentially (default)",
		},
		{
			value: "quota-first",
			label: "quota-first",
			description: "Prefer the member whose weekly quota expires soonest",
		},
		{
			value: "scheduled",
			label: "scheduled",
			description: "Use per-member time windows and priority roles",
		},
		{
			value: "custom",
			label: "custom",
			description: "Delegate to a JS selector script",
		},
	];

	const selected = await showWrappedSelect(ctx, {
		title: `Strategy: ${pool.name}`,
		subtitle: `Currently: ${current}`,
		items,
		initialValue: current,
		confirmHint: "select",
		cancelHint: "back",
	});
	if (!selected) return;

	const nextStrategy = selected as PoolStrategy;
	if (nextStrategy === current) {
		ctx.ui.notify(`Strategy unchanged (${current}).`, "info");
		return;
	}

	if (nextStrategy === "round-robin") {
		delete pool.strategy;
		delete pool.memberSchedule;
		delete pool.selectorScript;
	} else {
		pool.strategy = nextStrategy;
	}

	// Collect strategy-specific config
	if (nextStrategy === "scheduled") {
		const memberSchedule: Record<string, MemberSchedule> = {};
		for (const member of pool.members) {
			const roleItems = [
				"default -- Always available (no schedule needed)",
				"preferred -- Only during time windows",
				"overflow -- Last resort",
			];
			const rolePick = await ctx.ui.select(`Role for ${member}`, roleItems);
			if (!rolePick) continue;

			let role: "preferred" | "overflow" | undefined;
			if (rolePick.startsWith("preferred")) role = "preferred";
			else if (rolePick.startsWith("overflow")) role = "overflow";

			if (role === "preferred") {
				memberSchedule[member] = await promptPreferredMemberSchedule(ctx, member);
			} else if (role === "overflow") {
				memberSchedule[member] = { role };
			}
		}
		pool.memberSchedule = Object.keys(memberSchedule).length > 0 ? memberSchedule : undefined;
		delete pool.selectorScript;
	} else if (nextStrategy === "custom") {
		const scriptPath = await ctx.ui.input(
			"Selector script path",
			"e.g. selectors/my-pool.js (relative to ~/.pi/agent/)",
		);
		if (!scriptPath?.trim()) {
			ctx.ui.notify("No script path provided. Reverting to round-robin.", "warning");
			delete pool.strategy;
			return;
		}
		pool.selectorScript = scriptPath.trim();
		selectorCache.delete(resolveSelectorScriptPath(pool.selectorScript));
		delete pool.memberSchedule;
	} else if (nextStrategy === "quota-first") {
		delete pool.memberSchedule;
		delete pool.selectorScript;
	}

	saveGlobalConfig(config);
	reloadPoolManagerForCurrentProject(ctx, poolManager);
	ctx.ui.notify(`Pool "${pool.name}" strategy changed to ${nextStrategy}.`, "info");
}

async function removePoolConfig(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	config: MultiPassConfig,
	pool: PoolConfig,
): Promise<boolean> {
	const referencedEntries = config.chains.reduce(
		(count, chain) => count + chain.entries.filter((entry) => entry.pool === pool.name).length,
		0,
	);
	const confirmed = await ctx.ui.confirm(
		"Confirm removal",
		referencedEntries > 0
			? `Remove pool "${pool.name}"? (Subscriptions are kept.)\n\nThis will also remove ${referencedEntries} chain entr${referencedEntries === 1 ? "y" : "ies"} that reference this pool.`
			: `Remove pool "${pool.name}"? (Subscriptions are kept.)`,
	);
	if (!confirmed) return false;

	const pruned = pruneRemovedPoolReferences(config.chains, new Set([pool.name]));
	const removedEntries = pruned.removedEntries;
	const removedChains = pruned.removedChains;
	config.chains = pruned.chains;
	config.pools = config.pools.filter((candidate) => candidate.name !== pool.name);
	saveGlobalConfig(config);
	reloadPoolManagerForCurrentProject(ctx, poolManager);

	let message = `Removed pool "${pool.name}"`;
	if (removedEntries > 0) {
		message += ` and ${removedEntries} linked chain entr${removedEntries === 1 ? "y" : "ies"}`;
	}
	if (removedChains > 0) {
		message += ` (${removedChains} empty chain${removedChains === 1 ? "" : "s"} deleted)`;
	}
	ctx.ui.notify(`${message}.`, "info");
	return true;
}

async function showPoolActions(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	config: MultiPassConfig,
	pool: PoolConfig,
): Promise<"removed" | undefined> {
	const currentStrategy = pool.strategy || "round-robin";
	const action = await showWrappedSelect(ctx, {
		title: pool.name,
		subtitle: "Escape returns to the pools list.",
		items: [
			{ value: "inspect", label: "inspect", description: "View pool health and member status" },
			{ value: "rename", label: "rename", description: "Change pool name" },
			{ value: "members", label: "members", description: "Add or remove pool members" },
			{
				value: "strategy",
				label: "strategy",
				description: `Currently ${currentStrategy}`,
			},
			{
				value: "toggle",
				label: pool.enabled ? "disable" : "enable",
				description: `Currently ${pool.enabled ? "enabled" : "disabled"}`,
			},
			{ value: "remove", label: "remove", description: "Delete this pool (subscriptions are kept)" },
		],
		confirmHint: "open",
		cancelHint: "back",
	});
	if (!action) return undefined;

	if (action === "inspect") {
		await inspectPoolConfig(ctx, pool, poolManager);
		return undefined;
	}
	if (action === "rename") {
		await renamePoolConfig(ctx, poolManager, config, pool);
		return undefined;
	}
	if (action === "members") {
		await editPoolMembers(ctx, poolManager, config, pool);
		return undefined;
	}
	if (action === "strategy") {
		await changePoolStrategy(ctx, poolManager, config, pool);
		return undefined;
	}
	if (action === "toggle") {
		await togglePoolConfig(ctx, poolManager, config, pool);
		return undefined;
	}
	if (action === "remove") {
		const removed = await removePoolConfig(ctx, poolManager, config, pool);
		return removed ? "removed" : undefined;
	}
	return undefined;
}

async function handlePoolList(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	let preferredPoolName: string | undefined;

	while (true) {
		const config = loadGlobalConfig();
		const pools = config.pools;

		if (pools.length === 0) {
			ctx.ui.notify("No pools configured. Use /pool create to make one.", "info");
			return;
		}

		const selectedPoolName = await showWrappedSelect(ctx, {
			title: "Pools",
			subtitle: "Select a pool for quick actions.",
			items: pools.map((pool) => ({
				value: pool.name,
				label: pool.name,
				description: formatPoolListDescription(pool, getAuthStorage(ctx), poolManager),
			})),
			initialValue: preferredPoolName,
			confirmHint: "open",
			cancelHint: "close",
		});
		if (!selectedPoolName) return;

		preferredPoolName = selectedPoolName;
		const pool = config.pools.find((candidate) => candidate.name === selectedPoolName);
		if (!pool) continue;
		const result = await showPoolActions(ctx, poolManager, config, pool);
		if (result === "removed") {
			preferredPoolName = undefined;
			continue;
		}
		preferredPoolName = pool.name;
	}
}

async function handlePoolToggle(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const config = loadGlobalConfig();
	if (config.pools.length === 0) {
		ctx.ui.notify("No pools configured.", "info");
		return;
	}

	const options = config.pools.map(
		(p) => `${p.name} -- currently ${p.enabled ? "enabled" : "disabled"}`,
	);

	const selected = await ctx.ui.select("Toggle pool", options);
	if (!selected) return;

	const idx = options.indexOf(selected);
	if (idx < 0) return;

	return togglePoolConfig(ctx, poolManager, config, config.pools[idx]);
}

async function handlePoolRemove(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const config = loadGlobalConfig();
	if (config.pools.length === 0) {
		ctx.ui.notify("No pools configured.", "info");
		return;
	}

	const options = config.pools.map((p) => {
		const memberLabel = p.members.length === 1 ? "member" : "members";
		return `${p.name} (${p.members.length} ${memberLabel})`;
	});

	const selected = await ctx.ui.select("Remove pool", options);
	if (!selected) return;

	const idx = options.indexOf(selected);
	if (idx < 0) return;

	await removePoolConfig(ctx, poolManager, config, config.pools[idx]);
}

function summarizePoolHealth(
	pool: PoolConfig,
	authStorage: AuthCompat,
	poolManager: Pick<PoolManager, "getAvailableMembers" | "isMemberExhausted">,
): {
	availableCount: number;
	authedCount: number;
	memberCount: number;
	unavailableCount: number;
	statusLabel: string;
} {
	const availableMembers = pool.enabled
		? poolManager.getAvailableMembers(pool, authStorage)
		: [];
	let authedCount = 0;
	for (const member of pool.members) {
		if (authStorage.hasAuth(member)) authedCount += 1;
	}
	const availableCount = availableMembers.length;
	const memberCount = pool.members.length;
	const unavailableCount = memberCount - availableCount;
	let statusLabel = `${availableCount}/${memberCount} available`;
	if (!pool.enabled) {
		statusLabel += " | pool disabled";
	} else if (memberCount === 0) {
		statusLabel += " | no members configured";
	} else if (availableCount === 0) {
		if (authedCount === 0) {
			statusLabel += " | no auth";
		} else {
			statusLabel += " | cooldown/no eligible members";
		}
	}
	return {
		availableCount,
		authedCount,
		memberCount,
		unavailableCount,
		statusLabel,
	};
}

function formatPoolListDescription(
	pool: PoolConfig,
	authStorage: AuthCompat,
	poolManager: Pick<PoolManager, "getAvailableMembers" | "isMemberExhausted">,
): string {
	const summary = summarizePoolHealth(pool, authStorage, poolManager);
	const status = pool.enabled ? "enabled" : "disabled";
	return `${pool.baseProvider} | ${summary.memberCount} member${summary.memberCount === 1 ? "" : "s"} (${summary.authedCount} authed, ${summary.availableCount} available) | ${status}${summary.unavailableCount > 0 ? ` | ${summary.unavailableCount} unavailable` : ""}`;
}

function formatPoolStatusLines(
	pool: PoolConfig,
	authStorage: AuthCompat,
	poolManager: Pick<PoolManager, "getAvailableMembers" | "isMemberExhausted">,
): string[] {
	const summary = summarizePoolHealth(pool, authStorage, poolManager);
	const strategy = pool.strategy || "round-robin";
	const lines = [
		`=== ${pool.name} (${pool.enabled ? "enabled" : "disabled"}) ===`,
		`provider: ${pool.baseProvider}`,
		`strategy: ${strategy}`,
		`members: ${summary.memberCount}`,
		`availability: ${summary.statusLabel}`,
	];
	if (pool.selectorScript) {
		lines.push(`selector: ${pool.selectorScript}`);
	}
	if (pool.members.length === 0) {
		lines.push("  [no members configured]");
		return lines;
	}
	const memberSchedule = pool.memberSchedule || {};
	for (const member of pool.members) {
		const authed = authStorage.hasAuth(member);
		const exhausted = pool.enabled && authed && poolManager.isMemberExhausted(pool, member);
		let status = authed ? "logged in" : "not logged in";
		if (exhausted) status += " (rate limited, cooling down)";
		if (pool.enabled && authed && !exhausted) status += " (available)";
		if (!pool.enabled && authed) status += " (pool disabled)";

		const schedule = memberSchedule[member];
		if (schedule) {
			const role = schedule.role || "default";
			status += ` [${role}]`;
			if (schedule.windows && schedule.windows.length > 0) {
				const now = new Date();
				const state = getScheduledMemberState(member, schedule, now);
				status += state.active ? " (in window)" : " (outside window)";
			}
		}

		lines.push(`  ${member} -- ${status}`);
	}
	return lines;
}

async function handlePoolStatus(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const config = loadGlobalConfig();
	if (config.pools.length === 0) {
		ctx.ui.notify("No pools configured.", "info");
		return;
	}

	const lines: string[] = [];
	for (const pool of config.pools) {
		lines.push(
			...formatPoolStatusLines(pool, getAuthStorage(ctx), poolManager),
		);
	}

	await ctx.ui.select("Pool Status", lines);
}

function findChainByName(chains: ChainConfig[], name: string): ChainConfig | undefined {
	return chains.find((chain) => chain.name === name);
}

function getChainEntryIssue(entry: ChainEntryConfig, config: MultiPassConfig): string | null {
	const pool = config.pools.find((candidate) => candidate.name === entry.pool);
	if (!pool) {
		return `invalid pool: ${entry.pool} missing`;
	}
	if (!pool.enabled) {
		return `invalid pool: ${pool.name} disabled`;
	}
	const selectableModels = getSelectableModelsForPool(pool);
	if (selectableModels.length === 0) {
		return `invalid model: no selectable models for ${pool.baseProvider}`;
	}
	if (!selectableModels.includes(entry.model)) {
		return `invalid model: ${entry.model} unavailable for ${pool.name}`;
	}
	return null;
}

interface FailoverCandidate {
	poolName: string;
	provider: string;
	modelId: string;
	source: "pool" | "chain";
	chainName?: string;
	chainIndex?: number;
	/**
	 * Where modelId came from on a chain hop. "tier" means the tier table
	 * translated the running model into the target provider's equivalent;
	 * "chain-default" means it fell back to the chain entry's model. The two are
	 * distinguished in the status line because "why am I suddenly on a different
	 * model" is the question tiering exists to answer.
	 */
	modelSource?: "tier" | "chain-default";
	/** Tier name when modelSource is "tier". */
	tierName?: string;
}

interface FailoverSkip {
	type: "pool-member" | "chain-entry";
	poolName: string;
	reason:
		| "no-auth"
		| "disabled-member"
		| "exhausted"
		| "missing-pool"
		| "disabled-entry"
		| "disabled-pool"
		| "unavailable-model"
		| "no-eligible-members"
		| "already-attempted"
		| "already-visited-chain-entry";
	detail: string;
	chainName?: string;
	chainIndex?: number;
}

interface FailoverPlanOptions {
	attemptedProviders?: Set<string>;
	visitedChainIndexes?: Set<number>;
	originModel?: { baseProvider: string; modelId: string };
}

interface FailoverPlan {
	pool?: PoolConfig;
	chain?: ChainConfig;
	currentChainIndex?: number;
	candidates: FailoverCandidate[];
	skips: FailoverSkip[];
}

interface FailoverCascadeState {
	prompt: string;
	attemptedProviders: Set<string>;
	visitedChainIndexes: Set<number>;
	/**
	 * In-place retries already spent per account this turn. Once an account
	 * reaches retryInPlaceAttempts(), the next failure rotates.
	 */
	retriedInPlace: Map<string, number>;
	/** Accounts whose rejected access token was already force-refreshed this turn. */
	forcedRefresh?: Set<string>;
	/** Accounts that failed this turn, with why, for the one-line status summary. */
	failures?: Map<string, string>;
	/** Model that started this turn's cascade, so multi-hop tier mapping does not drift. */
	originModel?: { baseProvider: string; modelId: string };
}

/**
 * How long to wait before retrying the SAME account once, rather than evicting
 * it on a single refusal. 0 disables and restores rotate-on-first-error.
 *
 * Why this exists: on 2026-09-02 the same session, model and account produced
 * ok, ok, refused, ok within four minutes. Rotating on that one refusal moved a
 * healthy account out of the way, published the eviction to every other pi
 * process for five minutes, and pushed the whole fleet onto the one remaining
 * provider until it capped for real. The account was never dead.
 *
 * One retry costs at most one request per account per turn. An eviction costs
 * every process five minutes of avoiding a working account.
 */
export function retryInPlaceDelayMs(): number {
	const raw = process.env.MULTI_PASS_RETRY_IN_PLACE_MS;
	if (raw === undefined) return 2000;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2000;
}

/**
 * How many times to retry the same account before rotating away from it.
 *
 * Three by default. One retry already separates a blip from a fact, but the
 * refusals measured here arrive in runs, and the account that answered two
 * seconds ago is still the best next guess - it holds the warm prompt cache and
 * it is the account the user chose.
 *
 * The cost is bounded and worth stating: against a genuinely dead account this
 * spends attempts x delay before moving on, so the default is 3 x 2s = 6s and
 * three wasted requests per account. Lower it if a cascade needs to be fast;
 * 0 attempts restores rotate-on-first-error.
 */
export function retryInPlaceAttempts(): number {
	const raw = process.env.MULTI_PASS_RETRY_IN_PLACE_ATTEMPTS;
	if (raw === undefined) return 3;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 3;
}

function formatFailoverTarget(
	candidate: Pick<FailoverCandidate, "provider" | "modelId" | "modelSource" | "tierName">,
): string {
	// No suffix when nothing translated the model, so a config without tiers
	// produces exactly the strings it always did.
	if (candidate.modelSource === "tier" && candidate.tierName) {
		return `${candidate.provider} (${candidate.modelId}) [tier: ${candidate.tierName}]`;
	}
	if (candidate.modelSource === "chain-default") {
		return `${candidate.provider} (${candidate.modelId}) [chain default]`;
	}
	return `${candidate.provider} (${candidate.modelId})`;
}

function formatFailoverStatus(
	candidate:
		| Pick<FailoverCandidate, "provider" | "modelId" | "source" | "poolName" | "chainName" | "chainIndex" | "modelSource" | "tierName">
		| null,
	fallbackPoolName?: string,
): string {
	if (!candidate) {
		return fallbackPoolName
			? `pool:${fallbackPoolName} | cascade exhausted | no eligible target`
			: "cascade exhausted | no eligible target";
	}
	const scope = candidate.source === "chain"
		? `chain:${candidate.chainName}#${(candidate.chainIndex ?? 0) + 1}`
		: `pool:${candidate.poolName}`;
	return `${scope} | active ${formatFailoverTarget(candidate)}`;
}

function formatFailoverTransition(
	poolName: string,
	currentProvider: string,
	nextCandidate: Pick<FailoverCandidate, "provider" | "modelId" | "source" | "poolName" | "chainName" | "chainIndex" | "modelSource" | "tierName">,
	errorMessage: string,
): string {
	const phase = nextCandidate.source === "chain"
		? `advancing to chain ${nextCandidate.chainName}#${(nextCandidate.chainIndex ?? 0) + 1}`
		: `rotating within pool ${poolName}`;
	const reason = isTerminalOAuthRefreshError(errorMessage) ? "OAuth refresh rejected" : "Rate limited";
	return `[pool:${poolName}] ${reason} on ${currentProvider}; ${phase}; active ${formatFailoverTarget(nextCandidate)}`;
}

/** One dim status line per turn: "switched to X (a, b rate-limited; c sign-in expired)". */
function formatFailoverSummary(
	active: Pick<FailoverCandidate, "provider" | "modelSource" | "tierName">,
	failures: Map<string, string> | undefined,
): string {
	const byReason = new Map<string, string[]>();
	for (const [provider, reason] of failures ?? []) {
		byReason.set(reason, [...(byReason.get(reason) ?? []), provider]);
	}
	const why = [...byReason].map(([reason, providers]) => `${providers.join(", ")} ${reason}`).join("; ");
	const source = active.modelSource === "tier" && active.tierName
		? ` [tier: ${active.tierName}]`
		: active.modelSource === "chain-default" ? " [chain default]" : "";
	const target = `${active.provider}${source}`;
	return why ? `switched to ${target} (${why})` : `switched to ${target}`;
}

function formatFailoverExhausted(poolName: string, currentProvider: string, actions: string[] = []): string {
	const unique = [...new Set(actions)];
	return unique.length > 0
		? `[pool:${poolName}] Failover exhausted after ${currentProvider}: ${unique.join("; ")}`
		: `[pool:${poolName}] Failover exhausted after ${currentProvider}; no eligible target remained in this cascade.`;
}

/** A skip Joel must fix, with its command; routine skips (cooldown, already tried) return undefined. */
function formatSkipAction(
	skip: FailoverSkip,
	config: { subscriptions: SubEntry[]; providerLabels?: Record<string, string> },
): string | undefined {
	const provider = skip.detail.split(" ")[0];
	const entry = skip.detail.replace(/ skipped .*$/, "");
	switch (skip.reason) {
		case "no-auth":
			return `${provider} not signed in (${formatLoginCommand(provider, config)})`;
		case "disabled-member":
			return `${provider} disabled (run /pool enable ${provider})`;
		case "disabled-entry":
			return `chain entry ${entry} disabled (enable it in /pool chain)`;
		case "disabled-pool":
			return `pool ${skip.poolName} disabled (run /pool toggle)`;
		case "missing-pool":
			return `chain entry ${entry}: pool missing (fix it in /pool chain or /pool create)`;
		case "unavailable-model":
			return `chain entry ${entry}: ${skip.detail.match(/skipped \((.*)\)$/)?.[1] ?? "model unavailable"} (fix it in /pool chain)`;
		default:
			return undefined;
	}
}

function classifyPoolMemberSkip(
	poolName: string,
	provider: string,
	authStorage: AuthCompat,
	exhausted: boolean,
): FailoverSkip | null {
	if (!authStorage.hasAuth(provider)) {
		return {
			type: "pool-member",
			poolName,
			reason: "no-auth",
			detail: `${provider} skipped (no auth)` ,
		};
	}
	if (isProviderDisabled(provider)) {
		return {
			type: "pool-member",
			poolName,
			reason: "disabled-member",
			detail: `${provider} skipped (disabled, /pool enable ${provider})`,
		};
	}
	if (exhausted) {
		return {
			type: "pool-member",
			poolName,
			reason: "exhausted",
			detail: `${provider} skipped (cooldown active)`,
		};
	}
	return null;
}

function classifyChainEntrySkip(
	chain: ChainConfig,
	chainIndex: number,
	entry: ChainEntryConfig,
	config: MultiPassConfig,
): FailoverSkip | null {
	if (!entry.enabled) {
		return {
			type: "chain-entry",
			poolName: entry.pool,
			reason: "disabled-entry",
			detail: `${entry.pool} -> ${entry.model} skipped (entry disabled)`,
			chainName: chain.name,
			chainIndex,
		};
	}
	const issue = getChainEntryIssue(entry, config);
	if (!issue) return null;
	const reason = issue.includes("missing")
		? "missing-pool"
		: issue.includes("disabled")
			? "disabled-pool"
			: "unavailable-model";
	return {
		type: "chain-entry",
		poolName: entry.pool,
		reason,
		detail: `${entry.pool} -> ${entry.model} skipped (${issue})`,
		chainName: chain.name,
		chainIndex,
	};
}

function formatChainEntryStatus(
	entry: ChainEntryConfig,
	config?: MultiPassConfig,
	authStorage?: AuthCompat,
	poolManager?: Pick<PoolManager, "getAvailableMembers" | "isMemberExhausted">,
): string {
	const entryState = entry.enabled ? "enabled" : "disabled";
	const issue = config ? getChainEntryIssue(entry, config) : null;
	let healthSuffix = "";
	if (config && authStorage && poolManager) {
		const pool = config.pools.find((candidate) => candidate.name === entry.pool);
		if (pool) {
			const summary = summarizePoolHealth(pool, authStorage, poolManager);
			healthSuffix = ` | pool ${pool.enabled ? "enabled" : "disabled"} | ${summary.availableCount}/${summary.memberCount} available | ${summary.authedCount} authed`;
		}
	}
	const issueSuffix = issue ? ` | ${issue} | skipped` : "";
	return `${entry.pool} -> ${entry.model} (${entryState}${healthSuffix}${issueSuffix})`;
}

function formatChainListLine(
	chain: ChainConfig,
	config?: MultiPassConfig,
	authStorage?: AuthCompat,
	poolManager?: Pick<PoolManager, "getAvailableMembers" | "isMemberExhausted">,
): string {
	const entryLabel = chain.entries.length === 1 ? "entry" : "entries";
	const invalidEntries = config
		? chain.entries.filter((entry) => getChainEntryIssue(entry, config)).length
		: 0;
	let usableEntries = 0;
	if (config && authStorage && poolManager) {
		usableEntries = chain.entries.filter((entry) => {
			if (!entry.enabled) return false;
			if (getChainEntryIssue(entry, config)) return false;
			const pool = config.pools.find((candidate) => candidate.name === entry.pool);
			if (!pool || !pool.enabled) return false;
			return summarizePoolHealth(pool, authStorage, poolManager).availableCount > 0;
		}).length;
	}
	const issueLabel = invalidEntries > 0 ? ` | ${invalidEntries} invalid` : "";
	const usableLabel = config && authStorage && poolManager
		? ` | ${usableEntries}/${chain.entries.length} usable now`
		: "";
	return `${chain.name} | ${chain.entries.length} ${entryLabel} | ${chain.enabled ? "enabled" : "disabled"}${issueLabel}${usableLabel}`;
}

function formatChainToggleOption(chain: ChainConfig): string {
	return `${chain.name} -- currently ${chain.enabled ? "enabled" : "disabled"}`;
}

function formatChainRemoveOption(chain: ChainConfig): string {
	const entryLabel = chain.entries.length === 1 ? "entry" : "entries";
	return `${chain.name} (${chain.entries.length} ${entryLabel})`;
}

function formatChainStatusLines(
	chain: ChainConfig,
	config?: MultiPassConfig,
	authStorage?: AuthCompat,
	poolManager?: Pick<PoolManager, "getAvailableMembers" | "isMemberExhausted">,
): string[] {
	const invalidEntries = config
		? chain.entries.filter((entry) => getChainEntryIssue(entry, config)).length
		: 0;
	const usableEntries = config && authStorage && poolManager
		? chain.entries.filter((entry) => {
			if (!entry.enabled) return false;
			if (getChainEntryIssue(entry, config)) return false;
			const pool = config.pools.find((candidate) => candidate.name === entry.pool);
			if (!pool || !pool.enabled) return false;
			return summarizePoolHealth(pool, authStorage, poolManager).availableCount > 0;
		}).length
		: undefined;
	const lines = [
		`=== ${chain.name} (${chain.enabled ? "enabled" : "disabled"}) ===`,
		`entries: ${chain.entries.length}`,
		`chain state: ${chain.enabled ? "active" : "disabled (all entries skipped)"}`,
	];

	if (usableEntries !== undefined) {
		lines.push(`usable entries now: ${usableEntries}/${chain.entries.length}`);
	}

	if (invalidEntries > 0) {
		lines.push(`invalid entries: ${invalidEntries} (skipped until fixed)`);
	}

	if (chain.entries.length === 0) {
		lines.push("  [no entries configured]");
		return lines;
	}

	for (let i = 0; i < chain.entries.length; i++) {
		const entry = chain.entries[i];
		lines.push(`  ${i + 1}. ${formatChainEntryStatus(entry, config, authStorage, poolManager)}`);
	}

	return lines;
}

async function handlePoolChainCreate(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const config = loadGlobalConfig();
	const chainName = await ctx.ui.input("Chain name", "e.g. primary-fallback");
	if (!chainName?.trim()) return;
	if (findChainByName(config.chains, chainName.trim())) {
		ctx.ui.notify(`Chain "${chainName.trim()}" already exists.`, "warning");
		return;
	}

	const entries: ChainEntryConfig[] = [];
	let selecting = true;
	while (selecting) {
		const latestConfig = loadGlobalConfig();
		const availablePools = latestConfig.pools;
		const options = [
			`--- Selected (${entries.length}): ${entries.map((entry) => formatChainEntryStatus(entry, latestConfig)).join(", ") || "none"} ---`,
			...availablePools.map((pool) => `${pool.name} -- ${pool.baseProvider} (${pool.enabled ? "enabled" : "disabled"})`),
			"[Create pool inline]",
			"[Done - save chain]",
		];

		const selected = await ctx.ui.select("Add chain entries ([Done] saves, Esc cancels)", options);
		if (!selected) {
			ctx.ui.notify(`Cancelled chain creation for "${chainName.trim()}".`, "info");
			return;
		}
		if (selected.startsWith("---")) {
			continue;
		}

		if (selected === "[Done - save chain]") {
			if (entries.length === 0) {
				ctx.ui.notify(`Chain "${chainName.trim()}" needs at least 1 entry.`, "warning");
				continue;
			}
			selecting = false;
			continue;
		}

		if (selected === "[Create pool inline]") {
			await createAndPersistPool(ctx, poolManager, {
				allowOverwrite: false,
				resumeChainName: chainName.trim(),
			});
			continue;
		}

		const poolName = selected.split(" -- ")[0];
		const pool = availablePools.find((candidate) => candidate.name === poolName);
		if (!pool) {
			ctx.ui.notify(`Pool "${poolName}" is no longer available.`, "warning");
			continue;
		}

		const selectableModels = getSelectableModelsForPool(pool);
		if (selectableModels.length === 0) {
			ctx.ui.notify(
				`Pool "${pool.name}" has no selectable models for ${pool.baseProvider}.`,
				"warning",
			);
			continue;
		}

		const selectedModel = await ctx.ui.select(
			`Default model for ${pool.name}`,
			selectableModels,
		);
		if (!selectedModel) continue;

		const enabled = await ctx.ui.confirm(
			`Enable entry for ${pool.name}?`,
			`${pool.name} -> ${selectedModel}\n\nEnable this chain entry?`,
		);
		entries.push({ pool: pool.name, model: selectedModel, enabled });
	}

	const latestConfig = loadGlobalConfig();
	const built = buildChainConfig(latestConfig, {
		name: chainName.trim(),
		entries,
		enabled: true,
	});
	if (!built.ok) {
		ctx.ui.notify(built.error, "warning");
		return;
	}

	latestConfig.chains.push(built.chain);
	saveGlobalConfig(latestConfig);
	ctx.ui.notify(
		`Created chain "${built.chain.name}" with ${built.chain.entries.length} ${built.chain.entries.length === 1 ? "entry" : "entries"}.`,
		"info",
	);
}

async function handlePoolChainList(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const config = loadGlobalConfig();
	if (config.chains.length === 0) {
		ctx.ui.notify("No chains configured. Use /pool chain to create one.", "info");
		return;
	}

	await ctx.ui.select(
		"Chains",
		config.chains.map((chain) =>
			formatChainListLine(chain, config, getAuthStorage(ctx), poolManager),
		),
	);
}

async function handlePoolChainToggle(ctx: ExtensionCommandContext): Promise<void> {
	const config = loadGlobalConfig();
	if (config.chains.length === 0) {
		ctx.ui.notify("No chains configured.", "info");
		return;
	}

	const options = config.chains.map(formatChainToggleOption);
	const selected = await ctx.ui.select("Toggle chain", options);
	if (!selected) return;

	const idx = options.indexOf(selected);
	if (idx < 0) return;

	config.chains[idx].enabled = !config.chains[idx].enabled;
	saveGlobalConfig(config);

	const chain = config.chains[idx];
	ctx.ui.notify(
		`Chain "${chain.name}" is now ${chain.enabled ? "enabled" : "disabled"}`,
		"info",
	);
}

async function handlePoolChainRemove(ctx: ExtensionCommandContext): Promise<void> {
	const config = loadGlobalConfig();
	if (config.chains.length === 0) {
		ctx.ui.notify("No chains configured.", "info");
		return;
	}

	const options = config.chains.map(formatChainRemoveOption);
	const selected = await ctx.ui.select("Remove chain", options);
	if (!selected) return;

	const idx = options.indexOf(selected);
	if (idx < 0) return;

	const chain = config.chains[idx];
	const confirmed = await ctx.ui.confirm(
		"Confirm removal",
		`Remove chain "${chain.name}"?`,
	);
	if (!confirmed) return;

	config.chains.splice(idx, 1);
	saveGlobalConfig(config);
	ctx.ui.notify(`Removed chain "${chain.name}"`, "info");
}

async function handlePoolChainStatus(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const config = loadGlobalConfig();
	if (config.chains.length === 0) {
		ctx.ui.notify("No chains configured.", "info");
		return;
	}

	const selected = await ctx.ui.select(
		"Chain Status",
		config.chains.map((chain) => `${chain.name} -- inspect chain entries`),
	);
	if (!selected) return;

	const chainName = selected.split(" -- ")[0];
	const chain = findChainByName(config.chains, chainName);
	if (!chain) {
		ctx.ui.notify(`Chain "${chainName}" not found.`, "warning");
		return;
	}

	await ctx.ui.select(
		`Chain Status: ${chain.name}`,
		formatChainStatusLines(chain, config, getAuthStorage(ctx), poolManager),
	);
}

function resolvePoolNameForChainToken(
	token: string,
	chain: ChainConfig,
	pools: PoolConfig[],
): string | undefined {
	const needle = token.trim().toLowerCase();
	if (!needle) return undefined;
	const aliases: Record<string, string[]> = {
		claude: ["anthropic"],
		google: ["google-oauth-v2", "google-gemini-cli", "google-antigravity", "gemini"],
		gemini: ["google-oauth-v2", "google-gemini-cli", "google-antigravity", "gemini"],
		openai: ["openai-codex", "codex"],
		codex: ["openai-codex", "codex"],
	};
	const accepted = new Set([needle, ...(aliases[needle] ?? [])]);
	for (const entry of chain.entries) {
		if (accepted.has(entry.pool.toLowerCase())) return entry.pool;
		const pool = pools.find((p) => p.name === entry.pool);
		if (pool && accepted.has((pool.baseProvider || "").toLowerCase())) return entry.pool;
	}
	return undefined;
}

async function handlePoolChainOrder(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	rawTokens: string[] = [],
): Promise<void> {
	const config = loadGlobalConfig();
	if (config.chains.length === 0) {
		ctx.ui.notify("No chains configured. Use /pool chain create first.", "info");
		return;
	}

	let tokens = rawTokens.filter(Boolean);
	let chain: ChainConfig | undefined;
	if (tokens.length > 0) {
		const byName = findChainByName(config.chains, tokens[0]);
		if (byName) {
			chain = byName;
			tokens = tokens.slice(1);
		}
	}
	if (!chain) {
		if (config.chains.length === 1) {
			chain = config.chains[0];
		} else if (tokens.length > 0) {
			chain = config.chains.find((c) => c.enabled) ?? config.chains[0];
		} else {
			const picked = await ctx.ui.select(
				"Reorder Chain",
				config.chains.map((c) => `${c.name} -- ${c.entries.map((e) => e.pool).join(" -> ")}`),
			);
			if (!picked) return;
			chain = findChainByName(config.chains, picked.split(" -- ")[0]);
		}
	}
	if (!chain || chain.entries.length < 2) {
		ctx.ui.notify("Need a chain with at least 2 pools to reorder.", "info");
		return;
	}

	let orderedPools: string[];
	if (tokens.length > 0) {
		orderedPools = [];
		for (const token of tokens) {
			const poolName = resolvePoolNameForChainToken(token, chain, config.pools);
			if (!poolName) {
				const valid = chain.entries.map((e) => e.pool).join(", ");
				ctx.ui.notify(`Unknown pool "${token}" in chain "${chain.name}" (available: ${valid}).`, "error");
				return;
			}
			if (!orderedPools.includes(poolName)) orderedPools.push(poolName);
		}
	} else {
		orderedPools = [];
		const remaining = chain.entries.map((e) => e.pool);
		while (remaining.length > 1) {
			const position = orderedPools.length + 1;
			const picked = await ctx.ui.select(
				`Chain "${chain.name}" priority #${position}`,
				remaining,
			);
			if (!picked) return;
			orderedPools.push(picked);
			remaining.splice(remaining.indexOf(picked), 1);
		}
		orderedPools.push(...remaining);
	}

	const nextEntries: ChainEntryConfig[] = [];
	for (const poolName of orderedPools) {
		const entry = chain.entries.find((e) => e.pool === poolName);
		if (entry) nextEntries.push(entry);
	}
	for (const entry of chain.entries) {
		if (!orderedPools.includes(entry.pool)) nextEntries.push(entry);
	}
	chain.entries = nextEntries;
	saveGlobalConfig(config);
	ctx.ui.notify(
		`Chain "${chain.name}" order: ${chain.entries.map((e) => e.pool).join(" -> ")}`,
		"info",
	);
}

/** `/pool enable|disable [provider]`: keep an account in its pool but out of failover. */
async function handlePoolMemberEnable(
	ctx: ExtensionCommandContext,
	enable: boolean,
	token?: string,
): Promise<void> {
	const config = loadGlobalConfig();
	const members = [...new Set(config.pools.flatMap((p) => p.members))];
	const disabled = new Set(config.disabledProviders ?? []);
	const name = (p: string) => getProviderDisplayName(p, config.subscriptions, config.providerLabels);
	let provider = token;
	if (!provider) {
		const candidates = members.filter((p) => (enable ? disabled.has(p) : !disabled.has(p)));
		if (candidates.length === 0) {
			ctx.ui.notify(enable ? "No disabled accounts." : "No enabled accounts to disable.", "info");
			return;
		}
		const picked = await ctx.ui.select(
			enable ? "Enable account for failover" : "Disable account for failover",
			candidates.map((p) => `${p} -- ${name(p)}`),
		);
		if (!picked) return;
		provider = picked.split(" -- ")[0];
	}
	if (!members.includes(provider)) {
		ctx.ui.notify(`Unknown pool member "${provider}" (available: ${members.join(", ")}).`, "error");
		return;
	}
	if (enable) disabled.delete(provider);
	else disabled.add(provider);
	config.disabledProviders = disabled.size > 0 ? [...disabled] : undefined;
	saveGlobalConfig(config);
	const off = members.filter((p) => disabled.has(p));
	ctx.ui.notify(
		`${provider} (${name(provider)}) ${enable ? "enabled" : "disabled"} for failover. Disabled: ${off.join(", ") || "none"}.`,
		"info",
	);
}

async function handlePoolChainMenu(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const actions = [
		"order    -- Change pool priority order",
		"create   -- Create a new fallback chain",
		"list     -- Show all chains",
		"toggle   -- Enable/disable a chain",
		"remove   -- Remove a chain",
		"status   -- Inspect ordered chain entries",
	];

	const selected = await ctx.ui.select("Chain Manager", actions);
	if (!selected) return;

	const action = selected.split(" ")[0].trim();
	switch (action) {
		case "order":
			return handlePoolChainOrder(ctx, poolManager);
		case "create":
			return handlePoolChainCreate(ctx, poolManager);
		case "list":
			return handlePoolChainList(ctx, poolManager);
		case "toggle":
			return handlePoolChainToggle(ctx);
		case "remove":
			return handlePoolChainRemove(ctx);
		case "status":
			return handlePoolChainStatus(ctx, poolManager);
	}
}

async function handlePoolProject(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const projectPath = projectConfigPath(ctx.cwd);
	const projectConf = loadProjectConfig(ctx.cwd);
	const globalConf = loadGlobalConfig();

	const hasProjectConfig = projectConf !== undefined;

	const actions: string[] = [];
	if (hasProjectConfig) {
		actions.push(`edit     -- Edit project pool config (${projectPath})`);
		actions.push("clear    -- Remove project config (use global pools)");
	}
	actions.push("restrict -- Set allowed subs for this project");
	actions.push("pools    -- Set project-specific pools");
	actions.push("info     -- Show effective config for this project");

	const selected = await ctx.ui.select(
		`Project Config (${hasProjectConfig ? "active" : "none"})`,
		actions,
	);
	if (!selected) return;

	const action = selected.split(" ")[0].trim();

	if (action === "clear") {
		if (!hasProjectConfig) {
			ctx.ui.notify("No project config to clear.", "info");
			return;
		}
		const confirmed = await ctx.ui.confirm(
			"Clear project config",
			`Remove ${projectPath}?\nGlobal pools will be used instead.`,
		);
		if (!confirmed) return;
		try {
			writeFileSync(projectPath, "{}", "utf-8");
			const effective = loadEffectiveConfig(ctx.cwd);
			poolManager.loadPools(effective.pools);
			ctx.ui.notify("Project config cleared. Using global pools.", "info");
		} catch (err: unknown) {
			ctx.ui.notify(`Failed: ${err instanceof Error ? err.message : String(err)}`, "error");
		}
		return;
	}

	if (action === "restrict") {
		// Show all global subs and let user pick which are allowed
		const envEntries = parseEnvConfig();
		const allSubs = normalizeEntries(mergeConfigs(globalConf, envEntries));
		const allProviderNames = [
			...SUPPORTED_PROVIDERS.filter((p) =>
				getAuthStorage(ctx).hasAuth(p),
			),
			...allSubs.map((s) => subProviderName(s)),
		];

		if (allProviderNames.length === 0) {
			ctx.ui.notify("No subscriptions available to restrict.", "info");
			return;
		}

		const currentAllowed = projectConf?.allowedSubs || [];
		const allowed: string[] = initialAllowedSubs(projectConf, allProviderNames);
		let selecting = true;

		while (selecting) {
			const remaining = allProviderNames.filter((p) => !allowed.includes(p));
			if (remaining.length === 0) break;

			const options = [
				`--- Allowed (${allowed.length}): ${allowed.join(", ") || "all (no restriction)"} ---`,
				...remaining.map((p) => {
					const authed = getAuthStorage(ctx).hasAuth(p);
					const current = currentAllowed.includes(p) ? " [currently allowed]" : "";
					return `${p} ${authed ? "[logged in]" : "[not logged in]"}${current}`;
				}),
				"[Done - save]",
				"[Clear - allow all]",
			];

			const picked = await ctx.ui.select("Select allowed subs (Esc when done)", options);
			if (!picked || picked.startsWith("---")) {
				selecting = false;
				continue;
			}
			if (picked === "[Done - save]") {
				selecting = false;
				continue;
			}
			if (picked === "[Clear - allow all]") {
				allowed.length = 0;
				selecting = false;
				continue;
			}

			const provName = picked.split(" ")[0];
			if (provName && allProviderNames.includes(provName)) {
				allowed.push(provName);
			}
		}

		const newProjectConf: ProjectConfig = {
			...projectConf,
			allowedSubs: allowed.length > 0 ? allowed : undefined,
		};
		saveProjectConfig(ctx.cwd, newProjectConf);

		const effective = loadEffectiveConfig(ctx.cwd);
		poolManager.loadPools(effective.pools);

		if (allowed.length > 0) {
			ctx.ui.notify(
				`Project restricted to: ${allowed.join(", ")}`,
				"info",
			);
		} else {
			ctx.ui.notify("Project restriction cleared. All subs available.", "info");
		}
		return;
	}

	if (action === "pools") {
		// Copy global pools and let user toggle which are active for this project
		const globalPools = globalConf.pools;
		if (globalPools.length === 0) {
			ctx.ui.notify("No global pools defined. Create pools first with /pool create.", "info");
			return;
		}

		const currentProjectPools = projectConf?.pools;
		const options = [
			"[Use global pools (no override)]",
			...globalPools.map((p) => {
				const isIncluded = currentProjectPools
					? currentProjectPools.some((pp) => pp.name === p.name)
					: true;
				return `${p.name} (${p.members.length} members) ${isIncluded ? "[included]" : "[excluded]"}`;
			}),
		];

		const selected2 = await ctx.ui.select("Project pools (select to toggle)", options);
		if (!selected2) return;

		if (selected2 === "[Use global pools (no override)]") {
			const newProjectConf: ProjectConfig = { ...projectConf };
			delete newProjectConf.pools;
			saveProjectConfig(ctx.cwd, newProjectConf);
			const effective = loadEffectiveConfig(ctx.cwd);
			poolManager.loadPools(effective.pools);
			ctx.ui.notify("Project will use global pools.", "info");
			return;
		}

		// Toggle: build project pool list
		const poolName = selected2.split(" (")[0];
		const pool = globalPools.find((p) => p.name === poolName);
		if (!pool) return;

		let projectPools = currentProjectPools ? [...currentProjectPools] : [...globalPools];
		const existingIdx = projectPools.findIndex((p) => p.name === pool.name);
		if (existingIdx >= 0) {
			projectPools.splice(existingIdx, 1);
		} else {
			projectPools.push(pool);
		}

		const newProjectConf: ProjectConfig = { ...projectConf, pools: projectPools };
		saveProjectConfig(ctx.cwd, newProjectConf);
		const effective = loadEffectiveConfig(ctx.cwd);
		poolManager.loadPools(effective.pools);

		const activeNames = projectPools.map((p) => p.name).join(", ") || "none";
		ctx.ui.notify(`Project pools: ${activeNames}`, "info");
		return;
	}

	if (action === "info") {
		const effective = loadEffectiveConfig(ctx.cwd);
		const lines: string[] = [];

		if (effective.projectConfigPath && loadProjectConfig(ctx.cwd)) {
			lines.push(`Project config: ${projectPath}`);
		} else {
			lines.push("Project config: none (using global)");
		}

		const pc = loadProjectConfig(ctx.cwd);
		if (pc?.allowedSubs && pc.allowedSubs.length > 0) {
			lines.push(`Allowed subs: ${pc.allowedSubs.join(", ")}`);
		} else {
			lines.push("Allowed subs: all (no restriction)");
		}

		lines.push("");
		lines.push(`Effective pools (${effective.pools.length}):`);
		for (const pool of effective.pools) {
			const src = pc?.pools ? "project" : "global";
			lines.push(`  ${pool.name} [${src}] -- ${pool.members.join(", ")} (${pool.enabled ? "enabled" : "disabled"})`);
		}

		lines.push("");
		lines.push(`Effective subs (${effective.subscriptions.length}):`);
		for (const sub of effective.subscriptions) {
			const authed = getAuthStorage(ctx).hasAuth(subProviderName(sub));
			lines.push(`  ${subDisplayName(sub)} -- ${authed ? "logged in" : "not logged in"}`);
		}

		await ctx.ui.select("Effective Config", lines);
		return;
	}
}

async function handlePoolTrace(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
	action?: string,
): Promise<void> {
	let selectedAction = action;
	if (!selectedAction) {
		selectedAction = await showWrappedSelect(ctx, {
			title: "Routing Trace",
			subtitle: poolManager.isTraceEnabled() ? "Recording is active." : "Recording is off until explicitly started.",
			items: [
				{ value: "start", label: "start", description: "Clear old entries and begin recording" },
				{ value: "show", label: "show", description: "Inspect recorded routing decisions" },
				{ value: "stop", label: "stop", description: "Stop recording and retain entries" },
				{ value: "clear", label: "clear", description: "Delete recorded entries" },
				{ value: "status", label: "status", description: "Show recording state and entry count" },
			],
			confirmHint: "run",
			cancelHint: "back",
		});
	}
	if (!selectedAction) return;

	switch (selectedAction) {
		case "start":
			poolManager.startTrace();
			ctx.ui.notify("Routing trace started; previous entries cleared", "info");
			return;
		case "stop":
			poolManager.stopTrace();
			ctx.ui.notify("Routing trace stopped; recorded entries retained", "info");
			return;
		case "clear":
			poolManager.clearTrace();
			ctx.ui.notify("Routing trace cleared", "info");
			return;
		case "status": {
			const state = poolManager.isTraceEnabled() ? "recording" : "stopped";
			ctx.ui.notify(`Routing trace: ${state}, ${poolManager.getRoutingTrace().length} entries`, "info");
			return;
		}
		case "show": {
			const entries = poolManager.getRoutingTrace();
			if (entries.length === 0) {
				ctx.ui.notify(
					poolManager.isTraceEnabled()
						? "Routing trace is recording but has no entries yet"
						: "Routing trace is empty; run /pool trace start first",
					"info",
				);
				return;
			}
			await showWrappedSelect(ctx, {
				title: "Routing Trace",
				subtitle: `${entries.length} most recent decisions (maximum ${MAX_ROUTING_TRACE_ENTRIES}).`,
				items: entries.map((entry, index) => ({
					value: String(index),
					label: `${new Date(entry.timestamp).toLocaleTimeString()}  ${entry.message}`,
				})),
				confirmHint: "close",
				cancelHint: "close",
			});
			return;
		}
		default:
			return handlePoolTrace(ctx, poolManager);
	}
}

async function handlePoolMenu(
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const actions = [
		"create   -- Create a new rotation pool",
		"list     -- Show pools and quick actions",
		"chain    -- Manage saved fallback chains",
		"toggle   -- Enable/disable a pool",
		"remove   -- Remove a pool",
		"status   -- Detailed pool status with member health",
		"trace    -- Opt-in routing decision trace",
		"project  -- Project-level pool config (.pi/multi-pass.json)",
	];

	const selected = await ctx.ui.select("Pool Manager", actions);
	if (!selected) return;

	const action = selected.split(" ")[0].trim();
	switch (action) {
		case "create":
			return handlePoolCreate(ctx, poolManager);
		case "list":
			return handlePoolList(ctx, poolManager);
		case "chain":
			return handlePoolChainMenu(ctx, poolManager);
		case "toggle":
			return handlePoolToggle(ctx, poolManager);
		case "remove":
			return handlePoolRemove(ctx, poolManager);
		case "status":
			return handlePoolStatus(ctx, poolManager);
		case "trace":
			return handlePoolTrace(ctx, poolManager);
		case "project":
			return handlePoolProject(ctx, poolManager);
	}
}

// ==========================================================================
// /subs main menu
// ==========================================================================

async function handleSubsMenu(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	poolManager: PoolManager,
): Promise<void> {
	const actions: SelectItem[] = [
		{ value: "list", label: "list", description: "Show all extra subscriptions" },
		{ value: "add", label: "add", description: "Add a new subscription" },
		{ value: "remove", label: "remove", description: "Remove a subscription" },
		{ value: "login", label: "login", description: "Login to a subscription" },
		{ value: "logout", label: "logout", description: "Logout from a subscription" },
		{ value: "switch", label: "switch", description: "Switch to a different subscription/provider now" },
		{ value: "status", label: "status", description: "Show auth status and token info" },
		{ value: "limits", label: "limits", description: "Check built-in quota support (Codex + Google)" },
	];
	let preferredAction = "list";

	while (true) {
		const action = await showWrappedSelect(ctx, {
			title: "Subscription Manager",
			items: actions,
			initialValue: preferredAction,
			confirmHint: "open",
			cancelHint: "close",
		});
		if (!action) return;

		preferredAction = action;
		const config = loadGlobalConfig();
		switch (action) {
			case "list":
				await handleSubsList(pi, ctx, config, poolManager);
				break;
			case "add":
				await handleSubsAdd(pi, ctx);
				break;
			case "remove":
				await handleSubsRemove(pi, ctx, poolManager);
				break;
			case "login":
				await handleSubsLogin(ctx);
				break;
			case "logout":
				await handleSubsLogout(ctx);
				break;
			case "switch":
				await handleSubsSwitch(pi, ctx);
				break;
			case "status":
				await handleSubsStatus(ctx);
				break;
			case "limits":
				await handleSubsLimits(ctx);
				break;
		}
	}
}

// ==========================================================================
// /mp-preset command handlers
// ==========================================================================

/** Pretty-print a preset entry using subscription labels when available. */
function formatPresetEntry(entry: PresetEntry): string {
	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const allSubs = normalizeEntries(mergeConfigs(config, envEntries));
	const displayName = getProviderDisplayName(entry.provider, allSubs, config.providerLabels);
	return `${displayName} / ${entry.model}`;
}

/** Lightweight version that takes pre-loaded subs to avoid re-reading config per entry. */
function formatPresetEntryWith(
	entry: PresetEntry,
	allSubs: SubEntry[],
	providerLabels?: Record<string, string>,
): string {
	const displayName = getProviderDisplayName(entry.provider, allSubs, providerLabels);
	return `${displayName} / ${entry.model}`;
}

async function handlePresetCreate(
	ctx: ExtensionCommandContext,
): Promise<void> {
	const presetName = await ctx.ui.input("Preset name", "e.g. coding-premium, coding-budget, fastest");
	if (!presetName?.trim()) return;

	const config = loadGlobalConfig();
	if (config.presets.find((p) => p.name === presetName.trim())) {
		const overwrite = await ctx.ui.confirm("Preset exists", `Overwrite "${presetName.trim()}"?`);
		if (!overwrite) return;
	}

	const envEntries = parseEnvConfig();
	const allSubs = normalizeEntries(mergeConfigs(config, envEntries));
	const allProviders: string[] = [];
	for (const provider of SUPPORTED_PROVIDERS) {
		allProviders.push(provider);
	}
	for (const entry of allSubs) {
		allProviders.push(subProviderName(entry));
	}

	const entries: PresetEntry[] = [];
	let adding = true;
	while (adding) {
		const providerOptions = [
			`--- Entries (${entries.length}): ${entries.map((e) => formatPresetEntryWith(e, allSubs)).join(", ") || "none"} ---`,
			...allProviders.map((p) => {
				const template = PROVIDER_TEMPLATES[p];
				const display = template?.displayName || p;
				const sub = allSubs.find((s) => subProviderName(s) === p);
				const label = sub ? subDisplayName(sub) : display;
				return `${p} -- ${label}`;
			}),
			"[Done - save preset]",
		];

		const picked = await ctx.ui.select("Add entry (Esc cancels)", providerOptions);
		if (!picked) return;
		if (picked.startsWith("---")) continue;
		if (picked === "[Done - save preset]") {
			if (entries.length === 0) {
				ctx.ui.notify("Add at least one entry.", "warning");
				continue;
			}
			adding = false;
			continue;
		}

		const provider = picked.split(" -- ")[0].trim();
		const base = getBaseProvider(provider);
		if (!base) continue;

		const models = (getModels(base as any) as Model<Api>[]).map((m) => m.id);
		if (models.length === 0) {
			ctx.ui.notify(`No models available for ${provider}.`, "warning");
			continue;
		}

		const model = await ctx.ui.select(`Model for ${provider}`, models);
		if (!model) continue;

		entries.push({ provider, model, enabled: true });
	}

	const preset: PresetConfig = {
		name: presetName.trim(),
		entries,
		enabled: true,
	};
	const existingIdx = config.presets.findIndex((p) => p.name === preset.name);
	if (existingIdx >= 0) {
		config.presets[existingIdx] = preset;
	} else {
		config.presets.push(preset);
	}
	saveGlobalConfig(config);
	ctx.ui.notify(
		`Preset "${preset.name}" saved with ${entries.length} ${entries.length === 1 ? "entry" : "entries"}: ${entries.map((e) => formatPresetEntryWith(e, allSubs)).join(", ")}`,
		"info",
	);
}

async function handlePresetList(ctx: ExtensionCommandContext): Promise<void> {
	const config = loadGlobalConfig();
	if (config.presets.length === 0) {
		ctx.ui.notify("No presets configured. Use /mp-preset create to add one.", "info");
		return;
	}

	const envEntries = parseEnvConfig();
	const allSubs = normalizeEntries(mergeConfigs(config, envEntries));
	const items: SelectItem[] = config.presets.map((preset) => ({
		value: preset.name,
		label: `${preset.enabled ? "+" : "-"} ${preset.name}`,
		description: preset.entries.map((e) => formatPresetEntryWith(e, allSubs)).join(" -> "),
	}));

	await showWrappedSelect(ctx, {
		title: "Model Presets",
		subtitle: "Presets are named routing shortcuts across providers.",
		items,
		confirmHint: "back",
		cancelHint: "close",
	});
}

async function handlePresetActivate(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	requestedName?: string,
): Promise<void> {
	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const allSubs = normalizeEntries(mergeConfigs(config, envEntries));
	const enabled = config.presets.filter((p) => p.enabled);
	if (enabled.length === 0) {
		ctx.ui.notify("No enabled presets. Use /mp-preset create to add one.", "info");
		return;
	}

	let presetName = requestedName?.trim();
	if (!presetName) {
		presetName = await showWrappedSelect(ctx, {
			title: "Activate Preset",
			subtitle: "Select a preset to switch to its best available entry.",
			items: enabled.map((p) => ({
				value: p.name,
				label: p.name,
				description: p.entries.filter((e) => e.enabled).map((e) => formatPresetEntryWith(e, allSubs)).join(" -> "),
			})),
			confirmHint: "activate",
			cancelHint: "back",
		});
	}
	if (!presetName) return;

	const preset = enabled.find((p) => p.name === presetName);
	if (!preset) {
		ctx.ui.notify(`Preset "${presetName}" not found.`, "error");
		return;
	}

	for (const entry of preset.entries) {
		if (!entry.enabled) continue;
		if (!getAuthStorage(ctx).hasAuth(entry.provider)) continue;
		const model = ctx.modelRegistry.find(entry.provider, entry.model);
		if (!model) continue;

		const success = await setModelKeepThinking(pi, model);
		if (!success) continue;

		const prettyEntry = formatPresetEntryWith(entry, allSubs);
		ctx.ui.notify(`Preset "${preset.name}": switched to ${prettyEntry}`, "info");
		ctx.ui.setStatus("multi-pass", `preset:${preset.name} | ${prettyEntry}`);
		return;
	}

	ctx.ui.notify(
		`Preset "${preset.name}": no entry has a logged-in provider with the required model available.`,
		"warning",
	);
}

async function handlePresetRemove(ctx: ExtensionCommandContext): Promise<void> {
	const config = loadGlobalConfig();
	if (config.presets.length === 0) {
		ctx.ui.notify("No presets to remove.", "info");
		return;
	}

	const selected = await showWrappedSelect(ctx, {
		title: "Remove Preset",
		items: config.presets.map((p) => ({
			value: p.name,
			label: p.name,
			description: `${p.entries.length} entries`,
		})),
		confirmHint: "remove",
		cancelHint: "back",
	});
	if (!selected) return;

	const confirmed = await ctx.ui.confirm("Confirm", `Remove preset "${selected}"?`);
	if (!confirmed) return;

	config.presets = config.presets.filter((p) => p.name !== selected);
	saveGlobalConfig(config);
	ctx.ui.notify(`Removed preset "${selected}".`, "info");
}

async function handlePresetToggle(ctx: ExtensionCommandContext): Promise<void> {
	const config = loadGlobalConfig();
	if (config.presets.length === 0) {
		ctx.ui.notify("No presets configured.", "info");
		return;
	}

	const selected = await showWrappedSelect(ctx, {
		title: "Toggle Preset",
		items: config.presets.map((p) => ({
			value: p.name,
			label: `${p.enabled ? "+" : "-"} ${p.name}`,
			description: p.enabled ? "enabled" : "disabled",
		})),
		confirmHint: "toggle",
		cancelHint: "back",
	});
	if (!selected) return;

	const preset = config.presets.find((p) => p.name === selected);
	if (!preset) return;

	preset.enabled = !preset.enabled;
	saveGlobalConfig(config);
	ctx.ui.notify(`Preset "${preset.name}" is now ${preset.enabled ? "enabled" : "disabled"}.`, "info");
}

async function handlePresetMenu(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const actions: SelectItem[] = [
		{ value: "activate", label: "activate", description: "Switch to a preset's best available entry" },
		{ value: "create", label: "create", description: "Create a new preset" },
		{ value: "list", label: "list", description: "Show all presets" },
		{ value: "toggle", label: "toggle", description: "Enable/disable a preset" },
		{ value: "remove", label: "remove", description: "Delete a preset" },
	];

	let preferredAction = "activate";
	while (true) {
		const action = await showWrappedSelect(ctx, {
			title: "Model Presets",
			items: actions,
			initialValue: preferredAction,
			confirmHint: "open",
			cancelHint: "close",
		});
		if (!action) return;

		preferredAction = action;
		switch (action) {
			case "activate":
				await handlePresetActivate(pi, ctx);
				break;
			case "create":
				await handlePresetCreate(ctx);
				break;
			case "list":
				await handlePresetList(ctx);
				break;
			case "toggle":
				await handlePresetToggle(ctx);
				break;
			case "remove":
				await handlePresetRemove(ctx);
				break;
		}
	}
}

// ==========================================================================
// Extension entry point
// ==========================================================================

export default function multiSub(pi: ExtensionAPI) {
	const config = loadGlobalConfig();
	const envEntries = parseEnvConfig();
	const all = normalizeEntries(mergeConfigs(config, envEntries));

	// Register all subscriptions (always global)
	for (const entry of all) {
		registerSub(pi, entry);
	}

	// Initialize pool manager with global pools (updated on session_start with project config)
	const poolManager = new PoolManager(pi);
	poolManager.loadPools(config.pools);

	let projectRestrictionSwitchInFlight = false;
	const enforceProjectRestriction = async (
		ctx: ExtensionContext | ExtensionCommandContext,
		reason: "session" | "model" | "input",
	): Promise<boolean> => {
		if (projectRestrictionSwitchInFlight) return true;
		const effective = loadEffectiveConfig(ctx.cwd);
		const allowedSummary = formatAllowedProviderSummary(effective);
		if (!allowedSummary) {
			return true;
		}
		if (ctx.model && effective.allowedProviderNames?.includes(ctx.model.provider)) {
			return true;
		}

		for (const providerName of getProjectScopedProviderNames(ctx, effective)) {
			const model = findSelectableModelForProvider(ctx, providerName, ctx.model?.id);
			if (!model) continue;

			projectRestrictionSwitchInFlight = true;
			try {
				const success = await setModelKeepThinking(pi, model);
				if (!success) continue;
				const displayName = getProviderDisplayName(providerName, effective.subscriptions);
				ctx.ui.notify(
					`multi-pass: project restricted to ${allowedSummary}; switched to ${displayName} (${model.id}).`,
					"info",
				);
				return true;
			} finally {
				projectRestrictionSwitchInFlight = false;
			}
		}

		const currentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "the current model";
		ctx.ui.notify(
			`multi-pass: project restricted to ${allowedSummary}, but no authenticated allowed provider can serve ${currentModel}.`,
			"warning",
		);
		return false;
	};

	// quota-first at session start: begin on the member whose weekly quota
	// expires soonest. Any failure leaves the session where it is.
	const startOnExpiringMember = async (ctx: ExtensionContext, effective: EffectiveConfig): Promise<void> => {
		if (isNoRotateEnabled()) return;
		try {
			const model = ctx.model;
			if (!model) return;
			const pool = poolManager.getPoolForProvider(model.provider);
			if (!pool || pool.strategy !== "quota-first") return;
			const best = await poolManager.getQuotaBestMember(
				pool,
				model.provider,
				getAuthStorage(ctx),
				undefined,
				{ includeCurrent: true, signal: AbortSignal.timeout(5000) },
			);
			if (!best || best === model.provider) return;
			if (effective.allowedProviderNames && !effective.allowedProviderNames.includes(best)) return;
			const target = findSelectableModelForProvider(ctx, best, model.id);
			if (!target) return;
			projectRestrictionSwitchInFlight = true;
			try {
				if (!(await setModelKeepThinking(pi, target))) return;
			} finally {
				projectRestrictionSwitchInFlight = false;
			}
			ctx.ui.notify(`multi-pass: ${best} first, its weekly quota expires soonest`, "info");
			poolManager.recordTrace(`${best} ranked first at session start by quota-first in pool ${pool.name}`);
		} catch {
			// Quota data unavailable: stay on the current model.
		}
	};

	type ModelRef = { provider: string; model: string };
	let requestedModelRef: ModelRef | undefined;
	let turnRotated = false;
	let pendingSessionStartRotation = false;

	// On session start, reload pools with project-level config
	pi.on("session_start", async (_event, ctx) => {
		// Capture the ModelRegistry for resolveTierEquivalent before any failover runs.
		registryRef = ctx.modelRegistry;
		const effective = loadEffectiveConfig(ctx.cwd);
		poolManager.loadPools(effective.pools);
		requestedModelRef = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
		turnRotated = false;
		pendingSessionStartRotation = false;

		const statusParts: string[] = [];
		const enabledChains = effective.chains.filter((chain) => chain.enabled);
		const activeChain = enabledChains[0];
		if (activeChain) {
			const firstEnabledEntry = activeChain.entries.find((entry) => entry.enabled);
			if (firstEnabledEntry) {
				statusParts.push(`chain:${activeChain.name} | starts ${firstEnabledEntry.pool} -> ${firstEnabledEntry.model}`);
			}
		}
		const allowedSummary = formatAllowedProviderSummary(effective);
		if (allowedSummary) {
			statusParts.push(`allowed ${allowedSummary}`);
		} else {
			const poolCount = effective.pools.filter((p) => p.enabled).length;
			if (poolCount > 0 && !activeChain) {
				statusParts.push(`${poolCount} pool(s)`);
			}
		}
		if (statusParts.length > 0) {
			ctx.ui.setStatus("multi-pass", statusParts.join(" | "));
		}

		await enforceProjectRestriction(ctx, "session");
		const beforeStart = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
		await startOnExpiringMember(ctx, effective);
		const afterStart = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
		if (
			beforeStart &&
			afterStart &&
			(beforeStart.provider !== afterStart.provider || beforeStart.model !== afterStart.model)
		) {
			requestedModelRef = beforeStart;
			turnRotated = true;
			pendingSessionStartRotation = true;
			appendAuditLog({
				headless: isHeadlessInvocation(ctx),
				rotated: true,
				requestedProvider: beforeStart.provider,
				requestedModel: beforeStart.model,
				servedProvider: afterStart.provider,
				servedModel: afterStart.model,
				stopReason: "proactive",
			});
		}
	});

	pi.on("model_select", async (_event, ctx) => {
		await enforceProjectRestriction(ctx, "model");
		if (!projectRestrictionSwitchInFlight) {
			pendingSessionStartRotation = false;
			turnRotated = false;
			requestedModelRef = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
		}
	});

	pi.on("input", async (event, ctx) => {
		if (event.text.trimStart().startsWith("/")) {
			return { action: "continue" as const };
		}
		const ok = await enforceProjectRestriction(ctx, "input");
		return ok ? { action: "continue" as const } : { action: "handled" as const };
	});

	// Track last user prompt for retry on rotation
	let lastUserPrompt: string | null = null;

	// Listen for user input to track last prompt
	pi.on("before_agent_start", async (event, ctx) => {
		lastUserPrompt = event.prompt;
		const isReplay = poolManager.isExpectedReplay(event.prompt ?? null);
		if (!isReplay) {
			if (pendingSessionStartRotation) {
				pendingSessionStartRotation = false;
			} else {
				requestedModelRef = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
				turnRotated = false;
			}
		}
		const effective = loadEffectiveConfig(ctx.cwd);
		const beforeBlocked = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
		const leftBlocked = await poolManager.leaveBlockedProvider(ctx, normalizeMultiPassConfig({
			subscriptions: effective.subscriptions,
			pools: effective.pools,
			chains: effective.chains,
			presets: effective.presets,
			tiers: effective.tiers,
		}));
		const afterBlocked = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
		if (
			leftBlocked &&
			beforeBlocked &&
			afterBlocked &&
			(beforeBlocked.provider !== afterBlocked.provider || beforeBlocked.model !== afterBlocked.model)
		) {
			if (!requestedModelRef) requestedModelRef = beforeBlocked;
			turnRotated = true;
			appendAuditLog({
				headless: isHeadlessInvocation(ctx),
				rotated: true,
				requestedProvider: requestedModelRef.provider,
				requestedModel: requestedModelRef.model,
				servedProvider: afterBlocked.provider,
				servedModel: afterBlocked.model,
				stopReason: "proactive",
			});
		}
		poolManager.startTurn(event.prompt, ctx.model);
	});

	// Native retries start another low-level run. Only a selected account that
	// has not received that run needs a context-only continuation at settlement.
	let pendingRetry: { failure: AgentEndEvent["messages"][number]; provider: string; modelId: string } | undefined;
	pi.on("agent_start", () => { pendingRetry = undefined; });
	pi.on("agent_before_settle", (event, ctx) => {
		const pending = pendingRetry;
		pendingRetry = undefined;
		if (!pending || event.outcome !== "error" || ctx.model?.provider !== pending.provider || ctx.model.id !== pending.modelId) return;
		const last = event.context.contextEntries.filter(entry => entry.messages.length).at(-1)?.sourceEntry;
		if (last?.type !== "message" || last.message !== pending.failure) return;
		// Omit just this failed assistant response, as Pi does on native retry.
		// The original input and completed tool calls/results stay in context.
		return { entries: [...event.entries, { type: "context_edit" as const, targetId: last.id, replacement: null }], continue: true };
	});

	// A rejected OAuth refresh arrives as URL, response body and stack. Collapse
	// it to one line; agent_end shows the action line Joel needs.
	pi.on("message_end", (event) => {
		const message = event.message as { role?: string; stopReason?: string; errorMessage?: string; provider?: string };
		if (message.role !== "assistant" || message.stopReason !== "error" || !message.errorMessage) return;
		const short = collapseOAuthRefreshError(message.errorMessage, message.provider);
		if (!short || short === message.errorMessage) return;
		return { message: { ...event.message, errorMessage: short } as typeof event.message };
	});

	// Other extensions that call providers outside the turn (memory workers)
	// report an OAuth access token the provider rejected; force pi's refresh.
	pi.events?.on("multi-pass:access-token-rejected", async (data: unknown) => {
		const provider = (data as { provider?: unknown } | undefined)?.provider;
		if (typeof provider !== "string" || !provider) return;
		try {
			await expireRejectedAccessToken(provider);
		} catch {
			// A locked or unreadable auth.json leaves the token for the next turn or keepalive.
		}
	});

	pi.on("agent_end", async (event: AgentEndEvent, ctx: ExtensionContext) => {
		if (!event.messages || event.messages.length === 0) return;

		const lastMsg = event.messages[event.messages.length - 1];
		if (!lastMsg || lastMsg.role !== "assistant") return;

		const assistantMsg = lastMsg as any;
		const providerName = ctx.model?.provider;
		const headless = isHeadlessInvocation(ctx);
		const usage = extractAuditUsage(event.messages);
		const msgProvider = typeof assistantMsg.provider === "string" ? assistantMsg.provider : (ctx.model?.provider ?? null);
		const msgModel = typeof assistantMsg.model === "string" ? assistantMsg.model : (ctx.model?.id ?? null);
		const stopReason = typeof assistantMsg.stopReason === "string" && assistantMsg.stopReason.length <= 64
			? assistantMsg.stopReason
			: null;

		if (assistantMsg.stopReason !== "error") {
			if (providerName) providersRequiringReauthentication.delete(providerName);
			if (headless || turnRotated) {
				appendAuditLog({
					headless,
					rotated: turnRotated,
					requestedProvider: requestedModelRef?.provider ?? msgProvider,
					requestedModel: requestedModelRef?.model ?? msgModel,
					servedProvider: msgProvider,
					servedModel: msgModel,
					stopReason,
					usage,
				});
			}
			turnRotated = false;
			return;
		}
		if (!assistantMsg.errorMessage) {
			if (headless || turnRotated) {
				appendAuditLog({
					headless,
					rotated: turnRotated,
					requestedProvider: requestedModelRef?.provider ?? msgProvider,
					requestedModel: requestedModelRef?.model ?? msgModel,
					servedProvider: msgProvider,
					servedModel: msgModel,
					stopReason,
					usage,
				});
			}
			return;
		}

		const effective = loadEffectiveConfig(ctx.cwd);
		if (
			providerName &&
			isTerminalOAuthRefreshError(assistantMsg.errorMessage) &&
			getAuthStorage(ctx).get(providerName)?.type === "oauth" &&
			providersRequiringReauthentication.add(providerName)
		) {
			// The only line normal failover shows prominently: Joel must act.
			ctx.ui.notify(formatSignInAction(providerName, effective), "warning");
		}

		if (isNoRotateEnabled()) {
			poolManager.recordTrace("rotation skipped (MULTI_PASS_NO_ROTATE=1)");
			if (headless) {
				appendAuditLog({
					headless,
					rotated: false,
					requestedProvider: requestedModelRef?.provider ?? msgProvider,
					requestedModel: requestedModelRef?.model ?? msgModel,
					servedProvider: msgProvider,
					servedModel: msgModel,
					stopReason,
					usage,
				});
			}
			return;
		}

		const fromModel = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
		const rotated = await poolManager.handleError(
			assistantMsg.errorMessage,
			ctx.model,
			ctx,
			lastUserPrompt,
			normalizeMultiPassConfig({
				subscriptions: effective.subscriptions,
				pools: effective.pools,
				chains: effective.chains,
				presets: effective.presets,
				tiers: effective.tiers,
			}),
		);
		const toModel = ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
		const modelChanged = Boolean(
			rotated &&
			fromModel &&
			toModel &&
			(fromModel.provider !== toModel.provider || fromModel.model !== toModel.model),
		);

		if (modelChanged && toModel) {
			if (!requestedModelRef && fromModel) requestedModelRef = fromModel;
			turnRotated = true;
			appendAuditLog({
				headless,
				rotated: true,
				requestedProvider: requestedModelRef?.provider ?? fromModel?.provider ?? msgProvider,
				requestedModel: requestedModelRef?.model ?? fromModel?.model ?? msgModel,
				servedProvider: toModel.provider,
				servedModel: toModel.model,
				stopReason,
				usage,
			});
		} else if (headless && !rotated) {
			appendAuditLog({
				headless,
				rotated: turnRotated,
				requestedProvider: requestedModelRef?.provider ?? msgProvider,
				requestedModel: requestedModelRef?.model ?? msgModel,
				servedProvider: msgProvider,
				servedModel: msgModel,
				stopReason,
				usage,
			});
		}

		if (rotated && piWillRetryTurn(assistantMsg.errorMessage) && ctx.model) {
			pendingRetry = { failure: lastMsg, provider: ctx.model.provider, modelId: ctx.model.id };
		}

		if (!rotated && isRateLimitError(assistantMsg.errorMessage)) {
			const pool = ctx.model
				? poolManager.getPoolForProvider(ctx.model.provider)
				: undefined;
			if (pool) {
				// There is no eligible route. Pi can have a fresh retry budget
				// after a context continuation; don't spend it on this account
				// again. Never cancel a queued user request to stop a retry.
				// handleError already printed the one "Failover exhausted" line.
				if (piWillRetryTurn(assistantMsg.errorMessage) && !ctx.hasPendingMessages?.()) ctx.abort?.();
			}
		}
	});

	// Register /subs command
	pi.registerCommand("subs", {
		description: "Manage extra OAuth subscriptions",
		getArgumentCompletions: (prefix: string) => {
			const subcommands = ["list", "add", "remove", "login", "logout", "switch", "status", "limits"];
			const filtered = subcommands.filter((s) => s.startsWith(prefix));
			return filtered.length > 0
				? filtered.map((s) => ({ value: s, label: s }))
				: null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const config = loadGlobalConfig();
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const subcommand = (parts[0] || "").toLowerCase();
			const rest = parts.slice(1).join(" ");
			switch (subcommand) {
				case "list":
				case "ls":
					return handleSubsList(pi, ctx, config, poolManager);
				case "add":
				case "new":
					return handleSubsAdd(pi, ctx);
				case "remove":
				case "rm":
				case "delete":
					return handleSubsRemove(pi, ctx, poolManager);
				case "login":
					return handleSubsLogin(ctx);
				case "logout":
					return handleSubsLogout(ctx);
				case "switch":
					return handleSubsSwitch(pi, ctx, rest || undefined);
				case "status":
				case "info":
					return handleSubsStatus(ctx);
				case "limits":
				case "quota":
				case "usage":
					return handleSubsLimits(ctx);
				default:
					return handleSubsMenu(pi, ctx, poolManager);
			}
		},
	});

	// Register /pool command
	pi.registerCommand("pool", {
		description: "Manage subscription rotation pools",
		getArgumentCompletions: (prefix: string) => {
			const subcommands = ["order", "enable", "disable", "create", "list", "chain", "toggle", "remove", "status", "trace", "project"];
			const filtered = subcommands.filter((s) => s.startsWith(prefix));
			return filtered.length > 0
				? filtered.map((s) => ({ value: s, label: s }))
				: null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const parts = args
				.trim()
				.toLowerCase()
				.split(/\s+/)
				.filter(Boolean);
			const subcommand = parts[0] || "";
			const chainSubcommand = parts[1] || "";
			const traceSubcommand = parts[1] || "";
			switch (subcommand) {
				case "order":
				case "reorder":
					return handlePoolChainOrder(ctx, poolManager, parts.slice(1));
				case "enable":
				case "disable":
					return handlePoolMemberEnable(ctx, subcommand === "enable", parts[1]);
				case "create":
				case "new":
					return handlePoolCreate(ctx, poolManager);
				case "list":
				case "ls":
					return handlePoolList(ctx, poolManager);
				case "chain":
					switch (chainSubcommand) {
						case "":
							return handlePoolChainMenu(ctx, poolManager);
						case "order":
						case "reorder":
							return handlePoolChainOrder(ctx, poolManager, parts.slice(2));
						case "list":
						case "ls":
							return handlePoolChainList(ctx, poolManager);
						case "toggle":
							return handlePoolChainToggle(ctx);
						case "remove":
						case "rm":
						case "delete":
							return handlePoolChainRemove(ctx);
						case "status":
						case "info":
							return handlePoolChainStatus(ctx, poolManager);
						case "create":
						case "new":
							return handlePoolChainCreate(ctx, poolManager);
						default:
							return handlePoolChainMenu(ctx, poolManager);
					}
				case "toggle":
					return handlePoolToggle(ctx, poolManager);
				case "remove":
				case "rm":
				case "delete":
					return handlePoolRemove(ctx, poolManager);
				case "status":
				case "info":
					return handlePoolStatus(ctx, poolManager);
				case "trace":
					return handlePoolTrace(ctx, poolManager, traceSubcommand || undefined);
				case "project":
					return handlePoolProject(ctx, poolManager);
				default:
					return handlePoolMenu(ctx, poolManager);
			}
		},
	});

	// Register /mp-preset command (namespaced to avoid collision with pi's built-in /preset)
	pi.registerCommand("mp-preset", {
		description: "Manage multi-pass model presets (named routing shortcuts across providers)",
		getArgumentCompletions: (prefix: string) => {
			const subcommands = ["activate", "create", "list", "toggle", "remove"];
			const filtered = subcommands.filter((s) => s.startsWith(prefix));
			if (filtered.length > 0) {
				return filtered.map((s) => ({ value: s, label: s }));
			}
			// Also complete preset names for quick activation
			const config = loadGlobalConfig();
			const presetNames = config.presets
				.filter((p) => p.enabled && p.name.startsWith(prefix))
				.map((p) => ({ value: p.name, label: p.name }));
			return presetNames.length > 0 ? presetNames : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const subcommand = (parts[0] || "").toLowerCase();
			const rest = parts.slice(1).join(" ");
			switch (subcommand) {
				case "activate":
				case "use":
					return handlePresetActivate(pi, ctx, rest || undefined);
				case "create":
				case "new":
					return handlePresetCreate(ctx);
				case "list":
				case "ls":
					return handlePresetList(ctx);
				case "toggle":
					return handlePresetToggle(ctx);
				case "remove":
				case "rm":
				case "delete":
					return handlePresetRemove(ctx);
				default:
					// If the argument matches a preset name, activate it directly
					if (subcommand) {
						const config = loadGlobalConfig();
						const preset = config.presets.find(
							(p) => p.name.toLowerCase() === subcommand && p.enabled,
						);
						if (preset) {
							return handlePresetActivate(pi, ctx, preset.name);
						}
					}
					return handlePresetMenu(pi, ctx);
			}
		},
	});
}

/** Internal surface exposed for tests/auth-compat-check.mjs only. */
export const __testHooks = {
	createAuthCompat,
	flowBackedOAuth,
	toAuthInteraction,
	parseScheduleWindowInput,
	initialAllowedSubs,
};
