"""Tests for agent/brilliant_local_agent.py, run by test/panel-agent.test.ts (npm test).
Python 3.9 or later:  python3 -m unittest discover -s test/agent"""
import asyncio
import hashlib
import hmac
import json
import os
import sys
import unittest
from types import SimpleNamespace as NS

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'agent'))
import brilliant_local_agent as a  # noqa: E402

TOKEN = bytes.fromhex('11' * 32)


def var(value, settable=False):
    return NS(value=value, externally_settable=settable)


def periph(ptype, status=1, **variables):
    return NS(peripheral_type=ptype, status=status, variables={k: var(v) for k, v in variables.items()})


# A device shaped like the probe of the owner's panel 1 (firmware v26.11.18.1), plus an always-on circuit.
DEVICE = NS(id='own', peripherals={
    'faceplate_peripheral': periph(5, movement_detected='0'),
    'gangbox_peripheral_0': periph(27, display_name='Dining Wall Light', on='0', intensity='1000', max_intensity_value='1000', dimmable='1'),
    'gangbox_peripheral_1': periph(27, status=2, display_name='Dining Room Light', on='1', intensity='420', max_intensity_value='1000', dimmable='1'),
    'gangbox_peripheral_2': periph(46, display_name='Porch Outlet', power='52'),
    'gangbox_config_peripheral': periph(42, expected_total_gang_count='3'),
    'hardware_peripheral': periph(22, cpu_temperature='61'),
})


class Snapshot(unittest.TestCase):
    def test_loads_and_motion_from_a_device(self):
        s = a.snapshot_from_device(DEVICE)
        self.assertEqual(s['motion'], False)
        self.assertEqual([x['id'] for x in s['loads']], ['gangbox_peripheral_0', 'gangbox_peripheral_1', 'gangbox_peripheral_2'])
        self.assertEqual(s['loads'][0], {'id': 'gangbox_peripheral_0', 'name': 'Dining Wall Light', 'kind': 'light', 'on': False,
                                         'level': 1000, 'max': 1000, 'dimmable': True, 'online': True})
        self.assertEqual((s['loads'][1]['on'], s['loads'][1]['level'], s['loads'][1]['online']), (True, 420, False))
        self.assertEqual((s['loads'][2]['kind'], s['loads'][2]['on'], s['loads'][2]['level']), ('always_on', None, None))


class Rules(unittest.TestCase):
    snap = a.snapshot_from_device(DEVICE)

    def test_only_on_and_intensity_on_own_lights(self):
        self.assertEqual(a.check_set(self.snap, 'gangbox_peripheral_0', on=True), ({'on': '1'}, None))
        self.assertEqual(a.check_set(self.snap, 'gangbox_peripheral_0', level=600), ({'intensity': '600'}, None))
        self.assertEqual(a.check_set(self.snap, 'gangbox_peripheral_0', on=False, level=5), ({'on': '0', 'intensity': '5'}, None))

    def test_everything_else_is_refused(self):
        for load, kw in [('gangbox_peripheral_2', {'on': True}),        # always-on circuit
                         ('hardware_peripheral', {'on': True}),        # not a load
                         ('gangbox_config_peripheral', {'on': True}),
                         ('gangbox_peripheral_9', {'on': True}),       # doesn't exist
                         ('gangbox_peripheral_0', {}),                 # nothing to set
                         ('gangbox_peripheral_0', {'on': 1}),          # not a boolean
                         ('gangbox_peripheral_0', {'level': 0}),       # off is "on": false
                         ('gangbox_peripheral_0', {'level': 1001}),
                         ('gangbox_peripheral_0', {'level': True}),
                         ('gangbox_peripheral_0', {'level': '500'})]:
            values, error = a.check_set(self.snap, load, **kw)
            self.assertIsNone(values, (load, kw))
            self.assertTrue(error)


def m(key, text):
    return hmac.new(key, text.encode(), hashlib.sha256).hexdigest()


class Client:
    """A minimal plugin side, written from the protocol description, for the end-to-end tests."""

    def __init__(self, reader, writer):
        self.r, self.w, self.key, self.out_n, self.in_n = reader, writer, None, 0, 0

    async def raw(self):
        return json.loads(await asyncio.wait_for(self.r.readline(), 3))

    def send_raw(self, obj):
        self.w.write((json.dumps(obj) + '\n').encode())

    async def login(self, token=TOKEN):
        hello = await self.raw()
        nc = '22' * 16
        self.send_raw({'nonce': nc, 'auth': m(token, 'client|%s|%s' % (hello['nonce'], nc))})
        reply = await self.raw()
        if 'error' in reply:
            return reply
        assert hmac.compare_digest(reply['auth'], m(token, 'server|%s|%s' % (nc, hello['nonce'])))
        self.key = hmac.new(token, ('session|%s|%s' % (hello['nonce'], nc)).encode(), hashlib.sha256).digest()
        return reply

    def send(self, body, n=None, key=None):
        self.out_n = n or self.out_n + 1
        b = json.dumps(body)
        self.send_raw({'n': self.out_n, 'b': b, 'mac': m(key or self.key, 'p|%d|%s' % (self.out_n, b))})

    async def recv(self):
        msg = await self.raw()
        assert hmac.compare_digest(msg['mac'], m(self.key, 'a|%d|%s' % (msg['n'], msg['b'])))
        assert msg['n'] == self.in_n + 1
        self.in_n = msg['n']
        return json.loads(msg['b'])


