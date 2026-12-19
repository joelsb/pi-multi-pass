# Account switch announced the old model

Symptom: Joel saw `(gpt-6.2-astra).` in the switch confirmation and `gpt-6.3-astra` in the session.

Wrong diagnosis: stale confirmation text only.

Mechanism: `resolveSwitchTargetModel` selected the chain's exact ID before the session upgraded it.

Fix: e93922c selects the latest matching family on the destination account before calling `setModelKeepThinking`.

Proof: `node tests/gemini-oauth-switch-check.mjs` reported actual `gpt-6.2-astra` instead of `gpt-6.3-astra` before the fix and `gemini-oauth-v2 switch and failover checks passed` after it. The check asserts one call and a matching confirmation.

Status: verified by the coding agent in the command harness on 2026-12-19. Live interactive confirmation not checked.

Do not undo: resolve the model before switching, not in the notification or a second model change.
