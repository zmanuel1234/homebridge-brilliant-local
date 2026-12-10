#!/usr/bin/env python3
"""Radio helper for homebridge-brilliant-local.

Owns the Bluetooth adapter and moves Bluetooth mesh network PDUs on and off the air (the mesh
advertising bearer, AD type 0x2A). It never sees a key: the plugin encrypts and decrypts.
It runs as its own small service so the plugin doesn't need raw Bluetooth permissions, and a
radio problem can't take Homebridge down.

The radio code is the proven code from the author's Raspberry Pi test scripts (raw HCI socket,
legacy LE scan and advertising commands, legacy and extended advertising reports), with
bluetoothd left running.

Protocol: one JSON object per line on a unix socket (see src/mesh/radio.ts).
Python 3.9 or later, standard library only.
"""
import argparse
import json
import os
import queue
import socket
import struct
import sys
import threading
import time

PROTOCOL_VERSION = 1
MESH_MESSAGE_AD = 0x2A

# HCI
PKT_COMMAND, PKT_EVENT = 0x01, 0x04
EV_COMMAND_COMPLETE, EV_COMMAND_STATUS, EV_LE_META = 0x0E, 0x0F, 0x3E
LE_ADV_REPORT, LE_EXT_ADV_REPORT = 0x02, 0x0D
OGF_LE = 0x08
OCF_SET_ADV_PARAMS, OCF_SET_ADV_DATA, OCF_SET_ADV_ENABLE = 0x0006, 0x0008, 0x000A
OCF_SET_SCAN_PARAMS, OCF_SET_SCAN_ENABLE = 0x000B, 0x000C
ADV_NONCONN_IND = 0x03
HCI_RESET = (0x03 << 10) | 0x0003  # opcode 0x0C03
FALLBACK_INTERVAL = 0x00A0  # 100 ms: what the proven test scripts used


def le_opcode(ocf):
    return (OGF_LE << 10) | ocf


def command_packet(ocf, params=b''):
    return struct.pack('<BHB', PKT_COMMAND, le_opcode(ocf), len(params)) + params


def adv_params(interval_units):
    """Non-connectable advertising on all three channels, public address, no filter."""
    return struct.pack('<HHBBB6sBB', interval_units, interval_units, ADV_NONCONN_IND, 0, 0, bytes(6), 0x07, 0)


def adv_data(pdu):
    ad = bytes([len(pdu) + 1, MESH_MESSAGE_AD]) + pdu
    return bytes([len(ad)]) + ad.ljust(31, b'\x00')


def scan_params(interval_units=0x0030, window_units=0x0030):
    """Passive scan, 30 ms of every 30 ms (continuous), public address, accept all."""
    return struct.pack('<BHHBB', 0, interval_units, window_units, 0, 0)


def ad_structures(data):
    i = 0
    while i < len(data) and data[i]:
        yield data[i + 1:i + 1 + data[i]]
        i += 1 + data[i]


def address_text(raw):
    """A Bluetooth address from its six bytes on the air (least significant first), as AA:BB:CC:DD:EE:FF."""
    return ':'.join('%02X' % b for b in reversed(bytes(raw)))


def mesh_reports_in_event(packet):
    """(pdu, rssi, sender address) for every mesh message in an LE advertising report event packet."""
    if len(packet) < 5 or packet[0] != PKT_EVENT or packet[1] != EV_LE_META:
        return []
    sub, b = packet[3], packet[4:]
    found = []
    try:
        if sub == LE_ADV_REPORT:
            i = 1
            for _ in range(b[0]):
                dl = b[i + 8]
                addr = address_text(b[i + 2:i + 8]) if i + 8 <= len(b) else None
                data = b[i + 9:i + 9 + dl]
                rssi = struct.unpack('b', b[i + 9 + dl:i + 10 + dl])[0] if i + 10 + dl <= len(b) else 0
                found += [(ad[1:], rssi, addr) for ad in ad_structures(data) if ad and ad[0] == MESH_MESSAGE_AD]
                i += 10 + dl
        elif sub == LE_EXT_ADV_REPORT:
            i = 1
            for _ in range(b[0]):
                dl = b[i + 23]
                addr = address_text(b[i + 3:i + 9])
                rssi = struct.unpack('b', b[i + 13:i + 14])[0]
                data = b[i + 24:i + 24 + dl]
                found += [(ad[1:], rssi, addr) for ad in ad_structures(data) if ad and ad[0] == MESH_MESSAGE_AD]
                i += 24 + dl
    except (IndexError, struct.error):
        return found
    return [(pdu, rssi, addr) for pdu, rssi, addr in found if 14 <= len(pdu) <= 29]


