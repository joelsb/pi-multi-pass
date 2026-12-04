# The selected account never received the request

**Symptom:** After two `429 rate limit` responses and a selection of the third account, Pi settled without an answer. The third provider had not received a request.

**Wrong diagnosis:** The last account was unavailable or the child needed its assignment sent again. The same turn failed in the main CLI without a child runner.

**Mechanism:** Pi 1.8.0 emits `agent_end` before deciding whether its native retry budget permits another request. A successful account switch at `agent_end` did not imply another run. After an extension-requested continuation, Pi could also spend a fresh native retry on the last refused account.

**Fix:** `ed2b4e8` requests one continuation at `agent_before_settle` only when the selected account has not started a run and the last projected message is the same failed assistant response. It omits that response from model context, not raw history. `e5aa0bc` stops an exhausted pool from retrying its last member when there is no queued request.

**Proof:** `node tests/native-retry-budget-check.mjs`:

```text
RED: AssertionError [ERR_ASSERTION]: native retry exhausted; calls=alpha,bravo; answers=[]
GREEN: native retry exhausted; calls=alpha,bravo,charlie; answers=["answer from charlie"]
RED: AssertionError [ERR_ASSERTION]: all accounts refused; calls=alpha,bravo,charlie,charlie
GREEN: all accounts refused; calls=alpha,bravo,charlie; settled without an answer
RED: AssertionError [ERR_ASSERTION]: child tool turn; calls=alpha,alpha,bravo
GREEN: child tool turn; calls=alpha,alpha,bravo,charlie; one assignment, one effect, one paired result, one answer
CONTROL: within native budget; calls=alpha,bravo,charlie; one answer
```

**Status:** Observed by the integration test on Dec 4, 2026 UTC: the real Pi CLI, isolated session storage, synthetic provider streams and a real local tool execution. Not a claim about live account capacity.

**Do not undo:** Do not raise global retry limits or resubmit the original prompt to repair this boundary. A completed tool action must remain a call/result pair, not become new work.
