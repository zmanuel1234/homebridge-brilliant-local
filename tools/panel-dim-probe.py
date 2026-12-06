# Looks for the dim range (lowest and highest dim level) on a panel, for homebridge-brilliant-local:
# for the panel's own wired lights and, to compare, for the lights of the mesh switches ("ble_mesh").
# Runs once on the panel over SSH with the panel's own Python. READ ONLY: it only asks the message
# bus for what is there and never sets anything. It prints every setting whose name has to do with
# dimming or brightness (dim, min, max, intens, level, bright, range, floor, ceil, low, high), by entry,
# with whether it can be changed from outside. Names that look like keys or passwords are left out, and
# ids are shortened to their last four characters.
import asyncio, os, re, secrets, sys

SECRET_NAME = re.compile(r'key|token|secret|pass|wifi|ssid|credential|cert|auth|psk|iv_index|network|net_|'
                         r'(^|_)(ip|mac|serial|email|phone|uuid|salt|nonce|pin|user|home|house|lat|lon|zip|address|jwt|bearer|private)(_|$)', re.I)
WANTED = re.compile(r'dim|min|max|intens|level|bright|range|floor|ceil|low|high', re.I)
LONG_ID = re.compile(r'[0-9a-fA-F]{24,}')


def short(pid):
    return LONG_ID.sub(lambda m: '...' + m.group(0)[-4:], str(pid))[:64]


def show(shown, device, out):
    peripherals = getattr(device, 'peripherals', None) or {}
    found = 0
    out.append('== %s: %d entries' % (shown, len(peripherals)))
    for pid in sorted(peripherals, key=str)[:200]:
        p = peripherals[pid]
        variables = getattr(p, 'variables', None) or {}
        name = getattr(variables.get('display_name'), 'value', '')
        rows = []
        for k in sorted(variables, key=str)[:300]:
            k = str(k)
            if SECRET_NAME.search(k) or not WANTED.search(k):
                continue
            v = variables[k]
            rows.append('   %s = %s  [%s]' % (k[:60], str(getattr(v, 'value', v))[:40], 'CAN BE CHANGED' if getattr(v, 'externally_settable', False) else 'read only'))
        if not rows:
            continue
        found += 1
        out.append('-- %s  "%s"  (type %s)' % (short(pid), str(name)[:60], getattr(p, 'peripheral_type', '?')))
        out.extend(rows)
    out.append('   (%d entries here have dimming or brightness settings)' % found)


async def main():
    import lib.protocol.message_bus_peer_service as mbps
    from lib.protocol.processor import SinglePeerProcessor
    from lib.message_bus_api.observer_interface import RPCObserver

    class Obs(RPCObserver):
        async def handle_notification(self, notification):
            pass

    loop = asyncio.get_running_loop()
    obs = Obs(loop)
    proc = SinglePeerProcessor(socket_path='/var/run/brilliant/server_socket', my_name='bl-dim-' + secrets.token_hex(4),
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
    for device_id, shown in ((own, "the panel's own device (its wired lights)"), ('ble_mesh', 'ble_mesh (the mesh switches)')):
        try:
            show(shown, await asyncio.wait_for(obs.get_device(device_id), 10), out)
        except Exception as e:
            out.append('== %s: not read (%s)' % (shown, type(e).__name__))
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
