#!/usr/bin/env bash
# Read-only sign-in and memory worker status of every pi host in the fleet.
# Hosts: ~/.config/agents/hosts (label tailnet-ip ssh-address, # comments); label `mac` runs locally.
# Each host runs scripts/fleet-auth-status-host.mjs, piped over ssh for remote hosts.
# Env for tests: FLEET_HOSTS_FILE, FLEET_LOCAL_AGENT_DIR.
set -u

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
host_script="$here/fleet-auth-status-host.mjs"
hosts_file="${FLEET_HOSTS_FILE:-$HOME/.config/agents/hosts}"
timeout_bin="$(command -v timeout || command -v gtimeout || true)"

if [ ! -r "$hosts_file" ]; then
	echo "fleet-auth-status: cannot read $hosts_file" >&2
	exit 1
fi

with_timeout() {
	if [ -n "$timeout_bin" ]; then "$timeout_bin" 20 "$@"; else "$@"; fi
}

while read -r label _ip address _rest; do
	case "$label" in "" | \#*) continue ;; esac
	if [ "$label" = "mac" ]; then
		with_timeout node "$host_script" "$label" ${FLEET_LOCAL_AGENT_DIR:+"$FLEET_LOCAL_AGENT_DIR"} </dev/null
		rc=$?
		[ "$rc" -ne 0 ] && echo "$label error exit=$rc"
		continue
	fi
	out="$(with_timeout ssh -o ConnectTimeout=5 -o BatchMode=yes "$address" node - "$label" <"$host_script" 2>/dev/null)"
	rc=$?
	[ -n "$out" ] && printf '%s\n' "$out"
	if [ "$rc" -eq 255 ] || [ "$rc" -eq 124 ] || { [ "$rc" -ne 0 ] && [ -z "$out" ]; }; then
		echo "$label unreachable"
	elif [ "$rc" -ne 0 ]; then
		echo "$label error exit=$rc"
	fi
done <"$hosts_file"