class EndToEnd(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.bus = a.FakeBus()
        self.agent = a.Agent(self.bus, TOKEN, fake=True)
        self.server = await asyncio.start_server(self.agent.handle, '127.0.0.1', 0)
        self.port = self.server.sockets[0].getsockname()[1]
        self.writers = []

    async def asyncTearDown(self):
        for w in self.writers:
            w.close()
        self.server.close()
        await self.server.wait_closed()

    async def connect(self):
        r, w = await asyncio.open_connection('127.0.0.1', self.port)
        self.writers.append(w)
        return Client(r, w)

    async def test_login_state_and_commands(self):
        c = await self.connect()
        await c.login()
        state = await c.recv()
        self.assertEqual(state['ev'], 'state')
        self.assertEqual(len(state['loads']), 3)
        c.send({'op': 'set', 'id': 1, 'load': 'gangbox_peripheral_0', 'on': True, 'level': 700})
        got = [await c.recv(), await c.recv()]
        self.assertIn({'ev': 'result', 'id': 1, 'ok': True}, got)
        pushed = next(x for x in got if x['ev'] == 'state')
        self.assertEqual((pushed['loads'][0]['on'], pushed['loads'][0]['level']), (True, 700))
        self.assertEqual(self.bus.writes, [('gangbox_peripheral_0', {'on': '1', 'intensity': '700'})])
        c.send({'op': 'set', 'id': 2, 'load': 'gangbox_peripheral_2', 'on': True})
        self.assertEqual(await c.recv(), {'ev': 'result', 'id': 2, 'ok': False, 'error': 'not a switchable light'})
        self.assertEqual(len(self.bus.writes), 1, 'nothing written for a refused request')

    async def test_wrong_token_is_refused_and_learns_nothing(self):
        c = await self.connect()
        reply = await c.login(token=bytes.fromhex('33' * 32))
        self.assertEqual(reply, {'error': 'auth'})
        self.assertEqual(await c.r.read(), b'', 'then the connection is closed')

    async def test_forged_replayed_or_reordered_messages_end_the_connection(self):
        for attack in ('forged', 'replayed', 'skipped'):
            c = await self.connect()
            await c.login()
            await c.recv()
            if attack == 'forged':
                c.send({'op': 'set', 'id': 1, 'load': 'gangbox_peripheral_0', 'on': True}, key=b'x' * 32)
            elif attack == 'replayed':
                c.send({'op': 'ping'})
                self.assertEqual(await c.recv(), {'ev': 'pong'})
                c.send({'op': 'ping'}, n=1)
            else:
                c.send({'op': 'ping'}, n=5)
            self.assertEqual(await asyncio.wait_for(c.r.read(), 3), b'', attack)
        self.assertEqual(self.bus.writes, [])

    async def test_changes_at_the_panel_reach_every_plugin(self):
        c1, c2 = await self.connect(), await self.connect()
        for c in (c1, c2):
            await c.login()
            await c.recv()
        self.bus.external({'load': 'gangbox_peripheral_1', 'on': False})
        for c in (c1, c2):
            s = await c.recv()
            self.assertEqual(s['loads'][1]['on'], False)
        self.bus.external({'motion': True})
        self.assertEqual((await c1.recv())['motion'], True)

    async def test_fake_hook_only_exists_with_the_fake_bus(self):
        real_agent = a.Agent(self.bus, TOKEN, fake=False)
        server = await asyncio.start_server(real_agent.handle, '127.0.0.1', 0)
        r, w = await asyncio.open_connection('127.0.0.1', server.sockets[0].getsockname()[1])
        c = Client(r, w)
        await c.login()
        await c.recv()
        c.send({'op': 'fake', 'change': {'motion': True}})
        self.assertEqual(await c.recv(), {'ev': 'error', 'message': 'unknown request'})
        w.close()
        server.close()
        await server.wait_closed()


class Token(unittest.TestCase):
    def test_token_file(self):
        import tempfile
        d = tempfile.mkdtemp()
        p = os.path.join(d, 'token')
        with open(p, 'w') as f:
            f.write('ab' * 32 + '\n')
        os.chmod(p, 0o600)
        self.assertEqual(a.read_token(p), bytes.fromhex('ab' * 32))
        with open(p, 'w') as f:
            f.write('short')
        with self.assertRaises(ValueError):
            a.read_token(p)


if __name__ == '__main__':
    unittest.main()
