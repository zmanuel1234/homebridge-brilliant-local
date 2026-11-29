# Prints the panel's own name from the Brilliant app ("Living Room Control", say) as JSON on
# stdout, for homebridge-brilliant-local's setup. Runs once on the panel over SSH, with the
# panel's own Python; read-only: it asks the panel's message bus and changes nothing.
import asyncio, json, os, secrets, sys

async def main():
    import lib.protocol.message_bus_peer_service as mbps
    from lib.protocol.processor import SinglePeerProcessor
    from lib.message_bus_api.observer_interface import RPCObserver

    class Obs(RPCObserver):
        async def handle_notification(self, notification):
            pass

    loop = asyncio.get_running_loop()
    obs = Obs(loop)
    proc = SinglePeerProcessor(socket_path='/var/run/brilliant/server_socket', my_name='bl-name-' + secrets.token_hex(4),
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
    dev = await asyncio.wait_for(obs.get_device(own), 10)
    for pid in ('device_config_peripheral', 'art_config_peripheral'):
        p = (dev.peripherals or {}).get(pid)
        variables = (p.variables or {}) if p is not None else {}
        for key in ('device_name', 'display_name'):
            value = getattr(variables.get(key), 'value', None)
            if isinstance(value, str) and value.strip() and value.strip() != pid:
                return value.strip()
    return None

code = 0
try:
    print(json.dumps({'name': asyncio.run(asyncio.wait_for(main(), 20))}))
except Exception as e:
    print('could not read the panel\'s name: %s' % type(e).__name__, file=sys.stderr)
    code = 1
finally:
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code)   # the bus library may leave threads running
