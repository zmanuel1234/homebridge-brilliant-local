#!/usr/bin/env python3
"""Panel agent for homebridge-brilliant-local (experimental).

Runs on a Brilliant control panel and lets the plugin switch and dim that panel's own wired
lights over the local network, with no cloud. It talks to the panel's internal message bus the
way Brilliant's own services do (the connection recipe brilliant-mqtt verified, and the
author's read-only probe confirmed on firmware v26.11.18.1), and to the plugin over TCP.

Safety: it only ever sets "on" and "intensity" on this panel's own LIGHT loads
(gangbox_peripheral_N). Every other peripheral and variable is refused.

Security: the plugin and the agent share a secret token (64 hex characters, in the token file).
It never crosses the network: each connection starts with a challenge-response in both
directions, then every message carries an HMAC-SHA256 under a per-connection key and a
sequence number, so nothing can be forged, replayed or injected.

Python 3.9 or later (the panel has 3.10), standard library plus the panel's own libraries.
--fake-bus replaces the panel's bus with a simulated one, for tests.
"""
import argparse
import asyncio
import hashlib
import hmac
import json
import logging
import os
import secrets
import sys
import time

VERSION = 1
LIGHT, ALWAYS_ON, MOTION_SENSOR = 27, 46, 5
ONLINE = 1
POLL_S = 2.0
WRITE_TIMEOUT_S = 5.0
STALE_PUSH_S = 180.0  # the bus pushes the whole home's changes; silence this long = dead stream
MAX_CLIENTS = 4
MAX_LINE = 64 * 1024

log = logging.getLogger('brilliant-local-agent')


# ---------------------------------------------------------------- state

def load_from_peripheral(pid, p):
    """A load's state from a bus Peripheral, or None if it isn't one of this panel's loads."""
    if not pid.startswith('gangbox_peripheral_') or p.peripheral_type not in (LIGHT, ALWAYS_ON):
        return None
    v = p.variables or {}

    def val(name):
        x = v.get(name)
        return None if x is None else x.value

    def num(name, default=None):
        try:
            return int(float(val(name)))
        except (TypeError, ValueError):
            return default

    kind = 'light' if p.peripheral_type == LIGHT else 'always_on'
    on = val('on')
    return {
        'id': pid,
        'name': val('display_name') or pid,
        'kind': kind,
        'on': None if on is None else on == '1',
        'level': num('intensity'),
        'max': num('max_intensity_value', 1000) or 1000,
        'dimmable': val('dimmable') == '1',
        'online': p.status == ONLINE,
    }


def snapshot_from_device(device):
    loads = []
    motion = None
    for pid, p in sorted((device.peripherals or {}).items()):
        load = load_from_peripheral(pid, p)
        if load:
            loads.append(load)
        elif pid == 'faceplate_peripheral' and p.peripheral_type == MOTION_SENSOR:
            m = (p.variables or {}).get('movement_detected')
            motion = None if m is None else m.value == '1'
    return {'loads': loads, 'motion': motion}


def check_set(snapshot, load_id, on=None, level=None):
    """The bus variables to set for a request, or an error message. Only "on" and "intensity",
    only on this panel's own LIGHT loads."""
    load = next((x for x in snapshot['loads'] if x['id'] == load_id), None)
    if load is None:
        return None, 'no such load'
    if load['kind'] != 'light':
        return None, 'not a switchable light'
    values = {}
    if on is not None:
        if not isinstance(on, bool):
            return None, 'on must be true or false'
        values['on'] = '1' if on else '0'
    if level is not None:
        if not isinstance(level, int) or isinstance(level, bool) or not 1 <= level <= load['max']:
            return None, 'level must be 1 to %d' % load['max']
        if not load['dimmable']:
            return None, 'not dimmable'
        values['intensity'] = str(level)
    if not values:
        return None, 'nothing to set'
    return values, None


# ---------------------------------------------------------------- buses

