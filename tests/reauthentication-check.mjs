import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = await readFile(
	fileURLToPath(new URL("../extensions/multi-sub.ts", import.meta.url)),
	"utf8",
);

assert.match(source, /function isTerminalOAuthRefreshError\(errorMessage: string\)/);
assert.match(source, /providersRequiringReauthentication\.add\(providerName\)/);
assert.match(source, /\[sign-in expired\]/);
assert.match(
	source,
	/return !authStorage\.hasAuth\(name\) \|\| authStorage\.get\(name\)\?\.type === "oauth";/,
);
assert.match(source, /label: "re-authenticate"/);
assert.match(source, /await authStorage\.logout\(selectedProviderName\)/);
assert.match(source, /formatSignInAction\(providerName, effective\)/);

const terminalRefreshPatterns = [
	/invalid[_\s-]?refresh[_\s-]?token/i,
	/refresh token.*(?:invalid|expired|revoked)/i,
	/(?:invalid|expired|revoked).*refresh token/i,
];
const isTerminalRefreshError = (message) =>
	terminalRefreshPatterns.some((pattern) => pattern.test(message));

assert.equal(
	isTerminalRefreshError("OpenAI Codex token refresh failed (401): invalid_refresh_token"),
	true,
);
assert.equal(isTerminalRefreshError("OAuth refresh token was revoked"), true);
assert.equal(isTerminalRefreshError("429: rate limit exceeded"), false);
assert.equal(isTerminalRefreshError("401: access token expired"), false);

// A dead refresh token must hand the turn to the next pool member, and must
// not be retried in place: Anthropic reports it as status=400.
const realExpired =
	'OAuth refresh failed for anthropic-2: Anthropic token refresh request failed. url=https://platform.claude.com/v1/oauth/token; details=Error: HTTP request failed. status=400; body={"error": "invalid_grant", "error_description": "Refresh token expired"}';
assert.equal(isTerminalRefreshError(realExpired), true);
assert.match(
	source,
	/if \(!isRateLimitError\(errorMessage\) && !isTerminalOAuthRefreshError\(errorMessage\) && !rejectedToken\) return false;/,
	"handleError must fail over on a terminal OAuth refresh error",
);
assert.match(
	source,
	/retryInPlaceHelps\(errorMessage\) &&\s*!isTerminalOAuthRefreshError\(errorMessage\)/,
	"a dead refresh token must not be retried in place",
);

console.log("reauthentication checks passed");
