#!/bin/sh
# Re-plugs a hung USB Bluetooth adapter, in software. Installed root-owned by
# tools/install-radio-service.sh and run by systemd as root (ExecStopPost=+) each time the radio
# helper stops; the helper itself runs unprivileged in a sandbox and can't do this.
#
# It does something only when the helper exited with status 10 + N: "the USB adapter hciN has
# stopped answering". That is all the helper can say to it: the status picks one of the computer's
# own USB Bluetooth adapters (anything else, or a built-in adapter, is left alone). At most one
# re-plug a minute, and five in ten minutes, are done, so an adapter that is really dead isn't
# re-plugged over and over (the service itself keeps restarting, as before).
#
# A re-plug is a USB port reset (the kernel's USBDEVFS_RESET, as the usbreset tool does it),
# then writing 0 and 1 to the adapter's "authorized" file in /sys, which unbinds its drivers and
# binds them again. The service restarts a few seconds later and finds the adapter again (by kind,
# whatever its new number).
sys="${BRILLIANT_SYS_BLUETOOTH:-/sys/class/bluetooth}"
history="${BRILLIANT_REPLUG_HISTORY:-/run/brilliant-mesh-replug}"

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

# The USB device: the nearest folder above the adapter with an "authorized" file and an idVendor
# (a USB interface's folder has an "authorized" file too, but no idVendor).
dev="$path"
while [ "$dev" != / ] && { [ ! -e "$dev/authorized" ] || [ ! -f "$dev/idVendor" ]; }; do
  dev="$(dirname "$dev")"
done
[ "$dev" != / ] || exit 0

now="$(date +%s)"
last="$(tail -n 1 "$history" 2>/dev/null)"
recent="$(awk -v now="$now" 'now - $1 < 600 && now - $1 >= 0' "$history" 2>/dev/null | wc -l)"
case "$last" in
  '' | *[!0-9]*) last=0 ;;
esac
if [ $((now - last)) -lt 60 ] && [ "$last" -le "$now" ] || [ "$recent" -ge 5 ]; then
  echo "brilliant-mesh-radio: the USB Bluetooth adapter was re-plugged a few times lately: not again now"
  exit 0
fi
echo "$now" >> "$history"
tail -n 20 "$history" > "$history.new" 2>/dev/null && mv "$history.new" "$history"

echo "brilliant-mesh-radio: re-plugging the USB Bluetooth adapter hci$n ($(basename "$dev")), which stopped answering"

# 1. A port reset, when python3 and the device node are there (a failure here is not an error).
bus="$(cat "$dev/busnum" 2>/dev/null)"
num="$(cat "$dev/devnum" 2>/dev/null)"
case "$bus$num" in
  '' | *[!0-9]*) ;;
  *) python3 -I -c 'import fcntl, sys
try:
    with open("/dev/bus/usb/%03d/%03d" % (int(sys.argv[1]), int(sys.argv[2])), "wb") as f:
        fcntl.ioctl(f, 0x5514)  # USBDEVFS_RESET
except Exception as e:
    print("brilliant-mesh-radio: the port reset did not work (%s)" % e)' "$bus" "$num" ;;
esac

# 2. Unbind and bind its drivers again. It must never be left switched off.
echo 0 > "$dev/authorized" 2>/dev/null
sleep 1
tries=0
until echo 1 > "$dev/authorized" 2>/dev/null; do
  tries=$((tries + 1))
  if [ "$tries" -ge 5 ]; then
    echo "brilliant-mesh-radio: could not switch the USB Bluetooth adapter back on ($dev)" >&2
    exit 1
  fi
  sleep 1
done
exit 0
