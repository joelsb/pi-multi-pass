# Account switch reset the thinking level to the settings default

## Symptom
A subagent rostered at `"thinking": "high"` ran at `medium`. Its session log showed `thinking_level_change` `high` at start, then `model_change` to `openai-codex-2/gpt-6.2-sol` and `thinking_level_change` `medium` 39 ms later.

## Wrong diagnosis it invites
"The roster says medium" or "the subagent extension ignores the roster". The roster and the spawn were right; the level was lost one step later.

## Mechanism
pi's `AgentSession.setModel` calls `_getThinkingLevelForModelSwitch`, which returns the per-model or global settings default (`medium`), never the session's current level. Every `pi.setModel` in `extensions/multi-sub.ts` (quota-first start, failover, project restriction, /subs switch) therefore reset it.

## Fix
9fd476e: all those calls go through `setModelKeepThinking`, which reads `pi.getThinkingLevel()` before `setModel` and restores it after a successful switch.

## Proof
- Failing: `node tests/expiring-first-check.mjs` printed `AssertionError [ERR_ASSERTION]: session-start switch keeps thinking high`.
- Passing: same command printed `expiring-first: all checks passed`, and every `tests/*-check.mjs` exits 0.

## Status
unverified live until an implementer spawned after deploy shows `high` after its account switch.

## Do not undo
Do not call `pi.setModel` directly for an account switch: it drops the session's thinking level.
