#!/usr/bin/env bash
# Installs (or reinstalls, or removes) the panel agent on one Brilliant panel, from the Homebridge
# computer. Run it as Homebridge's user. Turn on Root SSH on the panel first (Settings → Advanced
# Settings → Root SSH Login) and have its root password ready: it's asked once. Turn Root SSH
# off again afterwards.
#
#   install-panel-agent.sh <panel address> [port]       install or reinstall (after a panel update)
#                                                        port: default 38765 (above 32767, which the
#                                                        panel's firewall lets through)
#   install-panel-agent.sh --uninstall <panel address>   stop and remove the agent
#
# The agent comes from the installed plugin (or AGENT_DIR). Each panel gets its own token, kept
# on this computer in ~/.brilliant-local/agent-token-<panel address> (mode 600) and reused on a
# reinstall, so the plugin's settings don't change. The token is printed at the end: put it in
# the plugin's settings for that panel.
set -euo pipefail

AGENT_DIR="${AGENT_DIR:-/var/lib/homebridge/node_modules/homebridge-brilliant-local/agent}"
TOKENS="$HOME/.brilliant-local"
PY=/data/switch-embedded/env/bin/python3
REMOTE=/var/brilliant-local-agent

if [ "${1:-}" = "--uninstall" ]; then
  host="${2:?usage: $0 --uninstall <panel address>}"
  case "$host" in ''|-*|*[!A-Za-z0-9.:-]*) echo "The panel address must be an IP address or host name." >&2; exit 1 ;; esac
  # shellcheck disable=SC2029 # $REMOTE is meant to expand here, on this computer
  ssh -4 "root@$host" "systemctl disable --now brilliant-local-agent 2>/dev/null || true; rm -f /etc/systemd/system/brilliant-local-agent.service; systemctl daemon-reload; rm -rf $REMOTE"
  echo "Removed the agent from $host. Its token stays in $TOKENS (delete it if you like)."
  exit 0
fi

host="${1:?usage: $0 <panel address> [port]}"
port="${2:-38765}"
case "$host" in ''|-*|*[!A-Za-z0-9.:-]*) echo "The panel address must be an IP address or host name." >&2; exit 1 ;; esac
case "$port" in ''|*[!0-9]*) echo "The port must be a number." >&2; exit 1 ;; esac
for f in brilliant_local_agent.py brilliant-local-agent.service; do
  [ -f "$AGENT_DIR/$f" ] || { echo "$AGENT_DIR/$f is missing: install or update the plugin first (or set AGENT_DIR)." >&2; exit 1; }
done

umask 077
mkdir -p "$TOKENS"
tokenfile="$TOKENS/agent-token-$host"
if [ ! -s "$tokenfile" ]; then
  python3 -c 'import secrets; print(secrets.token_hex(32))' > "$tokenfile"
  echo "Made a new token for $host."
else
  echo "Reusing the token for $host."
fi

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
# The plugin release goes into the agent, so the settings page can say which panels are behind.
release="$(sed -n 's/.*"version": *"\([0-9A-Za-z.+-]*\)".*/\1/p' "$AGENT_DIR/../package.json" 2>/dev/null | head -1)"
if [ -n "$release" ]; then sed "s#RELEASE = '__RELEASE__'#RELEASE = '$release'#" "$AGENT_DIR/brilliant_local_agent.py" > "$stage/brilliant_local_agent.py"; else cp "$AGENT_DIR/brilliant_local_agent.py" "$stage/"; fi
sed "s#--token-file $REMOTE/token#--token-file $REMOTE/token --port $port#" "$AGENT_DIR/brilliant-local-agent.service" > "$stage/brilliant-local-agent.service"
cp "$tokenfile" "$stage/token"

echo "Installing on $host (the panel's root password is asked once)..."
# One connection: the files go over as a tar stream, unpacked by the panel's own Python.
# shellcheck disable=SC2029 # $REMOTE, $PY and $port are meant to expand here, on this computer
tar -C "$stage" -cf - . | ssh -4 "root@$host" "set -e
# Only this computer may connect to the agent: the address the panel sees this login from (IPv4,
# as the agent listens on IPv4). Worked out first, so nothing is installed without it.
allow=\${SSH_CLIENT%% *}
allow=\${allow#::ffff:}
case \"\$allow\" in ''|*[!0-9.]*) echo \"can't tell this computer's IPv4 address (SSH_CLIENT: \$allow)\" >&2; exit 1 ;; esac
mkdir -p $REMOTE && chmod 700 $REMOTE
$PY -c 'import sys, tarfile; tarfile.open(fileobj=sys.stdin.buffer, mode=\"r|\").extractall(\"$REMOTE\")'
chown -R root:root $REMOTE
chmod 700 $REMOTE
chmod 600 $REMOTE/token $REMOTE/brilliant_local_agent.py
chmod 644 $REMOTE/brilliant-local-agent.service
sed -i \"s#--token-file $REMOTE/token#--token-file $REMOTE/token --allow \$allow#\" $REMOTE/brilliant-local-agent.service
grep -q -- \"--allow \$allow\" $REMOTE/brilliant-local-agent.service
mv $REMOTE/brilliant-local-agent.service /etc/systemd/system/brilliant-local-agent.service
systemctl daemon-reload
systemctl enable brilliant-local-agent
since=\$(date '+%Y-%m-%d %H:%M:%S')
systemctl restart brilliant-local-agent
# The bus connection can take up to 20 s or more on a busy panel: wait for this run of the agent to say it's listening.
i=0
while [ \$i -lt 45 ]; do
  sleep 1
  i=\$((i + 1))
  journalctl -u brilliant-local-agent --since \"\$since\" --no-pager -o cat 2>/dev/null | grep -q 'listening on port' && break
done
state=\$(systemctl is-active brilliant-local-agent)
journalctl -u brilliant-local-agent --since \"\$since\" --no-pager -o cat 2>/dev/null | grep -q 'listening on port' || state=\"\$state-not-listening\"
echo \"agent: \$state\"
journalctl -u brilliant-local-agent -n 4 --no-pager -o cat || true"

if timeout 5 bash -c "exec 3<>/dev/tcp/$host/$port" 2>/dev/null; then
  echo "The agent answers on $host:$port from this computer."
else
  echo "Warning: nothing answers on $host:$port from this computer yet (the panel may still be starting it, or block the port)." >&2
fi
echo
echo "For the plugin's settings (panels.devices), this panel's token is:"
cat "$tokenfile"
echo
echo "Now turn Root SSH off again on the panel."