def mesh_pdus_in_event(packet):
    """(pdu, rssi) for every mesh message in an LE advertising report event packet."""
    return [(pdu, rssi) for pdu, rssi, _ in mesh_reports_in_event(packet)]


def is_advertising_report(packet):
    return len(packet) >= 4 and packet[0] == PKT_EVENT and packet[1] == EV_LE_META and packet[3] in (LE_ADV_REPORT, LE_EXT_ADV_REPORT)


def command_result(packet):
    """(opcode, status) for Command Complete / Command Status events, else None."""
    if len(packet) >= 7 and packet[0] == PKT_EVENT and packet[1] == EV_COMMAND_COMPLETE:
        return struct.unpack('<H', packet[4:6])[0], packet[6]
    if len(packet) >= 7 and packet[0] == PKT_EVENT and packet[1] == EV_COMMAND_STATUS:
        return struct.unpack('<H', packet[5:7])[0], packet[3]
    return None


class FakeController(threading.Thread):
    """A stand-in for the Bluetooth controller (--fake-controller), for tests: it answers every
    command with success and 'hears' what it advertises, so a PDU sent comes back as received."""

    def __init__(self, sock):
        super().__init__(daemon=True)
        self.sock = sock
        self.adv = b''
        self.commands = []

    def run(self):
        while True:
            try:
                p = self.sock.recv(300)
            except OSError:
                return
            if not p:
                return
            if p[0] != PKT_COMMAND or len(p) < 4:
                continue
            opcode, plen = struct.unpack('<HB', p[1:4])
            params = p[4:4 + plen]
            self.commands.append((opcode, params))
            self.sock.send(bytes([PKT_EVENT, EV_COMMAND_COMPLETE, 4, 1]) + struct.pack('<H', opcode) + b'\x00')
            if opcode == le_opcode(OCF_SET_ADV_DATA):
                self.adv = params[1:1 + params[0]]
            elif opcode == le_opcode(OCF_SET_ADV_ENABLE) and params[:1] == b'\x01' and self.adv:
                report = bytes([1, 0x03, 0x00]) + bytes(6) + bytes([len(self.adv)]) + self.adv + struct.pack('b', -60)
                self.sock.send(bytes([PKT_EVENT, EV_LE_META, len(report) + 1, LE_ADV_REPORT]) + report)


SYS_BLUETOOTH = '/sys/class/bluetooth'

SILENT_LIMIT = 5  # commands in a row without an answer (about 5 s) before the adapter counts as hung
REPLUG_BASE = 10  # exit status REPLUG_BASE + N: adapter hciN (USB) hung, re-plug it before restarting


def exit_status(index, replug):
    """3 (restart), or REPLUG_BASE + the adapter's number when a USB adapter needs re-plugging."""
    if replug and isinstance(index, int) and 0 <= index <= 9:
        return REPLUG_BASE + index
    return 3


def adapters(root=SYS_BLUETOOTH):
    """[(index, usb)] for each Bluetooth adapter, lowest number first. An adapter's number can
    change between boots (a Raspberry Pi's built-in one is often hci0, but a USB adapter plugged in
    at boot can take hci0 first), so the service picks one by kind: built-in or USB."""
    found = []
    try:
        names = os.listdir(root)
    except OSError:
        return found
    for name in names:
        if not (name.startswith('hci') and name[3:].isdigit()):
            continue
        path = os.path.realpath(os.path.join(root, name))
        found.append((int(name[3:]), '/usb' in path))
    return sorted(found)


