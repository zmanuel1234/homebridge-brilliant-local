"""Tests for helper/brilliant_mesh_radio.py, run by test/radio-helper.test.ts (npm test).
Python 3.9 or later, standard library only:  python3 -m unittest discover -s test/helper"""
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'helper'))
import brilliant_mesh_radio as r  # noqa: E402

PDU = bytes.fromhex('68eca487516765b5e5bfdacbaf6cb7fb6bff871f035444ce83a670df')  # 28 bytes


def legacy_report(data, rssi=-70, addr=bytes(6)):
    report = bytes([1, 0x03, 0x00]) + addr + bytes([len(data)]) + data + struct.pack('b', rssi)
    return bytes([r.PKT_EVENT, r.EV_LE_META, len(report) + 1, r.LE_ADV_REPORT]) + report


def extended_report(data, rssi=-80, addr=bytes(6)):
    one = struct.pack('<HB6sBBBbbHB6sB', 0x0010, 0, addr, 1, 0, 0xFF, 127, rssi, 0, 0, bytes(6), len(data)) + data
    report = bytes([1]) + one
    return bytes([r.PKT_EVENT, r.EV_LE_META, len(report) + 1, r.LE_EXT_ADV_REPORT]) + report


def mesh_ad(pdu):
    return bytes([len(pdu) + 1, 0x2A]) + pdu


class Packets(unittest.TestCase):
    def test_commands_are_the_proven_bytes(self):
        # mesh_test.py: cmd(0x06, struct.pack('<HHBBB6sBB', 0x00a0, 0x00a0, 0x03, 0, 0, bytes(6), 0x07, 0))
        self.assertEqual(r.command_packet(r.OCF_SET_ADV_PARAMS, r.adv_params(0x00A0)),
                         bytes([1, 0x06, 0x20, 15]) + struct.pack('<HHBBB6sBB', 0x00A0, 0x00A0, 0x03, 0, 0, bytes(6), 0x07, 0))
        # the advertising data: length, then [len, 0x2A, pdu], padded to 31 bytes
        data = r.adv_data(PDU)
        self.assertEqual(len(data), 32)
        self.assertEqual(data[0], len(PDU) + 2)
        self.assertEqual(data[1:3], bytes([len(PDU) + 1, 0x2A]))
        self.assertEqual(data[3:3 + len(PDU)], PDU)
        self.assertEqual(r.scan_params(), struct.pack('<BHHBB', 0, 0x0030, 0x0030, 0, 0))

    def test_mesh_pdus_from_legacy_and_extended_reports(self):
        other = bytes([2, 0x01, 0x06])  # a flags AD structure first
        self.assertEqual(r.mesh_pdus_in_event(legacy_report(other + mesh_ad(PDU), -71)), [(PDU, -71)])
        self.assertEqual(r.mesh_pdus_in_event(extended_report(mesh_ad(PDU), -85)), [(PDU, -85)])

    def test_the_sender_address_comes_with_each_message(self):
        on_air = bytes([0xFF, 0xEE, 0xDD, 0xCC, 0xBB, 0xAA])  # least significant byte first
        self.assertEqual(r.mesh_reports_in_event(legacy_report(mesh_ad(PDU), -71, on_air)), [(PDU, -71, 'AA:BB:CC:DD:EE:FF')])
        self.assertEqual(r.mesh_reports_in_event(extended_report(mesh_ad(PDU), -85, on_air)), [(PDU, -85, 'AA:BB:CC:DD:EE:FF')])
        self.assertEqual(r.mesh_pdus_in_event(legacy_report(mesh_ad(PDU), -71, on_air)), [(PDU, -71)])

    def test_other_advertisements_and_garbage_are_ignored(self):
        self.assertEqual(r.mesh_pdus_in_event(legacy_report(bytes([3, 0x2B, 1, 2]))), [])  # a mesh beacon
        self.assertEqual(r.mesh_pdus_in_event(legacy_report(mesh_ad(PDU[:10]))), [])     # too short
        self.assertEqual(r.mesh_pdus_in_event(legacy_report(mesh_ad(PDU))[:20]), [])       # truncated
        self.assertEqual(r.mesh_pdus_in_event(b'\x04\x0e\x04\x01\x06\x20\x00'), [])

    def test_command_results(self):
        self.assertEqual(r.command_result(b'\x04\x0e\x04\x01\x06\x20\x00'), (0x2006, 0))
        self.assertEqual(r.command_result(b'\x04\x0f\x04\x0c\x01\x0a\x20'), (0x200A, 0x0C))
        self.assertIsNone(r.command_result(legacy_report(mesh_ad(PDU))))


