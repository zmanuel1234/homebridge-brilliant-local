#!/bin/sh
# Installs (or updates) the radio helper's service for homebridge-brilliant-local, once, with sudo:
#
#   sudo sh <plugin folder>/tools/install-radio-service.sh <user Homebridge runs as>
#
# The plugin's settings page shows this command with the right folder and user, ready to copy into
# the Homebridge UI's Terminal. It writes one file, /etc/systemd/system/brilliant-mesh-radio.service,
# made from helper/brilliant-mesh-radio.service: the helper runs as that user, from this plugin
# folder, with only the two Bluetooth permissions it needs. Running it again is safe.
set -eu

user="${1:-}"
case "$user" in
  '' | *[!A-Za-z0-9_.-]*) echo "Usage: sudo sh $0 <user Homebridge runs as>" >&2; exit 1 ;;
  root) echo "The service must not run as root: give the user Homebridge runs as." >&2; exit 1 ;;
esac
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo sh $0 $user" >&2; exit 1; }
id "$user" >/dev/null 2>&1 || { echo "There's no user called $user on this computer." >&2; exit 1; }
group="$(id -gn "$user")"
case "$group" in
  '' | *[!A-Za-z0-9_.-]*) echo "The group $group can't be used in a service file." >&2; exit 1 ;;
esac

dir="$(cd "$(dirname "$0")/.." && pwd)"
helper="$dir/helper/brilliant_mesh_radio.py"
template="$dir/helper/brilliant-mesh-radio.service"
for f in "$helper" "$template"; do
  [ -f "$f" ] || { echo "$f is missing: reinstall the plugin." >&2; exit 1; }
done
# Only plain characters: the path goes through sed and into the service file (where % and $ expand).
case "$dir" in
  *[!A-Za-z0-9/._@+-]*) echo "The plugin folder's path has characters a service file can't use: $dir" >&2; exit 1 ;;
esac
command -v python3 >/dev/null 2>&1 || { echo "python3 is missing: sudo apt install python3" >&2; exit 1; }

# A plugin under a home folder must stay readable by the service.
protect=yes
case "$helper" in /home/* | /root/*) protect=read-only ;; esac

unit=/etc/systemd/system/brilliant-mesh-radio.service
sed -e "s#^User=.*#User=$user#" \
    -e "s#^Group=.*#Group=$group#" \
    -e "s#^ExecStart=/usr/bin/python3 [^ ]*#ExecStart=$(command -v python3) $helper#" \
    -e "s#^ProtectHome=yes\$#ProtectHome=$protect#" \
    "$template" > "$unit.new"
# The template must have matched: otherwise its defaults (another user, another folder) would be installed.
for line in "User=$user" "Group=$group" "ProtectHome=$protect"; do
  grep -qxF "$line" "$unit.new" || { rm -f "$unit.new"; echo "The service template didn't match ($line): reinstall the plugin." >&2; exit 1; }
done
grep -qF "ExecStart=$(command -v python3) $helper --socket" "$unit.new" || { rm -f "$unit.new"; echo "The service template didn't match (ExecStart): reinstall the plugin." >&2; exit 1; }
chmod 644 "$unit.new"
mv "$unit.new" "$unit"
systemctl daemon-reload
systemctl enable brilliant-mesh-radio >/dev/null 2>&1
systemctl restart brilliant-mesh-radio

i=0
while [ $i -lt 10 ]; do
  sleep 1
  i=$((i + 1))
  [ -S /run/brilliant-mesh/radio.sock ] && break
done
if [ -S /run/brilliant-mesh/radio.sock ]; then
  echo "The Bluetooth radio service is installed and running."
else
  echo "The service is installed but not ready yet. Its log: journalctl -u brilliant-mesh-radio" >&2
  exit 1
fi
