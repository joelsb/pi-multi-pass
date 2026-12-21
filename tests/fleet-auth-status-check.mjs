import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Fleet auth status: a fake agent dir and a hosts file, never the real ~/.pi or a real host.
const script = fileURLToPath(new URL("../scripts/fleet-auth-status.sh", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "fleet-auth-status-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const agent = join(root, "agent");
mkdirSync(join(agent, "sessions", "--some-cwd--"), { recursive: true });
writeFileSync(join(agent, "auth.json"), JSON.stringify({
	anthropic: { type: "oauth", access: "SECRET-ACCESS-A1", refresh: "SECRET-REFRESH-A1", expires: Date.parse("2026-12-21T10:00:00Z") },
	"openai-codex-2": { type: "oauth", access: "SECRET-ACCESS-C2", refresh: "SECRET-REFRESH-C2", expires: Date.parse("2026-12-22T08:30:00Z"), accountId: "acct" },
	openrouter: { type: "api_key", key: "SECRET-KEY-OR" },
}));
writeFileSync(join(agent, "multi-pass-auth-state.json"), JSON.stringify({
	signInExpired: { "openai-codex-2": { at: "2026-12-21T09:00:00.000Z", expires: Date.parse("2026-12-22T08:30:00Z") } },
	lastRefresh: { anthropic: { at: "2026-12-21T01:43:34.981Z", expires: 1 } },
}));
const entry = (customType, data, timestamp) => JSON.stringify({ type: "custom", customType, data, id: "x", parentId: null, timestamp });
const older = join(agent, "sessions", "--some-cwd--", "old.jsonl");
writeFileSync(older, [
	entry("om.observations.recorded", { observations: [], worker: { stage: "observer", provider: "openai-codex-2" } }, "2026-12-20T10:00:00.000Z"),
	entry("om.worker.failed", { stage: "observer", provider: "anthropic", errorClass: "other", message: "boom" }, "2026-12-20T11:00:00.000Z"),
].join("\n") + "\n");
utimesSync(older, new Date("2026-12-20T12:00:00Z"), new Date("2026-12-20T12:00:00Z"));
writeFileSync(join(agent, "sessions", "--some-cwd--", "new.jsonl"), [
	"not json",
	entry("om.worker.failed", { stage: "observer", provider: "openai-codex-2", errorClass: "other", message: "Your authentication token has expired." }, "2026-12-21T11:10:43.656Z"),
	entry("om.worker.failed", { stage: "observer", provider: "anthropic", errorClass: "429", message: "rate limit" }, "2026-12-21T11:10:43.931Z"),
	entry("om.reflections.recorded", { reflections: [], worker: { stage: "reflector", provider: "anthropic" } }, "2026-12-21T09:00:00.000Z"),
].join("\n") + "\n");

const hosts = join(root, "hosts");
writeFileSync(hosts, "# label tailnet-ip ssh-address\nmac 127.0.0.1 mac\n\nghost 0.0.0.0 nobody@ghost.invalid\n");

const run = spawnSync("bash", [script], {
	encoding: "utf-8",
	env: { ...process.env, FLEET_HOSTS_FILE: hosts, FLEET_LOCAL_AGENT_DIR: agent },
	timeout: 60_000,
});
const out = run.stdout;
assert.equal(run.status, 0, `exit 0, stderr: ${run.stderr}`);
const lines = out.trim().split("\n");

// 1. One line per OAuth account on the local host, api_key accounts skipped.
assert.deepEqual(
	lines.filter((l) => l.startsWith("mac ")),
	[
		"mac anthropic expires=2026-12-21T10:00:00Z signin_expired=no last_refresh=2026-12-21T01:43:34Z worker_ok=2026-12-21T09:00:00Z worker_fail=2026-12-21T11:10:43Z(429)",
		"mac openai-codex-2 expires=2026-12-22T08:30:00Z signin_expired=yes(2026-12-21T09:00:00Z) last_refresh=none worker_ok=2026-12-20T10:00:00Z worker_fail=2026-12-21T11:10:43Z(other: Your authentication token has expired.)",
	],
);

// 2. An unreachable host prints one line and the scan continues.
assert.deepEqual(lines.filter((l) => l.startsWith("ghost")), ["ghost unreachable"]);

// 3. No token or key value ever appears.
assert.doesNotMatch(out + run.stderr, /SECRET-/);

console.log("fleet-auth-status checks passed");
