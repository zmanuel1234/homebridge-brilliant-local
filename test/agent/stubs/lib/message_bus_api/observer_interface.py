import asyncio
from types import SimpleNamespace as NS


def var(value):
    return NS(value=value, externally_settable=True)


def periph(ptype, status=1, **variables):
    return NS(peripheral_type=ptype, status=status, variables={k: var(v) for k, v in variables.items()})


def full_device():
    return NS(id='own-device', peripherals={
        'device_config_peripheral': periph(0, device_name='Family Room Control', display_name='device_config_peripheral'),
        'faceplate_peripheral': periph(5, movement_detected='0'),
        'gangbox_peripheral_0': periph(27, display_name='Light 0', on='0', intensity='1000', max_intensity_value='1000', dimmable='1'),
        'gangbox_peripheral_1': periph(27, display_name='Light 1', on='1', intensity='500', max_intensity_value='1000', dimmable='1'),
    })


class State:
    def __init__(self):
        self.device = full_device()
        self.subscriptions = 0
        self.writes = []
        self.write_delay = 0.0
        self.in_flight = 0
        self.max_in_flight = 0


STATE = State()


class RPCObserver:
    def __init__(self, loop):
        self.loop = loop

    async def start(self, processor, virtual_device_id=None):
        self.processor = processor

    def get_owning_device_id(self):
        return 'own-device'

    async def get_device(self, device_id):
        if device_id == 'ble_mesh':
            # tools/extract-mesh.py's tests: the mesh switches' names, from the environment.
            import json, os
            names = json.loads(os.environ.get('BRILLIANT_STUB_BLE_MESH', '{}'))
            peripherals = {i: periph(27, display_name=n) for i, n in names.items()}
            # Its switch settings, as on a real panel: switch id -> the lights its motion controls
            # (a "light_config:ble_mesh:<light id>" variable each)
            for i, lights in json.loads(os.environ.get('BRILLIANT_STUB_SWITCH_CONFIG', '{}')).items():
                switch_names = json.loads(os.environ.get('BRILLIANT_STUB_SWITCH_NAMES', '{}'))
                p = periph(0, display_name=switch_names.get(i, names.get(i, '')))
                p.variables.update({'light_config:ble_mesh:' + l: var('{}') for l in lights})
                peripherals['switch_config:' + i] = p
            return NS(id='ble_mesh', peripherals=peripherals)
        return STATE.device

    async def subscribe(self, request, callback_func=None, forward_to_message_bus=True):
        STATE.subscriptions += 1

    async def request_set_variables_in_peripheral(self, peripheral_id, variable_dict, device_id=None, last_set_timestamps=None):
        STATE.in_flight += 1
        STATE.max_in_flight = max(STATE.max_in_flight, STATE.in_flight)
        try:
            await asyncio.sleep(STATE.write_delay)
            STATE.writes.append((peripheral_id, dict(variable_dict), device_id))
            return 'SetVariableResponse()'
        finally:
            STATE.in_flight -= 1
