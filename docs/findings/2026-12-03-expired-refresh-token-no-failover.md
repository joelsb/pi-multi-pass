# Expired OAuth refresh token ended the turn instead of failing over

## Symptom
`OAuth refresh failed for anthropic-2: Anthropic token refresh request failed. ... status=400; body={"error": "invalid_grant", "error_description": "Refresh token expired"}`. The turn ended with an empty reply and the user's message (a merge approval) was lost, while another `anthropic` pool member was logged in and ready. Seen 3 times in pi session 01a21f8e on 2026-12-02.

## Wrong diagnosis it invites
"All accounts are exhausted" or "pi needs a restart". Neither: one account's login was dead and the pool was never consulted.

## Mechanism
`PoolManager.handleError` (`extensions/multi-sub.ts`) returned false unless `isRateLimitError` matched, and none of `RATE_LIMIT_PATTERNS` matches a refresh failure. `agent_end` only flagged the provider for reauthentication. Because the message carries `status=400`, adding it to the gate alone would also have triggered a pointless retry in place.

## Fix
c7ce4b5: the gate also accepts `isTerminalOAuthRefreshError`, and retry in place is skipped for it. The account goes on local cooldown only (`isLedgerWorthyLimit` does not match, so the shared ledger is untouched).

## Proof
- Failing: `node tests/reauthentication-check.mjs` printed `AssertionError [ERR_ASSERTION]: handleError must fail over on a terminal OAuth refresh error`.
- Passing: same command printed `reauthentication checks passed`, and all 28 `tests/*.mjs` exit 0 (with `node_modules` linked to pi's for `jiti`).

## Status
unverified on a live expired token: proven by the source check only.

## Do not undo
Do not drop the retry-in-place exclusion: a dead refresh token never recovers seconds later.
