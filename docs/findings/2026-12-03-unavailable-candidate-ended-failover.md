# An unavailable first candidate ended failover too early

**Symptom:** `[pool:primary] Failover exhausted after anthropic; no eligible target remained in this cascade.` The test reproduced this after an expired refresh token on the active account, with a working Codex account in a later pool.

**Wrong diagnosis:** Every eligible account was tried. In fact, a missing runtime model or a refused account switch stopped the handler at its first candidate.

**Mechanism and fix:** `PoolManager.handleError` took only the first entry from the strategy-ordered plan. Commit `e31f826` tries the remaining entries in order and leaves the existing prompt replay decision until a switch succeeds. A terminal OAuth refresh failure is no longer reported as a rate limit on that transition.

**Proof:** `node tests/unavailable-candidate-check.mjs` on the original missing-model case produced `actual: 'anthropic', expected: 'openai-codex'`. With the fix it printed `missing in-pool model: switched to openai-codex and queued one follow-up`. The same check printed `both switches refused: exhausted once, no follow-up` for the terminal case.

**Status:** Observed in the registered extension handlers on 2026-12-03 with synthetic accounts. Not tested with a live expired credential.

**Do not undo:** A candidate being in the plan does not guarantee its model exists or that pi will activate it. Do not replay a turn for a skipped candidate.
