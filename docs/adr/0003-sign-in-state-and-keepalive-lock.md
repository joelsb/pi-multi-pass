# 0003. Expired sign-ins are keyed by the credential, and keep-alive refreshes under pi's lock

Date: 2026-12-07
Status: Accepted

## Decision

A rejected OAuth refresh is persisted in `~/.pi/agent/multi-pass-auth-state.json` as the provider name plus the rejected credential's `expires` value, never a token.
An account counts as `[sign-in expired]` only while the stored credential still has that `expires`.
Any new login or successful refresh writes a new `expires`, which clears the state without multi-pass hooking pi's own `/login`.

`scripts/keepalive.mjs` refreshes under `FileAuthStorageBackend.withLockAsync`, imported from pi's install (`dist/core/auth-storage.js`), and re-reads the credential inside the lock: when `expires` changed since it looked, another process already rotated the token and keep-alive writes nothing.
`/subs login` and `/subs logout` write `auth.json` through the same lock (`updateAuthJson` in `lib/auth-state.mjs`), so they never put back a token another process just rotated.

Normal failover (rate limit, skips, chain hops, in-place retries) goes to the routing trace and one footer status line, never a warning.

## What forced it

Anthropic and Codex rotate the refresh token on every refresh and reject the old one (`invalid_grant`).
A refresh outside pi's lock, racing a running session, makes one side save a dead token: `tests/keepalive-check.mjs` with the lock removed marks the account `expired` after a three-process race.
pi does not export `AuthStorage` or `FileAuthStorageBackend` from its package entry, so the import goes by file path; pi-ai's own refresh path (`refreshStoredOAuthCredential`, also not exported) uses the same `modify`-under-lock pattern.

An in-memory "needs reauthentication" set forgot the state on restart, so `/subs list` said `[logged in]` for an account whose refresh had been rejected.
Joel saw a wall of `[pool:...]` warnings on every rotation, which hid the one line that needed him.

## Do not undo

- Do not store a token or token hash to identify the rejected credential: `expires` is enough and is not secret.
- Do not refresh or write `auth.json` outside `withLockAsync`, and do not drop the in-lock `expires` re-check.
- If a pi upgrade moves `dist/core/auth-storage.js`, keep-alive fails with an `error` line and exit 2; fix the path, do not fall back to an unlocked write.