def choose_adapter(choice, found):
    """The adapter number for --hci, and a note when it isn't the one asked for.
    choice: 'builtin', 'usb', 'hciN' or 'N'. Returns (index, note, waiting): waiting is the kind
    ('usb' or 'builtin') to restart for once one appears, or None."""
    choice = str(choice).strip().lower()
    if choice.startswith('hci'):
        choice = choice[3:]
    if choice.isdigit():
        return int(choice), None, None
    if choice == 'usb':
        usb = [i for i, u in found if u]
        if usb:
            return usb[0], None, None
        if found:
            return found[0][0], 'no USB Bluetooth adapter is plugged in: using hci%d until one is' % found[0][0], 'usb'
        return 0, 'no Bluetooth adapter found', 'usb'
    if choice == 'builtin':
        own = [i for i, u in found if not u]
        if own:
            return own[0], None, None
        if found:
            # Its own radio isn't attached (yet): a Raspberry Pi's is attached a moment after boot.
            # On a computer whose own Bluetooth is itself on USB (most PCs) this is simply the one it has.
            return found[0][0], 'no built-in Bluetooth adapter yet: using hci%d (USB) until one appears' % found[0][0], 'builtin'
        return 0, 'no Bluetooth adapter found', 'builtin'
    raise ValueError('--hci must be builtin, usb, or an adapter number such as hci1')


def open_hci(index):
    s = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_RAW, socket.BTPROTO_HCI)
    s.bind((index,))
    # Linux's values (0 and 2) when this Python doesn't name them.
    s.setsockopt(getattr(socket, 'SOL_HCI', 0), getattr(socket, 'HCI_FILTER', 2), struct.pack('<IIIHxx', 1 << 4, 0xFFFFFFFF, 0xFFFFFFFF, 0))
    return s


class Radio:
    def __init__(self, hci, log, interval_ms=30, advertise_ms=300):
        self.hci = hci
        self.log = log
        self.interval_units = max(0x20, min(0x4000, round(interval_ms / 0.625)))
        self.advertise_s = advertise_ms / 1000.0
        self.results = queue.Queue()
        self.on_pdu = lambda pdu, rssi, addr=None: None
        self.last_report = time.monotonic()
        self.lock = threading.Lock()  # one HCI command at a time
        # A whole send, or a whole re-setup, at a time: re-applying the settings turns advertising
        # off, so it must never land inside a send's advertising window.
        self.op_lock = threading.Lock()
        # A dongle can hang without leaving the USB bus: every command then goes unanswered. After
        # this many in a row the helper exits, asking (exit status REPLUG_BASE + adapter number) for
        # the dongle to be re-plugged: see tools/replug-usb-bluetooth.sh.
        self.silent = 0
        self.silent_limit = SILENT_LIMIT
        self.index = None  # the adapter's number, set for a real USB adapter only

    def reader(self):
        while True:
            try:
                p = self.hci.recv(300)
            except socket.timeout:
                continue
            except OSError as e:
                self.fatal('the Bluetooth adapter stopped answering: %s' % e)
                return
            if not p:
                continue
            r = command_result(p)
            if r and r[0] == HCI_RESET:
                # Another program reset the adapter: every setting is gone. Restart and apply them again.
                self.fatal('the Bluetooth adapter was reset')
                return
            if r:
                self.results.put(r)
            elif is_advertising_report(p):
                self.last_report = time.monotonic()
                for pdu, rssi, addr in mesh_reports_in_event(p):
                    self.on_pdu(pdu, rssi, addr)

    def command(self, ocf, params=b'', timeout=1.0):
        """Sends an LE command and returns its status (0 = OK), or None without an answer."""
        op = le_opcode(ocf)
        with self.lock:
            while not self.results.empty():
                self.results.get_nowait()
            self.hci.send(command_packet(ocf, params))
            end = time.monotonic() + timeout
            while True:
                left = end - time.monotonic()
                if left <= 0:
                    return self.unanswered()
                try:
                    got_op, status = self.results.get(timeout=left)
                except queue.Empty:
                    return self.unanswered()
                if got_op == op:
                    self.silent = 0
                    return status

    def unanswered(self):
        self.silent += 1
        if self.silent >= self.silent_limit:
            self.fatal('the Bluetooth adapter has not answered %d commands in a row' % self.silent, replug=True)
        return None

    def start_scanning(self):
        with self.op_lock:
            self._start_scanning()

    def _start_scanning(self):
        self.command(OCF_SET_SCAN_ENABLE, b'\x00\x00')
        self.command(OCF_SET_ADV_ENABLE, b'\x00')
        params = self.command(OCF_SET_SCAN_PARAMS, scan_params())
        enable = self.command(OCF_SET_SCAN_ENABLE, b'\x01\x00')
        if enable not in (0, 0x0C):  # 0x0C: already scanning
            self.log('could not start scanning (status %s, %s)' % (params, enable))
        status = self.command(OCF_SET_ADV_PARAMS, adv_params(self.interval_units))
        if status != 0 and self.interval_units != FALLBACK_INTERVAL:
            self.interval_units = FALLBACK_INTERVAL
            status = self.command(OCF_SET_ADV_PARAMS, adv_params(self.interval_units))
        if status != 0:
            self.log('could not set the advertising parameters (status %s)' % status)

    def keep_scanning(self, quiet_s=60):
        """Re-enables scanning when nothing has been heard for a while: another program using the
        adapter (bluetoothd, for one) may have turned it off."""
        while True:
            time.sleep(quiet_s / 2)
            if time.monotonic() - self.last_report > quiet_s:
                try:
                    # All the settings again, not just "scan on": the adapter may have been reset.
                    self.start_scanning()
                except OSError as e:
                    self.fatal('the Bluetooth adapter stopped answering: %s' % e)
                self.last_report = time.monotonic()

    def fatal(self, why, replug=False):
        """The adapter is gone or was reset (its scan and advertising settings with it): exit, so
        systemd restarts the helper and everything is set up again. With replug (a hung USB
        adapter) the exit status says which adapter to re-plug first. Replaced in tests."""
        self.log(why)
        os._exit(exit_status(self.index, replug))

    def send(self, pdu):
        """Advertises one PDU for advertise_ms; returns an error message or None."""
        with self.op_lock:
            return self._send(pdu)

    def _send(self, pdu):
        status = self.command(OCF_SET_ADV_DATA, adv_data(pdu))
        if status != 0:
            return 'set advertising data failed (status %s)' % status
        status = self.command(OCF_SET_ADV_ENABLE, b'\x01')
        if status != 0:
            return 'start advertising failed (status %s)' % status
        time.sleep(self.advertise_s)
        self.command(OCF_SET_ADV_ENABLE, b'\x00')
        return None