class RealBus:
    """The panel's message bus (lib.* and thrift_types are the panel's own libraries)."""

    def __init__(self):
        self.on_change = lambda snapshot: None
        self.snapshot = {'loads': [], 'motion': None}
        self.panel = ''
        self.connected = False
        self.last_push = time.monotonic()
        self.write_timeouts = 0
        self._obs = None
        self._proc = None
        self._own = None

    async def start(self):
        import lib.protocol.message_bus_peer_service as mbps
        from lib.message_bus_api.observer_interface import RPCObserver
        from lib.protocol.processor import SinglePeerProcessor
        from thrift_types.message_bus.ttypes import SubscriptionRequest

        bus = self

        class Observer(RPCObserver):
            async def handle_notification(self, notification):
                # Must be a coroutine, named exactly "notification", and must never raise.
                try:
                    bus.last_push = time.monotonic()
                    device = getattr(notification, 'updated_device', None)
                    if device is not None and getattr(device, 'id', None) == bus._own:
                        bus._update(snapshot_from_device(device))
                except Exception:
                    log.exception('push handling failed')

        loop = asyncio.get_running_loop()
        self._obs = Observer(loop)
        self._proc = SinglePeerProcessor(
            socket_path='/var/run/brilliant/server_socket',
            my_name='brilliant-local-' + secrets.token_hex(4),  # a fresh name per run: no "name in use" lockouts
            handler=mbps.PeripheralServer(self._obs),
            client_class=mbps.MessageBusClient,
            loop=loop,
        )
        await self._proc.start()
        for _ in range(40):
            if self._proc.is_connected():
                break
            await asyncio.sleep(0.25)
        if not self._proc.is_connected():
            raise RuntimeError('the message bus did not connect')
        await self._obs.start(self._proc, None)
        self._own = self._obs.get_owning_device_id()
        self.panel = hashlib.sha256(self._own.encode()).hexdigest()[:12]

        async def subscribe():
            await self._obs.subscribe(SubscriptionRequest(device_id=self._own))

        await subscribe()

        def reconnected(*args, **kwargs):
            loop.call_soon_threadsafe(lambda: asyncio.ensure_future(subscribe()))

        self._proc.add_reconnect_callback(reconnected)
        self.connected = True
        self.last_push = time.monotonic()
        await self.refresh()

    def _update(self, snapshot):
        if snapshot != self.snapshot:
            self.snapshot = snapshot
            self.on_change(snapshot)

    async def refresh(self):
        device = await asyncio.wait_for(self._obs.get_device(self._own), 5)
        self._update(snapshot_from_device(device))

    async def poll(self):
        while True:
            await asyncio.sleep(POLL_S)
            try:
                await self.refresh()
            except Exception as e:
                log.warning('reading the panel failed: %s', e)
            if time.monotonic() - self.last_push > STALE_PUSH_S:
                log.error('no bus notifications for %d s: restarting', STALE_PUSH_S)
                os._exit(3)

    async def set(self, load_id, values):
        # Never cancel the panel library's call (it may hold internal locks): wait for it with a
        # deadline, and let it finish on its own if it runs late.
        call = asyncio.ensure_future(self._obs.request_set_variables_in_peripheral(load_id, values, device_id=self._own))
        try:
            await asyncio.wait_for(asyncio.shield(call), WRITE_TIMEOUT_S)
            self.write_timeouts = 0
        except asyncio.TimeoutError:
            self.write_timeouts += 1
            if self.write_timeouts >= 3:
                log.error('three bus writes in a row timed out: restarting')
                os._exit(4)
            raise RuntimeError('the panel did not confirm in time')
        asyncio.ensure_future(self._refresh_soon())

    async def _refresh_soon(self):
        await asyncio.sleep(0.3)
        try:
            await self.refresh()
        except Exception:
            pass


