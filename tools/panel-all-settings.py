# Lists everything the panel's message bus shows, for homebridge-brilliant-local: every device, every
# entry and every setting, with whether it can be changed from outside. Runs once on the panel over SSH
# with the panel's own Python. READ ONLY: it only asks the bus for what is there and never sets anything.
# Names that look like keys or passwords, and values that look like keys, addresses or ids, are left out.
import asyncio, os, re, secrets, sys

SECRET_NAME = re.compile(r'key|token|secret|pass|wifi|ssid|credential|cert|auth|psk|iv_index|network|net_|'
                         r'(^|_)(ip|mac|serial|email|phone|uuid|salt|nonce|pin|user|home|house|lat|lon|zip|address|jwt|bearer|private)(_|$)', re.I)
ODD_VALUE = re.compile(r'^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$|^\d{1,3}(\.\d{1,3}){3}$|^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-|^[0-9a-fA-F]{24,}$|^[A-Za-z0-9+/=_-]{32,}$')


def show(shown_id, device, out):
    peripherals = getattr(device, 'peripherals', None) or {}
    out.append('== device "%s": %d entries' % (shown_id, len(peripherals)))
    for pid in sorted(peripherals, key=str)[:200]:
        p = peripherals[pid]
        variables = getattr(p, 'variables', None) or {}
        out.append('-- %s (type %s) %d settings' % (str(pid)[:64], getattr(p, 'peripheral_type', '?'), len(variables)))
        for k in sorted(variables, key=str)[:200]:
            k = str(k)
            if SECRET_NAME.search(k):
                out.append('   %s = (left out)' % k[:60])
                continue
            v = variables[k]
            value = str(getattr(v, 'value', v))
            if ODD_VALUE.match(value):
                value = '(left out)'
            out.append('   %s = %s  [%s]' % (k[:60], value[:60], 'CAN BE CHANGED' if getattr(v, 'externally_settable', False) else 'read only'))


async def main():
    import lib.protocol.message_bus_peer_service as mbps
    from lib.protocol.processor import SinglePeerProcessor
    from lib.message_bus_api.observer_interface import RPCObserver

    class Obs(RPCObserver):
        async def handle_notification(self, notification):
            pass

    loop = asyncio.get_running_loop()
    obs = Obs(loop)
    proc = SinglePeerProcessor(socket_path='/var/run/brilliant/server_socket', my_name='bl-all-' + secrets.token_hex(4),
                               handler=mbps.PeripheralServer(obs), client_class=mbps.MessageBusClient, loop=loop)
    await proc.start()
    for _ in range(40):
        if proc.is_connected():
            break
        await asyncio.sleep(0.25)
    await obs.start(proc, None)
    own = obs.get_owning_device_id()
    if asyncio.iscoroutine(own):
        own = await own
    out = []
    for device_id, shown in ((own, 'own'), ('ble_mesh', 'ble_mesh'), ('mesh', 'mesh')):  # the panel's own id is not printed
        try:
            show(shown, await asyncio.wait_for(obs.get_device(device_id), 10), out)
        except Exception as e:
            out.append('== device "%s": not read (%s)' % (shown, type(e).__name__))
    print('\n'.join(out))


code = 0
try:
    asyncio.run(asyncio.wait_for(main(), 40))
except Exception as e:
    print('could not read the panel: %s' % type(e).__name__, file=sys.stderr)
    code = 1
finally:
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code)   # the bus library may leave threads running
