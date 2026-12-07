#!/bin/sh
# Installs (or updates) the radio helper's service for homebridge-brilliant-local, with sudo:
#
#   sudo sh <plugin folder>/tools/install-radio-service.sh <user Homebridge runs as> [adapter]
#
# adapter: builtin (the default: this computer's own Bluetooth), usb (a USB Bluetooth adapter), or
# a number such as hci1. builtin and usb are found by kind each time the service starts, since the
# numbers can swap between boots.
#
# The plugin's settings page shows this command with the right folder and user, ready to copy into
# the Homebridge UI's Terminal. Run it once, and again after an update that changed the helper
# (the plugin's Setup tab says so). Running it again is safe.
#
# What it does, as root:
#   1. copies the helper into /usr/local/lib/brilliant-mesh/ (root-owned): the service never runs a
#      file that Homebridge's user, or a plugin running as that user, could change;
#   2. writes /etc/systemd/system/brilliant-mesh-radio.service from the text below (not from a
#      file in the plugin's folder): the helper runs as that user, with only the two Bluetooth
#      permissions it needs, in a tight sandbox (the re-plug script runs as root after it stops,
#      and only acts when the helper says its USB adapter stopped answering);
#   3. starts it, and waits for its socket.
set -eu
dir="$(cd "$(dirname "$0")/.." && pwd)"
# Nothing below may pick up files from wherever the command was typed (e.g. Homebridge's folder).
cd /

user="${1:-}"
adapter="${2:-builtin}"
case "$user" in
  '' | -* | *[!A-Za-z0-9_.-]*) echo "Usage: sudo sh $0 <user Homebridge runs as> [builtin | usb | hci1]" >&2; exit 1 ;;
  root) echo "The service must not run as root: give the user Homebridge runs as." >&2; exit 1 ;;
esac
case "$adapter" in
  builtin | usb | hci[0-3]) ;;
  *) echo "The adapter must be builtin, usb, or one of hci0 to hci3 (not $adapter)." >&2; exit 1 ;;
esac
[ $# -le 2 ] || { echo "Usage: sudo sh $0 <user Homebridge runs as> [builtin | usb | hci1]" >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo sh $0 $user $adapter" >&2; exit 1; }
id "$user" >/dev/null 2>&1 || { echo "There's no user called $user on this computer." >&2; exit 1; }
group="$(id -gn "$user")"
case "$group" in
  '' | *[!A-Za-z0-9_.-]*) echo "The group $group can't be used in a service file." >&2; exit 1 ;;
esac

source="$dir/helper/brilliant_mesh_radio.py"
replug_source="$dir/tools/replug-usb-bluetooth.sh"
[ -f "$replug_source" ] || { echo "$replug_source is missing: reinstall the plugin." >&2; exit 1; }
[ -f "$source" ] || { echo "$source is missing: reinstall the plugin." >&2; exit 1; }
python="$(command -v python3 || true)"
[ -n "$python" ] || { echo "python3 is missing: sudo apt install python3" >&2; exit 1; }
case "$python" in
  *[!A-Za-z0-9/._-]*) echo "python3's path has characters a service file can't use: $python" >&2; exit 1 ;;
esac
"$python" -I -c 'import ast, sys; ast.parse(open(sys.argv[1]).read())' "$source" \
  || { echo "$source isn't valid Python: reinstall the plugin." >&2; exit 1; }

# 1. The helper, root-owned
lib=/usr/local/lib/brilliant-mesh
install -d -m 755 -o root -g root "$lib"
install -m 644 -o root -g root "$source" "$lib/brilliant_mesh_radio.py.new"
mv "$lib/brilliant_mesh_radio.py.new" "$lib/brilliant_mesh_radio.py"
install -m 755 -o root -g root "$replug_source" "$lib/replug-usb-bluetooth.sh.new"
mv "$lib/replug-usb-bluetooth.sh.new" "$lib/replug-usb-bluetooth.sh"

# 2. The service
unit=/etc/systemd/system/brilliant-mesh-radio.service
cat > "$unit.new" <<EOF
# The radio helper for homebridge-brilliant-local. Written by tools/install-radio-service.sh:
# run that again rather than editing this file.
[Unit]
Description=Bluetooth mesh radio for homebridge-brilliant-local
After=bluetooth.service
Wants=bluetooth.service

[Service]
User=$user
Group=$group
ExecStart=$python $lib/brilliant_mesh_radio.py --socket /run/brilliant-mesh/radio.sock --hci $adapter
# As root (the +), unsandboxed, after each stop: re-plugs a USB adapter that hung (see the script)
ExecStopPost=+$lib/replug-usb-bluetooth.sh
RuntimeDirectory=brilliant-mesh
RuntimeDirectoryMode=0750
UMask=0007
Restart=always
RestartSec=5

# Raw Bluetooth (HCI) access, and nothing else
AmbientCapabilities=CAP_NET_RAW CAP_NET_ADMIN
CapabilityBoundingSet=CAP_NET_RAW CAP_NET_ADMIN
NoNewPrivileges=yes
RestrictAddressFamilies=AF_UNIX AF_BLUETOOTH
IPAddressDeny=any
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service

[Install]
WantedBy=multi-user.target
EOF
chmod 644 "$unit.new"
mv "$unit.new" "$unit"
systemctl daemon-reload
systemctl enable brilliant-mesh-radio >/dev/null 2>&1 \
  || echo "Could not switch the service on for boot (systemctl enable failed): it runs now, but won't after a restart." >&2
systemctl restart brilliant-mesh-radio

i=0
while [ $i -lt 10 ]; do
  sleep 1
  i=$((i + 1))
  [ -S /run/brilliant-mesh/radio.sock ] && break
done
if [ -S /run/brilliant-mesh/radio.sock ]; then
  echo "The Bluetooth radio service is installed and running (adapter: $adapter)."
  usb_found=no
  for hci in /sys/class/bluetooth/hci*; do
    case "$(readlink -f "$hci" 2>/dev/null)" in
      */usb[0-9]*/*) usb_found=yes ;;
    esac
  done
  if [ "$adapter" = usb ] && [ "$usb_found" = no ]; then
    echo "No USB Bluetooth adapter is plugged in yet: it uses the built-in one until one is, then switches by itself."
  fi
else
  echo "The service is installed but not ready yet. Its log: journalctl -u brilliant-mesh-radio" >&2
  exit 1
fi