class EndToEnd(unittest.TestCase):
    """The helper with its fake controller, through its unix socket, as the plugin uses it."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.path = os.path.join(self.dir, 'radio.sock')
        hci, controller = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.controller = r.FakeController(controller)
        self.controller.start()
        hci.settimeout(0.5)
        self.radio = r.Radio(hci, lambda text: None, interval_ms=30, advertise_ms=20)
        threading.Thread(target=self.radio.reader, daemon=True).start()
        self.radio.start_scanning()
        self.server = r.Server(self.path, self.radio, lambda text: None)
        threading.Thread(target=self.server.serve, daemon=True).start()
        # The socket file appears at bind(), a moment before listen(): retry until it accepts.
        for _ in range(200):
            self.client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                self.client.connect(self.path)
                break
            except (FileNotFoundError, ConnectionRefusedError):
                self.client.close()
                time.sleep(0.02)
        else:
            self.fail('the helper never started listening')
        self.client.settimeout(3)
        self.buf = b''

    def tearDown(self):
        self.client.close()

    def line(self):
        while b'\n' not in self.buf:
            self.buf += self.client.recv(4096)
        line, self.buf = self.buf.split(b'\n', 1)
        return json.loads(line)

    def test_hello_send_and_hear(self):
        self.assertEqual(self.line(), {'ev': 'hello', 'version': 1})
        self.client.sendall(json.dumps({'op': 'send', 'id': 7, 'pdu': PDU.hex()}).encode() + b'\n')
        got = [self.line(), self.line()]
        self.assertIn({'ev': 'sent', 'id': 7, 'ok': True}, got)
        self.assertIn({'ev': 'rx', 'pdu': PDU.hex(), 'rssi': -60, 'addr': '00:00:00:00:00:00'}, got)
        opcodes = [op for op, _ in self.controller.commands]
        self.assertIn(r.le_opcode(r.OCF_SET_SCAN_ENABLE), opcodes)
        self.assertEqual(opcodes[-3:], [r.le_opcode(r.OCF_SET_ADV_DATA), r.le_opcode(r.OCF_SET_ADV_ENABLE), r.le_opcode(r.OCF_SET_ADV_ENABLE)])
        adv_params = [p for op, p in self.controller.commands if op == r.le_opcode(r.OCF_SET_ADV_PARAMS)]
        self.assertEqual(struct.unpack('<H', adv_params[-1][:2])[0], 48, '30 ms in 0.625 ms units')

    def test_the_same_pdu_heard_again_is_passed_on_once(self):
        self.line()
        self.server.heard(PDU, -70)
        self.server.heard(PDU, -75)
        self.assertEqual(self.line(), {'ev': 'rx', 'pdu': PDU.hex(), 'rssi': -70})
        self.client.settimeout(0.3)
        with self.assertRaises(socket.timeout):
            self.line()

    def test_the_sender_address_is_passed_on_when_known(self):
        self.line()
        self.server.heard(PDU, -70, 'AA:BB:CC:DD:EE:FF')
        self.assertEqual(self.line(), {'ev': 'rx', 'pdu': PDU.hex(), 'rssi': -70, 'addr': 'AA:BB:CC:DD:EE:FF'})

    def test_malformed_requests_are_answered_not_fatal(self):
        self.line()
        for bad in [b'not json', b'{"op":"other"}', b'{"op":"send","id":1,"pdu":"zz"}', b'{"op":"send","id":1,"pdu":"0102"}']:
            self.client.sendall(bad + b'\n')
            self.assertEqual(self.line()['ev'], 'error')
        self.client.sendall(json.dumps({'op': 'send', 'id': 9, 'pdu': PDU.hex()}).encode() + b'\n')
        got = [self.line(), self.line()]
        self.assertIn({'ev': 'sent', 'id': 9, 'ok': True}, got)

    def test_an_adapter_failure_while_sending_exits_for_a_restart(self):
        self.line()
        exits = []
        self.radio.fatal = lambda why: exits.append(why)
        real_send = self.radio.send

        def failing_send(pdu):
            self.radio.send = real_send
            raise OSError(100, 'Network is down')  # what the HCI socket raises when the adapter goes down

        self.radio.send = failing_send
        self.client.sendall(json.dumps({'op': 'send', 'id': 3, 'pdu': PDU.hex()}).encode() + b'\n')
        self.assertEqual(self.line(), {'ev': 'sent', 'id': 3, 'ok': False, 'error': 'the Bluetooth adapter failed'})
        # The reply goes out first (in real life the exit ends the process), so wait for the exit.
        for _ in range(50):
            if exits:
                break
            time.sleep(0.02)
        self.assertEqual(len(exits), 1, 'the helper exits so systemd restarts it')
        self.client.sendall(json.dumps({'op': 'send', 'id': 4, 'pdu': PDU.hex()}).encode() + b'\n')
        got = [self.line(), self.line()]
        self.assertIn({'ev': 'sent', 'id': 4, 'ok': True}, got, 'and the sender thread is still alive')

    def test_an_adapter_reset_by_another_program_exits_for_a_restart(self):
        self.line()
        exits = []
        self.radio.fatal = lambda why: exits.append(why)
        # A Command Complete for HCI_Reset (0x0C03), as when another program resets the adapter.
        self.controller.sock.send(bytes([r.PKT_EVENT, r.EV_COMMAND_COMPLETE, 4, 1, 0x03, 0x0C, 0]))
        for _ in range(50):
            if exits:
                break
            time.sleep(0.02)
        self.assertEqual(exits, ['the Bluetooth adapter was reset'])

    def test_a_settings_reapply_never_cuts_a_send_short(self):
        self.radio.advertise_s = 0.3
        self.controller.commands.clear()
        sending = threading.Thread(target=self.radio.send, args=(PDU,))
        sending.start()
        time.sleep(0.05)  # inside the advertising window
        self.radio.start_scanning()
        sending.join()
        ops = [(op, params[:1]) for op, params in self.controller.commands]
        enable, disable = (r.le_opcode(r.OCF_SET_ADV_ENABLE), b'\x01'), (r.le_opcode(r.OCF_SET_ADV_ENABLE), b'\x00')
        first_disable = ops.index(disable)
        self.assertLess(ops.index(enable), first_disable)
        self.assertLess(first_disable, ops.index((r.le_opcode(r.OCF_SET_SCAN_ENABLE), b'\x00')), 'the send finished before the re-setup began')

    def test_socket_is_owner_and_group_only(self):
        self.assertEqual(os.stat(self.path).st_mode & 0o777, 0o660)


class AdapterTest(unittest.TestCase):
    """Which adapter the service uses: by kind, since the numbers can swap between boots."""

    def fake_sys(self, layout):
        # /sys/class/bluetooth/hciN is a link into the device tree; a USB adapter's path has /usb in it.
        root = tempfile.mkdtemp()
        cls = os.path.join(root, 'class')
        os.makedirs(cls)
        for name, where in layout.items():
            target = os.path.join(root, 'devices', where, 'bluetooth', name)
            os.makedirs(target)
            os.symlink(target, os.path.join(cls, name))
        return cls

    def test_finds_adapters_and_their_kind(self):
        cls = self.fake_sys({'hci0': 'platform/usb1/1-1/1-1.3', 'hci1': 'platform/soc/serial0/serial0-0', 'hci10': 'x/usb2/2-1'})
        os.makedirs(os.path.join(cls, 'not-an-adapter'))
        self.assertEqual(r.adapters(cls), [(0, True), (1, False), (10, True)])
        self.assertEqual(r.adapters(os.path.join(cls, 'missing')), [])

    def test_builtin_is_the_one_not_on_usb_whatever_its_number(self):
        self.assertEqual(r.choose_adapter('builtin', [(0, True), (1, False)]), (1, None, None))
        self.assertEqual(r.choose_adapter('builtin', [(0, False), (1, True)]), (0, None, None))
        # Its own radio isn't attached: the USB one meanwhile, with a note, and a wait for the built-in one
        # (a PC whose own Bluetooth is on USB is this case too: the wait just never ends).
        index, note, waiting = r.choose_adapter('builtin', [(0, True)])
        self.assertEqual((index, waiting), (0, 'builtin'))
        self.assertIn('no built-in', note)
        self.assertEqual(r.choose_adapter('builtin', [])[0::2], (0, 'builtin'))

    def test_usb_is_the_usb_one_or_the_builtin_until_one_is_plugged_in(self):
        self.assertEqual(r.choose_adapter('usb', [(0, True), (1, False)]), (0, None, None))
        self.assertEqual(r.choose_adapter('USB', [(0, False), (1, True)]), (1, None, None))
        index, note, waiting = r.choose_adapter('usb', [(0, False)])
        self.assertEqual((index, waiting), (0, 'usb'))
        self.assertIn('no USB', note)

    def test_a_number_is_used_as_given(self):
        self.assertEqual(r.choose_adapter('hci1', []), (1, None, None))
        self.assertEqual(r.choose_adapter('2', [(0, False)]), (2, None, None))
        self.assertEqual(r.choose_adapter(0, [(0, False)]), (0, None, None))
        with self.assertRaises(ValueError):
            r.choose_adapter('bluetooth', [])

    def test_waiting_restarts_once_an_adapter_of_that_kind_appears(self):
        seen = iter([[(0, False)], [(0, False), (1, True)]])
        logs = []
        done = r.wait_for('usb', logs.append, every=0, found=lambda: next(seen), stop=lambda: 'restarted')
        self.assertEqual(done, 'restarted')
        self.assertEqual(len(logs), 1)
        seen = iter([[(0, True)], [(0, True)], [(0, True), (1, False)]])
        logs = []
        self.assertEqual(r.wait_for('builtin', logs.append, every=0, found=lambda: next(seen), stop=lambda: 'restarted'), 'restarted')
        self.assertIn('built-in', logs[0])



class Watchdog(unittest.TestCase):
    """A hung adapter (every command unanswered) makes the helper exit, asking for a re-plug."""

    def radio_with_dead_controller(self):
        hci, controller = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)  # nobody answers
        radio = r.Radio(hci, lambda text: None, interval_ms=30, advertise_ms=20)
        threading.Thread(target=radio.reader, daemon=True).start()
        hci.settimeout(0.2)
        self.exits = []
        radio.fatal = lambda why, replug=False: self.exits.append((why, replug))
        return radio, controller

    def test_exit_status_names_the_adapter_to_replug(self):
        self.assertEqual(r.exit_status(1, True), 11)
        self.assertEqual(r.exit_status(0, True), 10)
        self.assertEqual(r.exit_status(9, True), 19)
        self.assertEqual(r.exit_status(1, False), 3)
        self.assertEqual(r.exit_status(None, True), 3, 'a built-in adapter is only restarted')
        self.assertEqual(r.exit_status(10, True), 3)

    def test_five_unanswered_commands_in_a_row_ask_for_a_replug(self):
        radio, controller = self.radio_with_dead_controller()
        for _ in range(4):
            self.assertIsNone(radio.command(r.OCF_SET_ADV_DATA, b'\x00', timeout=0.05))
        self.assertEqual(self.exits, [])
        radio.command(r.OCF_SET_ADV_DATA, b'\x00', timeout=0.05)
        self.assertEqual(len(self.exits), 1)
        self.assertTrue(self.exits[0][1], 'asks for a re-plug')
        self.assertIn('5 commands in a row', self.exits[0][0])
        controller.close()

    def test_an_answer_in_between_starts_the_count_again(self):
        hci, controller = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        mode = {'answer': False}

        def controller_loop():
            while True:
                try:
                    p = controller.recv(300)
                except OSError:
                    return
                if not p:
                    return
                if mode['answer'] and p[0] == r.PKT_COMMAND:
                    opcode = struct.unpack('<H', p[1:3])[0]
                    controller.send(bytes([r.PKT_EVENT, r.EV_COMMAND_COMPLETE, 4, 1]) + struct.pack('<H', opcode) + b'\x00')

        threading.Thread(target=controller_loop, daemon=True).start()
        hci.settimeout(0.2)
        radio = r.Radio(hci, lambda text: None)
        threading.Thread(target=radio.reader, daemon=True).start()
        exits = []
        radio.fatal = lambda why, replug=False: exits.append(why)
        for _ in range(4):
            radio.command(r.OCF_SET_ADV_DATA, b'\x00', timeout=0.05)
        mode['answer'] = True
        self.assertEqual(radio.command(r.OCF_SET_ADV_DATA, b'\x00', timeout=1), 0)
        mode['answer'] = False
        for _ in range(4):
            radio.command(r.OCF_SET_ADV_DATA, b'\x00', timeout=0.05)
        self.assertEqual(exits, [])
        radio.command(r.OCF_SET_ADV_DATA, b'\x00', timeout=0.05)
        self.assertEqual(len(exits), 1)

    def test_a_refusal_is_an_answer_not_silence(self):
        hci, controller = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        fake = r.FakeController(controller)
        fake.start()
        hci.settimeout(0.2)
        radio = r.Radio(hci, lambda text: None)
        threading.Thread(target=radio.reader, daemon=True).start()
        exits = []
        radio.fatal = lambda why, replug=False: exits.append(why)
        for _ in range(20):
            self.assertEqual(radio.command(r.OCF_SET_ADV_DATA, b'\x00'), 0)
        self.assertEqual(exits, [])
        self.assertEqual(radio.silent, 0)


class ReplugScript(unittest.TestCase):
    """tools/replug-usb-bluetooth.sh, with a fake /sys: what it toggles, and what it leaves alone."""

    script = os.path.join(os.path.dirname(__file__), '..', '..', 'tools', 'replug-usb-bluetooth.sh')

    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.cls = os.path.join(self.root, 'class')
        os.makedirs(self.cls)
        self.stamp = os.path.join(self.root, 'stamp')

    def adapter(self, name, where, with_device=True):
        """hciN linked into a device tree; the USB device (where's last-but-one folder) has the files."""
        iface = os.path.join(self.root, 'devices', where)
        target = os.path.join(iface, 'bluetooth', name)
        os.makedirs(target)
        os.symlink(target, os.path.join(self.cls, name))
        usbdev = os.path.dirname(iface)
        if with_device:
            with open(os.path.join(iface, 'authorized'), 'w') as f:  # an interface has one too, but no idVendor
                f.write('1\n')
            for name, text in (('authorized', '1\n'), ('idVendor', '0a12\n')):
                with open(os.path.join(usbdev, name), 'w') as f:
                    f.write(text)
        return usbdev

    def authorized(self, usbdev):
        with open(os.path.join(usbdev, 'authorized')) as f:
            return f.read().strip()

    def run_script(self, status):
        import subprocess
        env = dict(os.environ, BRILLIANT_SYS_BLUETOOTH=self.cls, BRILLIANT_REPLUG_HISTORY=self.stamp)
        env.pop('EXIT_STATUS', None)
        if status is not None:
            env['EXIT_STATUS'] = str(status)
        return subprocess.run(['sh', self.script], env=env, capture_output=True, text=True, timeout=20)

    def test_replugs_the_usb_adapter_the_status_names(self):
        usbdev = self.adapter('hci2', 'platform/usb1/1-1/1-1.3/1-1.3:1.0')
        out = self.run_script(12)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(self.authorized(usbdev), '1', 'switched off, then on again')
        self.assertIn('re-plugging the USB Bluetooth adapter hci2', out.stdout)
        self.assertTrue(os.path.exists(self.stamp))
        self.assertEqual(self.authorized(os.path.join(usbdev, '1-1.3:1.0')), '1', 'the interface is left as it was')

    def test_the_two_writes_are_0_then_1(self):
        usbdev = self.adapter('hci1', 'platform/usb1/1-1/1-1.3/1-1.3:1.0')
        authorized = os.path.join(usbdev, 'authorized')
        os.remove(authorized)
        os.mkfifo(authorized)  # a pipe shows the writes in order
        import subprocess
        env = dict(os.environ, BRILLIANT_SYS_BLUETOOTH=self.cls, BRILLIANT_REPLUG_HISTORY=self.stamp, EXIT_STATUS='11')
        proc = subprocess.Popen(['sh', self.script], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        seen = []

        def read_two():
            for _ in range(2):
                with open(authorized) as f:
                    seen.append(f.read().strip())

        reader = threading.Thread(target=read_two, daemon=True)
        reader.start()
        reader.join(15)
        proc.kill()
        proc.wait(timeout=20)
        proc.stdout.close()
        proc.stderr.close()
        self.assertEqual(seen, ['0', '1'])

    def test_does_nothing_unless_the_status_asks(self):
        usbdev = self.adapter('hci2', 'platform/usb1/1-1/1-1.3/1-1.3:1.0')
        for status in (None, '', 0, 1, 3, 9, 20, 100, 'TERM', '1x', '1 '):
            out = self.run_script(status)
            self.assertEqual(out.returncode, 0)
            self.assertEqual(out.stdout, '', 'status %r' % (status,))
        self.assertFalse(os.path.exists(self.stamp))
        self.assertEqual(self.authorized(usbdev), '1')

    def test_leaves_a_built_in_adapter_and_a_missing_one_alone(self):
        self.adapter('hci0', 'platform/soc/serial0/serial0-0', with_device=False)
        self.assertEqual(self.run_script(10).stdout, '', 'a built-in adapter is only restarted')
        self.assertEqual(self.run_script(15).stdout, '', 'no such adapter')
        self.assertFalse(os.path.exists(self.stamp))

    def test_never_twice_in_a_minute(self):
        self.adapter('hci1', 'platform/usb1/1-1/1-1.3/1-1.3:1.0')
        self.assertIn('re-plugging', self.run_script(11).stdout)
        again = self.run_script(11)
        self.assertNotIn('re-plugging', again.stdout)
        self.assertIn('not again', again.stdout)

    def test_not_more_than_five_in_ten_minutes(self):
        self.adapter('hci1', 'platform/usb1/1-1/1-1.3/1-1.3:1.0')
        now = int(time.time())
        with open(self.stamp, 'w') as f:
            f.write(''.join('%d\n' % (now - 100 - 60 * i) for i in reversed(range(5))))
        self.assertIn('not again', self.run_script(11).stdout)
        with open(self.stamp, 'w') as f:
            f.write(''.join('%d\n' % (now - 100 - 60 * i) for i in reversed(range(4))))
        self.assertIn('re-plugging', self.run_script(11).stdout)

    def test_a_clock_that_jumped_does_not_block_it(self):
        self.adapter('hci1', 'platform/usb1/1-1/1-1.3/1-1.3:1.0')
        with open(self.stamp, 'w') as f:
            f.write('%d\n' % (int(time.time()) + 100000))
        self.assertIn('re-plugging', self.run_script(11).stdout)
