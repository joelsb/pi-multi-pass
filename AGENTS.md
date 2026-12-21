# pi-multi-pass

Joel's fork of `hjanuschka/pi-multi-pass`: the pi extension that rotates and fails over between several OAuth accounts per provider.
Extension logic lives in `extensions/multi-sub.ts`; sign-in state and the action line shared with the headless keep-alive (`scripts/keepalive.mjs`) live in `lib/auth-state.mjs`, plain JS so both load it.

## Non-negotiables

- Every model or account switch calls `setModelKeepThinking` in `extensions/multi-sub.ts`, never `pi.setModel(` directly: a direct call resets the session's thinking level. `tests/set-model-guard-check.mjs` fails on any second `pi.setModel(` call.
- Never install from `npm:pi-multi-pass`: pi must load `git:github.com/joelsb/pi-multi-pass`, or upstream replaces every fork fix.
- On any auth or rotation failure of a chat or memory worker, run `bash scripts/fleet-auth-status.sh` (`scripts/fleet-auth-status.sh`) and read every host's state before the first reply to Joel, never only the host that reported it.

## Commands

```bash
npm ci        # a fresh treehouse worktree has no node_modules; tests need jiti
npm test      # runs every tests/*-check.mjs, last line "all checks passed"
node tests/<name>-check.mjs   # one check
```

`tests/auth-compat-rpc-check.mjs` spawns the real `pi` binary and `tests/keepalive-check.mjs` loads pi's own auth.json lock from its install, so `npm test` needs `pi` on PATH.

CI (`.github/workflows/test.yml`) runs `npm ci && npm test` on every pull request and push to main.

## Deploy

After the PR is merged, from an up-to-date `main` checkout:

```bash
bash scripts/deploy.sh          # pushes HEAD to fork main, runs pi update --extension on this Mac, verifies
bash scripts/deploy.sh --check  # exit 1 when the installed pi runs another commit
```

Then on each other machine run `pi update --extension git:github.com/joelsb/pi-multi-pass`: `ssh root@185.208.206.87`, `ssh root@212.47.70.93` and `ssh hermes`.
Running pi sessions keep the old code until restart or `/reload`.

## Where new knowledge goes

- Diagnosed error: `docs/findings/YYYY-MM-DD-slug.md` plus its row in `docs/findings/README.md`.
- Decision with a why: `docs/adr/NNNN-slug.md`.