class FakeBus:
    """A simulated panel for tests: two dimmable lights, one always-on circuit, a motion sensor."""

    def __init__(self):
        self.on_change = lambda snapshot: None
        self.panel = 'fa4e0000c0de'
        self.connected = True
        self.snapshot = {
            'loads': [
                {'id': 'gangbox_peripheral_0', 'name': 'Test Light', 'kind': 'light', 'on': False, 'level': 1000, 'max': 1000, 'dimmable': True, 'online': True},
                {'id': 'gangbox_peripheral_1', 'name': 'Test Lamp', 'kind': 'light', 'on': True, 'level': 600, 'max': 1000, 'dimmable': True, 'online': True},
                {'id': 'gangbox_peripheral_2', 'name': 'Test Outlet', 'kind': 'always_on', 'on': None, 'level': None, 'max': 1000, 'dimmable': False, 'online': True},
            ],
            'motion': False,
        }
        self.writes = []

    async def start(self):
        pass

    async def poll(self):
        while True:
            await asyncio.sleep(3600)

    async def set(self, load_id, values):
        self.writes.append((load_id, dict(values)))
        changed = json.loads(json.dumps(self.snapshot))
        for load in changed['loads']:
            if load['id'] == load_id:
                if 'on' in values:
                    load['on'] = values['on'] == '1'
                if 'intensity' in values:
                    load['level'] = int(values['intensity'])
        self.snapshot = changed
        self.on_change(changed)

    def external(self, change):
        """A change made at the panel itself (test hook)."""
        changed = json.loads(json.dumps(self.snapshot))
        if 'motion' in change:
            changed['motion'] = change['motion']
        for load in changed['loads']:
            if load['id'] == change.get('load'):
                for k in ('on', 'level', 'online'):
                    if k in change:
                        load[k] = change[k]
        self.snapshot = changed
        self.on_change(changed)


# ---------------------------------------------------------------- the plugin connection

def mac(key, text):
    return hmac.new(key, text.encode(), hashlib.sha256).hexdigest()


class Session:
    """One authenticated connection: challenge-response, then MAC'd, numbered messages."""

    def __init__(self, reader, writer, token, agent):
        self.reader = reader
        self.writer = writer
        self.token = token
        self.agent = agent
        self.key = None
        self.out_n = 0
        self.in_n = 0

    async def line(self, timeout=None):
        raw = await asyncio.wait_for(self.reader.readline(), timeout) if timeout else await self.reader.readline()
        if not raw:
            raise ConnectionError('closed')
        if len(raw) > MAX_LINE:
            raise ValueError('line too long')
        return json.loads(raw)

    def write_raw(self, obj):
        self.writer.write((json.dumps(obj, separators=(',', ':')) + '\n').encode())

    def send(self, body):
        self.out_n += 1
        b = json.dumps(body, separators=(',', ':'))
        self.write_raw({'n': self.out_n, 'b': b, 'mac': mac(self.key, 'a|%d|%s' % (self.out_n, b))})

    async def handshake(self):
        ns = secrets.token_hex(16)
        self.write_raw({'hello': 'brilliant-local-agent', 'version': VERSION, 'nonce': ns})
        await self.writer.drain()
        msg = await self.line(timeout=10)
        nc = msg.get('nonce')
        if not isinstance(nc, str) or len(nc) != 32 or not isinstance(msg.get('auth'), str):
            raise PermissionError('bad handshake')
        if not hmac.compare_digest(msg['auth'], mac(self.token, 'client|%s|%s' % (ns, nc))):
            await asyncio.sleep(1)  # slows down guessing
            self.write_raw({'error': 'auth'})
            raise PermissionError('wrong token')
        self.write_raw({'auth': mac(self.token, 'server|%s|%s' % (nc, ns))})
        self.key = hmac.new(self.token, ('session|%s|%s' % (ns, nc)).encode(), hashlib.sha256).digest()

    async def receive(self):
        msg = await self.line()
        n, b = msg.get('n'), msg.get('b')
        if not isinstance(n, int) or not isinstance(b, str) or not isinstance(msg.get('mac'), str):
            raise PermissionError('bad message')
        if not hmac.compare_digest(msg['mac'], mac(self.key, 'p|%d|%s' % (n, b))) or n != self.in_n + 1:
            raise PermissionError('message failed its check')
        self.in_n = n
        return json.loads(b)