class Server:
    """The unix socket the plugin connects to. Sends are done one at a time, in order."""

    def __init__(self, path, radio, log):
        self.path = path
        self.radio = radio
        self.log = log
        self.clients = []
        self.clients_lock = threading.Lock()
        self.jobs = queue.Queue()
        self.recent = {}
        radio.on_pdu = self.heard

    def broadcast(self, obj):
        line = (json.dumps(obj, separators=(',', ':')) + '\n').encode()
        with self.clients_lock:
            for c in list(self.clients):
                try:
                    c.sendall(line)
                except OSError:
                    self.clients.remove(c)

    def reply(self, client, obj):
        try:
            client.sendall((json.dumps(obj, separators=(',', ':')) + '\n').encode())
        except OSError:
            pass

    def heard(self, pdu, rssi, addr=None):
        # Every advertisement is heard several times (3 channels, repeats): pass each PDU on once.
        now = time.monotonic()
        if now - self.recent.get(pdu, -10) < 2:
            return
        self.recent[pdu] = now
        if len(self.recent) > 500:
            self.recent = {k: t for k, t in self.recent.items() if now - t < 2}
        event = {'ev': 'rx', 'pdu': pdu.hex(), 'rssi': rssi}
        if addr:
            event['addr'] = addr  # who advertised it first (a relay's own address for a repeated message)
        self.broadcast(event)

    def sender(self):
        while True:
            client, req_id, pdu = self.jobs.get()
            try:
                error = self.radio.send(pdu)
            except OSError as e:
                # The adapter went away (powered off, reset, bluetoothd restarted): a restart is
                # the only way to get it back in a known state.
                self.reply(client, {'ev': 'sent', 'id': req_id, 'ok': False, 'error': 'the Bluetooth adapter failed'})
                self.radio.fatal('sending failed, the Bluetooth adapter stopped answering: %s' % e)
                continue
            except Exception as e:  # never let the sender thread die: nothing would be sent again
                error = 'unexpected error: %s' % e
            self.reply(client, {'ev': 'sent', 'id': req_id, 'ok': error is None, **({'error': error} if error else {})})
            if error:
                self.log(error)

    def handle_client(self, client):
        # Listed before the hello, so nothing heard after the hello can be missed.
        with self.clients_lock:
            self.clients.append(client)
            self.reply(client, {'ev': 'hello', 'version': PROTOCOL_VERSION})
        buf = b''
        try:
            while True:
                chunk = client.recv(4096)
                if not chunk:
                    break
                buf += chunk
                if len(buf) > 65536:
                    break
                while b'\n' in buf:
                    line, buf = buf.split(b'\n', 1)
                    self.request(client, line)
        except OSError:
            pass
        finally:
            with self.clients_lock:
                if client in self.clients:
                    self.clients.remove(client)
            client.close()

    def request(self, client, line):
        try:
            msg = json.loads(line)
            if msg.get('op') != 'send':
                raise ValueError('unknown op')
            pdu = bytes.fromhex(msg['pdu'])
            req_id = msg['id']
            if not 14 <= len(pdu) <= 29 or not isinstance(req_id, int):
                raise ValueError('bad send request')
        except (ValueError, KeyError, TypeError, AttributeError):
            self.reply(client, {'ev': 'error', 'message': 'ignored a malformed request'})
            return
        self.jobs.put((client, req_id, pdu))

    def serve(self):
        try:
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old = os.umask(0o117)  # owner and group only
        try:
            srv.bind(self.path)
        finally:
            os.umask(old)
        srv.listen(4)
        threading.Thread(target=self.sender, daemon=True).start()
        self.log('ready on %s' % self.path)
        while True:
            client, _ = srv.accept()
            threading.Thread(target=self.handle_client, args=(client,), daemon=True).start()


