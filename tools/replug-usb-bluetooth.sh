#!/bin/sh
# Re-plugs a hung USB Bluetooth adapter, in software. Installed root-owned by
# tools/install-radio-service.sh and run by systemd as root (ExecStopPost=+) each time the radio
# helper stops; the helper itself runs unprivileged in a sandbox and can't do this.
#
# It does something only when the helper exited with status 10 + N: "the USB adapter hciN has
# stopped answering". That is all the helper can say to it: the status picks one of the computer's
# own USB Bluetooth adapters (anything else, or a built-in adapter, is left alone), and at most
# one re-plug a minute is done, so a dead adapter can't cause a loop.
#
# A re-plug is writing 0 and then 1 to the adapter's "authorized" file in /sys: the same as
# unplugging it and plugging it in again. The helper's service restarts a few seconds later and
# finds the adapter again (by kind, whatever its new number).
sys="${BRILLIANT_SYS_BLUETOOTH:-/sys/class/bluetooth}"
stamp="${BRILLIANT_REPLUG_STAMP:-/run/brilliant-mesh-replug}"

case "${EXIT_STATUS:-}" in
  1[0-9]) n=$((EXIT_STATUS - 10)) ;;
  *) exit 0 ;;
esac

link="$sys/hci$n"
[ -e "$link" ] || exit 0
path="$(readlink -f "$link")" || exit 0
case "$path" in
  */usb[0-9]*/*) ;;
  *) exit 0 ;;
esac

# The USB device: the nearest folder above the adapter that has an "authorized" file.
dev="$path"
while [ "$dev" != / ] && [ ! -e "$dev/authorized" ]; do
  dev="$(dirname "$dev")"
done
[ -e "$dev/authorized" ] && [ -f "$dev/idVendor" ] || exit 0

if [ -n "$(find "$stamp" -mmin -1 2>/dev/null)" ]; then
  echo "brilliant-mesh-radio: the USB Bluetooth adapter was re-plugged less than a minute ago: not again"
  exit 0
fi
touch "$stamp"

echo "brilliant-mesh-radio: re-plugging the USB Bluetooth adapter hci$n ($(basename "$dev")), which stopped answering"
echo 0 > "$dev/authorized" || exit 0
sleep 1
echo 1 > "$dev/authorized" || exit 0
exit 0