class Agent:
    def __init__(self, bus, token, fake=False):
        self.bus = bus
        self.token = token
        self.fake = fake
        self.sessions = set()
        bus.on_change = self.changed

    def state_body(self):
        return {'ev': 'state', 'panel': self.bus.panel, 'loads': self.bus.snapshot['loads'], 'motion': self.bus.snapshot['motion']}

    def changed(self, snapshot):
        body = self.state_body()
        for s in list(self.sessions):
            try:
                s.send(body)
            except Exception:
                self.sessions.discard(s)

    async def handle(self, reader, writer):
        peer = writer.get_extra_info('peername')
        if len(self.sessions) >= MAX_CLIENTS:
            writer.close()
            return
        s = Session(reader, writer, self.token, self)
        try:
            await s.handshake()
            log.info('plugin connected from %s', peer[0] if peer else '?')
            self.sessions.add(s)
            s.send(self.state_body())
            await writer.drain()
            while True:
                body = await s.receive()
                await self.request(s, body)
                await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError, asyncio.TimeoutError):
            pass
        except (PermissionError, ValueError) as e:
            log.warning('dropped a connection from %s: %s', peer[0] if peer else '?', e)
        finally:
            self.sessions.discard(s)
            try:
                writer.close()
            except Exception:
                pass

    async def request(self, s, body):
        op = body.get('op') if isinstance(body, dict) else None
        if op == 'ping':
            s.send({'ev': 'pong'})
        elif op == 'set':
            req_id = body.get('id')
            values, error = check_set(self.bus.snapshot, body.get('load'), body.get('on'), body.get('level'))
            if error is None:
                try:
                    await self.bus.set(body['load'], values)
                except Exception as e:
                    error = str(e) or 'failed'
            s.send({'ev': 'result', 'id': req_id, 'ok': error is None, **({'error': error} if error else {})})
        elif op == 'fake' and self.fake:
            self.bus.external(body.get('change') or {})
        else:
            s.send({'ev': 'error', 'message': 'unknown request'})


def read_token(path):
    with open(path) as f:
        text = f.read().strip()
    if len(text) != 64 or any(c not in '0123456789abcdef' for c in text.lower()):
        raise ValueError('the token file must hold 64 hex characters')
    if os.stat(path).st_mode & 0o077:
        log.warning('the token file can be read by other users: chmod 600 %s', path)
    return bytes.fromhex(text)


async def run(args):
    token = read_token(args.token_file)
    bus = FakeBus() if args.fake_bus else RealBus()
    await bus.start()
    agent = Agent(bus, token, fake=args.fake_bus)
    server = await asyncio.start_server(agent.handle, args.host, args.port, limit=MAX_LINE)
    log.info('listening on port %d (%d loads)', args.port, len(bus.snapshot['loads']))
    async with server:
        await asyncio.gather(server.serve_forever(), bus.poll())


def main(argv=None):
    ap = argparse.ArgumentParser(description='Brilliant panel agent for homebridge-brilliant-local')
    ap.add_argument('--port', type=int, default=8765)
    ap.add_argument('--host', default='0.0.0.0')
    ap.add_argument('--token-file', default='/var/brilliant-local-agent/token')
    ap.add_argument('--fake-bus', action='store_true', help='a simulated panel, for tests')
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format='%(name)s: %(message)s', stream=sys.stderr)
    try:
        asyncio.run(run(args))
    except (OSError, ValueError, RuntimeError) as e:
        log.error('%s', e)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