def wait_for(kind, log, every=30, found=adapters, stop=None):
    """The adapter of this kind ('usb' or 'builtin') wasn't there: once one is, exit so systemd
    restarts the helper on it. Returns instead of exiting when stop is given (tests)."""
    while True:
        time.sleep(every)
        if any(u == (kind == 'usb') for _, u in found()):
            log('a %s Bluetooth adapter appeared: restarting to use it' % ('USB' if kind == 'usb' else 'built-in'))
            if stop is not None:
                return stop()
            os._exit(0)


def main(argv=None):
    ap = argparse.ArgumentParser(description='Bluetooth mesh radio helper for homebridge-brilliant-local')
    ap.add_argument('--socket', default='/run/brilliant-mesh/radio.sock', help='unix socket for the plugin')
    ap.add_argument('--hci', default='builtin', help='Bluetooth adapter: builtin (default), usb, or a number such as hci1')
    ap.add_argument('--interval-ms', type=float, default=30, help='advertising interval while sending')
    ap.add_argument('--advertise-ms', type=int, default=300, help='how long each PDU is advertised')
    ap.add_argument('--fake-controller', action='store_true', help='no Bluetooth: a simulated controller, for tests')
    args = ap.parse_args(argv)

    def log(text):
        print('brilliant-mesh-radio: %s' % text, file=sys.stderr, flush=True)

    if args.fake_controller:
        hci, controller_side = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        FakeController(controller_side).start()
    else:
        try:
            index, note, waiting = choose_adapter(args.hci, adapters())
        except ValueError as e:
            log(str(e))
            return 2
        if note:
            log(note)
        log('using hci%d' % index)
        args.hci = index
        if waiting:
            threading.Thread(target=wait_for, args=(waiting, log), daemon=True).start()
        try:
            hci = open_hci(args.hci)
        except OSError as e:
            log('cannot open hci%d: %s (the service needs CAP_NET_RAW and CAP_NET_ADMIN)' % (args.hci, e))
            return 2
    hci.settimeout(0.5)
    radio = Radio(hci, log, args.interval_ms, args.advertise_ms)
    if not args.fake_controller and any(i == args.hci and usb for i, usb in adapters()):
        radio.index = args.hci
    threading.Thread(target=radio.reader, daemon=True).start()
    try:
        radio.start_scanning()
    except OSError as e:
        log('hci%d is down or blocked (%s): check "bluetoothctl show" and "rfkill list"; systemd tries again shortly' % (args.hci, e))
        return 3
    threading.Thread(target=radio.keep_scanning, daemon=True).start()
    server = Server(args.socket, radio, log)

    def log_and_tell(text):
        log(text)
        server.broadcast({'ev': 'error', 'message': text})

    radio.log = log_and_tell
    server.serve()
    return 0


if __name__ == '__main__':
    sys.exit(main())
