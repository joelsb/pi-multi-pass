# Tools

Scripts that serve this repo only. Cross-repo tools live in `~/.agents/tools.md`.

| Tool | Command | What it does |
|---|---|---|
| fleet-auth-status (`scripts/fleet-auth-status.sh`) | `bash scripts/fleet-auth-status.sh` | Read-only. One line per host in `~/.config/agents/hosts` and per OAuth account in that host's `~/.pi/agent/auth.json`: expiry (UTC), sign-in-expired flag and last refresh from `multi-pass-auth-state.json`, last memory worker success and failure with error class from the newest 300 session files. Label `mac` runs locally, others over ssh with a 5 s connect and 20 s total timeout; an unreachable host prints `<label> unreachable`. Never prints token values. Per-host logic: `scripts/fleet-auth-status-host.mjs`. |
| deploy (`scripts/deploy.sh`) | `bash scripts/deploy.sh` | Pushes HEAD to fork main and updates the installed extension on this Mac; `--check` exits 1 when the installed pi runs another commit. |
