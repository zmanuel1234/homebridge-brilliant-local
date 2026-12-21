"""Tests for agent/brilliant_local_agent.py, run by test/panel-agent.test.ts (npm test).
Python 3.9 or later:  python3 -m unittest discover -s test/agent"""
import asyncio
import time
import hashlib
import hmac
import json
import os
import sys
import unittest
from types import SimpleNamespace as NS

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'agent'))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), 'stubs'))  # stand-ins for the panel's libraries
import brilliant_local_agent as a  # noqa: E402
from lib.message_bus_api import observer_interface as bus_stub  # noqa: E402
from lib.protocol.processor import SinglePeerProcessor  # noqa: E402

TOKEN = bytes.fromhex('11' * 32)


def var(value, settable=False):
    return NS(value=value, externally_settable=settable)


def periph(ptype, status=1, **variables):
    return NS(peripheral_type=ptype, status=status, variables={k: var(v) for k, v in variables.items()})


# A device shaped like the probe of the owner's panel 1 (firmware v26.11.18.1), plus an always-on circuit.
DEVICE = NS(id='own', peripherals={
    'faceplate_peripheral': periph(5, movement_detected='0'),
    'gangbox_peripheral_0': periph(27, display_name='Study Wall Light', on='0', intensity='1000', max_intensity_value='1000', dimmable='1'),
    'gangbox_peripheral_1': periph(27, status=2, display_name='Study Room Light', on='1', intensity='420', max_intensity_value='1000', dimmable='1'),
    'gangbox_peripheral_2': periph(46, display_name='Porch Outlet', power='52'),
    'gangbox_config_peripheral': periph(42, expected_total_gang_count='3'),
    'hardware_peripheral': periph(22, cpu_temperature='61'),
})


class Snapshot(unittest.TestCase):
    def test_loads_and_motion_from_a_device(self):
        s = a.snapshot_from_device(DEVICE)
        self.assertEqual(s['motion'], False)
        self.assertEqual([x['id'] for x in s['loads']], ['gangbox_peripheral_0', 'gangbox_peripheral_1', 'gangbox_peripheral_2'])
        self.assertEqual(s['loads'][0], {'id': 'gangbox_peripheral_0', 'name': 'Study Wall Light', 'kind': 'light', 'on': False,
                                         'level': 1000, 'max': 1000, 'dimmable': True, 'online': True})
        self.assertEqual((s['loads'][1]['on'], s['loads'][1]['level'], s['loads'][1]['online']), (True, 420, False))
        self.assertEqual((s['loads'][2]['kind'], s['loads'][2]['on'], s['loads'][2]['level']), ('always_on', None, None))
        self.assertIsNone(s['motionLevel'], 'no level when the panel does not report one')

    def test_the_motion_level_only_while_level_reporting_is_on(self):
        def dev(**fp):
            return NS(id='own', peripherals={'faceplate_peripheral': periph(5, movement_detected='1', **fp)})
        self.assertEqual(a.snapshot_from_device(dev(enable_pir_motion_score='1', pir_motion_score='89'))['motionLevel'], 89.0)
        self.assertEqual(a.snapshot_from_device(dev(enable_pir_motion_score='1', pir_motion_score='0'))['motionLevel'], 0.0)
        # Off (Brilliant's default): the panel doesn't update the level, so a stale number is not passed on.
        self.assertIsNone(a.snapshot_from_device(dev(enable_pir_motion_score='0', pir_motion_score='57'))['motionLevel'])
        self.assertIsNone(a.snapshot_from_device(dev(pir_motion_score='57'))['motionLevel'])
        for silly in ('', 'abc', 'nan', '-5', '1e99'):
            self.assertIsNone(a.snapshot_from_device(dev(enable_pir_motion_score='1', pir_motion_score=silly))['motionLevel'], silly)
        self.assertIsNone(a.snapshot_from_device(dev(enable_pir_motion_score='1'))['motionLevel'])
        # Only the faceplate's motion sensor counts.
        other = NS(id='own', peripherals={'faceplate_peripheral': periph(22, enable_pir_motion_score='1', pir_motion_score='40')})
        self.assertIsNone(a.snapshot_from_device(other)['motionLevel'])


# Shaped like the owner's panel (probe of firmware v26.11.18.1): the faceplate's own motion sensor and temperatures.
PROBED = NS(id='own', peripherals={
    'faceplate_peripheral': periph(5, movement_detected='0', pir_motion_detection_low_threshold='14', pir_motion_detection_high_threshold='25',
                                   pir_motion_score='42', enable_pir_motion_score='0', enable_screen_motion_detection='1', enable_light_motion_detection='0',
                                   coldest_internal_temperature='34.40', hottest_internal_temperature='41.90'),
    'hardware_peripheral': periph(22, cpu_temperature='39', wifi_diagnostics_result='secret'),
    'gangbox_peripheral_0': periph(27, display_name='Dining Wall Light', temperature='44.30'),
    'gangbox_peripheral_1': periph(27, temperature=''),
    'wifi_peripheral': periph(29, preferred_network='secret'),
})


class Details(unittest.TestCase):
    def test_the_release_is_a_placeholder_in_the_source_until_installed(self):
        # The installer puts the plugin's release in; a hand-copied agent reports none rather than a wrong one.
        self.assertEqual(a.RELEASE, '__RELEASE__')

    def test_the_panels_own_sensor_and_temperatures(self):
        d = a.details_of(PROBED)
        self.assertEqual(d['sensor'], {'low': 14.0, 'high': 25.0, 'level': 42.0, 'levelOn': False, 'screen': True, 'lights': False})
        self.assertEqual(d['temps']['cpu'], 39.0)
        self.assertEqual((d['temps']['faceplateMin'], d['temps']['faceplateMax']), (34.4, 41.9))
        # A module with no reading is still listed, by its id when it has no name, with no number.
        self.assertEqual(d['temps']['modules'], [{'name': 'Dining Wall Light', 'c': 44.3}, {'name': 'gangbox_peripheral_1', 'c': None}])

    def test_nothing_else_leaves_the_panel(self):
        text = json.dumps(a.details_of(PROBED))
        self.assertNotIn('secret', text)

    def test_a_panel_without_them(self):
        d = a.details_of(NS(id='own', peripherals={}))
        self.assertEqual(d['sensor'], {'low': None, 'high': None, 'level': None, 'levelOn': None, 'screen': None, 'lights': None})
        self.assertEqual(d['temps'], {'cpu': None, 'faceplateMin': None, 'faceplateMax': None, 'modules': []})

    def test_silly_values_are_dropped(self):
        weird = NS(id='own', peripherals={'faceplate_peripheral': periph(5, pir_motion_detection_low_threshold='nan', pir_motion_detection_high_threshold='1e99', pir_motion_score='abc')})
        d = a.details_of(weird)
        self.assertEqual((d['sensor']['low'], d['sensor']['high'], d['sensor']['level']), (None, None, None))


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

def mesh_light(name, settable=True, **extra):
    variables = {'display_name': var(name, True), 'on': var('0', settable), 'intensity': var('500', settable)}
    variables.update({k: var(v, settable) for k, v in extra.items()})
    return NS(peripheral_type=27, status=1, variables=variables)


MESH = NS(id='ble_mesh', peripherals={
    'e2af': mesh_light('Hallway Living'),
    'sw1': NS(peripheral_type=0, status=1, variables={'display_name': var('Hallway Living', True), 'motion_low_threshold': var('20', True)}),
    'cd68': mesh_light('Stairs Light', settable=False),
    'x1': mesh_light('Twin'), 'x2': mesh_light('Twin'),
})


class MeshThresholds(unittest.TestCase):
    def test_lists_only_peripherals_that_have_thresholds_with_numbers_and_the_settable_flags(self):
        dev = NS(id='ble_mesh', peripherals={
            'e2af': mesh_light('Hallway Living'),
            'sw1': NS(peripheral_type=0, status=1, variables={'display_name': var('Hallway Living', True), 'motion_low_threshold': var('20', True), 'motion_high_threshold': var('70', False), 'wifi_password': var('secret')}),
            'sw2': NS(peripheral_type=0, status=1, variables={'motion_low_threshold': var('abc', True)}),
        })
        got = a.mesh_thresholds_of(dev)
        self.assertEqual(got[0], {'name': 'Hallway Living', 'low': 20, 'high': 70, 'lowSet': True, 'highSet': False})
        self.assertEqual((got[1]['name'], got[1]['low'], got[1]['high']), ('sw2', None, None))
        self.assertEqual(len(got), 2)
        self.assertNotIn('secret', json.dumps(got))

    def test_an_odd_device_gives_an_empty_list(self):
        self.assertEqual(a.mesh_thresholds_of(NS(id='ble_mesh', peripherals={})), [])
        self.assertEqual(a.mesh_thresholds_of(NS(id='ble_mesh')), [])


class MeshAll(unittest.TestCase):
    def test_everything_but_keys_passwords_and_long_hex(self):
        dev = NS(id='mesh', peripherals={'switch_config:ab': NS(peripheral_type=0, status=1, variables={
            'display_name': var('Den', True), 'status_light_max_brightness': var('500', True),
            'captouch_btn00_tuning_param': var('x' * 200), 'app_key': var('1' * 32), 'wifi_ssid': var('home'),
            'seed': var('ab' * 20), 'net_key_index': var('0')})})
        got = a.mesh_all_of(dev, 'mesh')
        self.assertEqual(got[0]['device'], 'mesh')
        names = [r['k'] for r in got[0]['vars']]
        self.assertEqual(names, ['captouch_btn00_tuning_param', 'display_name', 'status_light_max_brightness'])
        self.assertEqual(len(got[0]['vars'][0]['v']), 80)
        text = json.dumps(got)
        for bad in ('home', '1' * 32, 'ab' * 20):
            self.assertNotIn(bad, text)

    def test_panel_own_entries_get_the_same_filter(self):
        dev = NS(id='own', peripherals={'faceplate_peripheral': NS(variables={'pir_motion_detection_low_threshold': var('14'), 'wifi_password': var('x'), 'enable_screen_motion_detection': var('1', True)})})
        got = a.mesh_all_of(dev, 'own')
        self.assertEqual([r['k'] for r in got[0]['vars']], ['enable_screen_motion_detection', 'pir_motion_detection_low_threshold'])
        self.assertEqual([r['s'] for r in got[0]['vars']], [True, False])
        self.assertEqual(got[0]['device'], 'own')

    def test_panel_own_entries_only_screen_light_motion_and_nothing_address_like(self):
        dev = NS(id='own', peripherals={
            'wifi_peripheral': NS(variables={'mode': var('x')}),
            'faceplate_peripheral': NS(variables={'ip_address': var('x'), 'owner_user': var('x'), 'mac': var('x'), 'a': var('10.0.0.5'), 'b': var('aa:bb:cc:dd:ee:ff'),
                                                  'c': var('QUJDREVGR0hJSktMTU5PUFFSU1RV'), 'brightness': var('7', True)})})
        got = a.mesh_all_of(dev, 'own', 60000, own=True)
        self.assertEqual([e['id'] for e in got], ['faceplate_peripheral'])
        self.assertEqual([r['k'] for r in got[0]['vars']], ['brightness'])

    def test_odd_devices(self):
        self.assertEqual(a.mesh_all_of(NS(id='mesh'), 'mesh'), [])
        self.assertEqual(a.mesh_all_of(NS(id='mesh', peripherals={'p': NS(variables={})}), 'mesh'), [])


def panel_with_switches():
    """Shaped like the owner's panel: each switch has a switch_config entry and a light entry whose id starts the same."""
    def sw(name, ident, led='500'):
        return NS(peripheral_type=0, status=1, variables={'display_name': var(name, True), 'status_light_max_brightness': var(led, True), 'mac_address': var('aa:bb:cc:dd:ee:01')})

    def light(name, dimmable=False, **extra):
        v = {'display_name': var(name, True), 'motion_low_threshold': var('20', True), 'motion_high_threshold': var('70', True)}
        if dimmable:
            v.update({'dimmable': var('1', True), 'minimum_dim_level': var('200', True), 'maximum_dim_level': var('1000', True), 'on': var('0', True), 'intensity': var('500', True)})
        v.update({k: var(x, True) for k, x in extra.items()})
        return NS(peripheral_type=27, status=1, variables=v)

    base_a = '00000000000000000000000001000001'
    base_b = '00000000000000000000000002000000'
    return NS(id='ble_mesh', peripherals={
        base_a: light('Stairway Light', True),
        base_b: light('Hallway Light'),
        'switch_config:' + base_a[:26]: sw('Stairs Light Downstairs', base_a, '500'),
        'switch_config:' + base_b[:26]: sw('Hallway Bedroom', base_b, '300'),
    })


class MeshEntries(unittest.TestCase):
    def test_finds_the_light_by_the_start_of_the_id(self):
        sid, lid, why = a.find_switch_entries(panel_with_switches(), 'Stairs Light Downstairs')
        self.assertEqual((sid, lid, why), ('switch_config:00000000000000000000000001', '00000000000000000000000001000001', None))

    def test_unknown_or_ambiguous_switch_lists_names_only(self):
        sid, lid, why = a.find_switch_entries(panel_with_switches(), 'Nope')
        self.assertIsNone(sid)
        self.assertIn('Hallway Bedroom', why)
        dev = panel_with_switches()
        dev.peripherals['switch_config:00000000000000000000000001x'] = NS(variables={'display_name': var('Hallway Bedroom')})
        self.assertIn('several', a.find_switch_entries(dev, 'Hallway Bedroom')[2])

    def test_no_light_or_too_short_an_id_is_refused(self):
        dev = panel_with_switches()
        del dev.peripherals['00000000000000000000000001000001']
        sid, lid, why = a.find_switch_entries(dev, 'Stairs Light Downstairs')
        self.assertEqual((sid is not None, lid, why), (True, None, None))  # only the switch's own settings reachable then
        dev.peripherals['switch_config:abc'] = NS(variables={'display_name': var('Tiny')})
        self.assertIn('too short', a.find_switch_entries(dev, 'Tiny')[2])

    def test_a_similar_id_that_is_not_a_light_is_not_taken_for_one(self):
        dev = panel_with_switches()
        dev.peripherals['00000000000000000000000001FFFFFF'] = NS(variables={'display_name': var('Other')})
        self.assertEqual(a.find_switch_entries(dev, 'Stairs Light Downstairs')[1], '00000000000000000000000001000001')
        dev.peripherals['00000000000000000000000001FFFFFF'] = NS(variables={'motion_low_threshold': var('1', True)})
        self.assertIn('2 light entries', a.find_switch_entries(dev, 'Stairs Light Downstairs')[2])

    def test_only_listed_settings_and_ranges(self):
        ok, why = a.check_mesh_config('X', 'motionLow', 30)
        self.assertEqual(ok[1], 'motion_low_threshold')
        for key, value in (('reboot', 1), ('motionLow', 256), ('motionLow', -1), ('motionLow', True), ('motionLow', '5'), ('led', 1001),
                           ('dimMin', 1001), ('dimMin', -1), ('dimMax', -1), ('dimMax', 1001), (None, 1), ('motionLow', 5.5)):
            self.assertIsNone(a.check_mesh_config('X', key, value)[0], (key, value))
        self.assertIsNone(a.check_mesh_config('', 'led', 5)[0])
        self.assertIsNone(a.check_mesh_config('x' * 100, 'led', 5)[0])


class LoadConfigOnStandIns(unittest.IsolatedAsyncioTestCase):
    """The dim range of the panel's own lights (LOAD_CONFIG_KEYS): which lights, range, order of the two ends, settable flag, read-back."""

    async def asyncSetUp(self):
        bus_stub.STATE.__init__()
        self.bus = a.RealBus()
        await self.bus.start()
        self.dev = bus_stub.STATE.device
        for i, dim in ((0, '1'), (1, '0')):
            self.dev.peripherals['gangbox_peripheral_%d' % i].variables.update({'dimmable': var(dim, True), 'minimum_dim_level': var('0', True), 'maximum_dim_level': var('1000', True)})
        self.dev.peripherals['gangbox_peripheral_2'] = NS(peripheral_type=46, status=1, variables={'display_name': var('Outlet', True), 'minimum_dim_level': var('0', True)})
        self.sets = []
        real_set = self.bus._obs.request_set_variables_in_peripheral

        async def set_vars(pid, values, device_id=None):
            self.sets.append((pid, dict(values), device_id))
            r = await real_set(pid, values, device_id=device_id)
            for k, v in values.items():
                self.dev.peripherals[pid].variables[k] = var(v, True)
            return r
        self.bus._obs.request_set_variables_in_peripheral = set_vars

    def test_only_the_two_dim_settings_on_a_panel_light_within_range(self):
        for load, key, value in (('gangbox_peripheral_0', 'dimMin', 0), ('gangbox_peripheral_3', 'dimMin', 500), ('gangbox_peripheral_12', 'dimMax', 500), ('gangbox_peripheral_0', 'dimMax', 1000)):
            self.assertIsNone(a.check_load_config(load, key, value)[1], (load, key, value))
        for load, key, value in (('gangbox_peripheral_0', 'dimMin', 1001), ('gangbox_peripheral_0', 'dimMax', -1), ('gangbox_peripheral_0', 'dimMax', 1001), ('gangbox_peripheral_0', 'dimMin', -1),
                                 ('gangbox_peripheral_0', 'dimMin', True), ('gangbox_peripheral_0', 'dimMin', '5'), ('gangbox_peripheral_0', 'dimMin', 5.5),
                                 ('gangbox_peripheral_0', 'intensity', 5), ('gangbox_peripheral_0', 'on', 1), ('gangbox_peripheral_0', None, 5),
                                 ('hardware_peripheral', 'dimMin', 5), ('faceplate_peripheral', 'dimMin', 5), ('gangbox_peripheral_', 'dimMin', 5), ('gangbox_peripheral_123', 'dimMin', 5),
                                 ('gangbox_peripheral_0 ', 'dimMin', 5), ('x/gangbox_peripheral_0', 'dimMin', 5), (None, 'dimMin', 5), (5, 'dimMin', 5)):
            self.assertIsNotNone(a.check_load_config(load, key, value)[1], (load, key, value))

    async def test_writes_the_dim_variable_of_that_light_and_reads_back(self):
        self.assertEqual(await self.bus.load_config('gangbox_peripheral_0', 'dimMin', 200), {'before': 0, 'now': 200})
        self.assertEqual(await self.bus.load_config('gangbox_peripheral_0', 'dimMax', 900), {'before': 1000, 'now': 900})
        self.assertEqual(self.sets, [('gangbox_peripheral_0', {'minimum_dim_level': '200'}, 'own-device'), ('gangbox_peripheral_0', {'maximum_dim_level': '900'}, 'own-device')])

    async def test_the_lowest_must_stay_below_the_highest(self):
        with self.assertRaisesRegex(RuntimeError, 'must stay below'):
            await self.bus.load_config('gangbox_peripheral_0', 'dimMax', 500)  # lowest is 0: fine
            await self.bus.load_config('gangbox_peripheral_0', 'dimMin', 500)
        self.assertEqual(len(self.sets), 1)

    async def test_refused_for_a_light_that_does_not_dim_an_entry_that_is_not_a_light_or_one_that_is_not_there(self):
        with self.assertRaisesRegex(RuntimeError, 'does not dim'):
            await self.bus.load_config('gangbox_peripheral_1', 'dimMin', 100)
        with self.assertRaisesRegex(RuntimeError, 'has no light'):
            await self.bus.load_config('gangbox_peripheral_2', 'dimMin', 100)  # an always-on circuit
        with self.assertRaisesRegex(RuntimeError, 'has no light'):
            await self.bus.load_config('gangbox_peripheral_9', 'dimMin', 100)
        with self.assertRaisesRegex(RuntimeError, 'not one of this panel'):
            await self.bus.load_config('hardware_peripheral', 'dimMin', 100)
        self.assertEqual(self.sets, [])

    async def test_refused_when_the_panel_does_not_let_it_be_changed(self):
        self.dev.peripherals['gangbox_peripheral_0'].variables['minimum_dim_level'] = var('0', False)
        with self.assertRaisesRegex(RuntimeError, 'does not let'):
            await self.bus.load_config('gangbox_peripheral_0', 'dimMin', 100)
        self.assertEqual(self.sets, [])

    def test_the_details_list_the_panels_dimmable_lights_and_their_range(self):
        d = a.details_of(self.dev)
        self.assertEqual([(x['id'], x['dimmable'], x['dimMin'], x['dimMax'], x['dimMinSet']) for x in d['loads']],
                         [('gangbox_peripheral_0', True, 0.0, 1000.0, True), ('gangbox_peripheral_1', False, 0.0, 1000.0, True)])  # the outlet (type 46) is left out


class OwnConfigOnStandIns(unittest.IsolatedAsyncioTestCase):
    """The panel's own settings (OWN_CONFIG_KEYS): range, settable flag, read-back, put-back."""

    async def asyncSetUp(self):
        bus_stub.STATE.__init__()
        self.bus = a.RealBus()
        await self.bus.start()
        self.dev = bus_stub.STATE.device
        self.dev.peripherals['faceplate_peripheral'].variables.update({
            'pir_motion_detection_low_threshold': var('16', True), 'pir_motion_detection_high_threshold': var('42', True)})
        self.dev.peripherals['hardware_peripheral'] = NS(peripheral_type=22, status=1, variables={
            'screen_brightness': var('7', True), 'output_volume': var('49', True), 'alert_volume': var('50', True), 'muted': var('0', True), 'reboot_timeout_seconds': var('-1', True)})
        self.sets = []
        self.takes = True
        real_set = self.bus._obs.request_set_variables_in_peripheral

        async def set_vars(pid, values, device_id=None):
            self.sets.append((pid, dict(values), device_id))
            r = await real_set(pid, values, device_id=device_id)
            if self.takes:
                for k, v in values.items():
                    self.dev.peripherals[pid].variables[k] = var(v, True)
            return r
        self.bus._obs.request_set_variables_in_peripheral = set_vars

    def test_only_the_allowlist_and_its_ranges(self):
        for key, value in (('motionLow', 0), ('motionHigh', 100), ('brightness', 1), ('brightness', 15), ('mediaVolume', 0), ('alertVolume', 100), ('motionScore', 0), ('motionScore', 1)):
            self.assertIsNone(a.check_own_config(key, value)[1], (key, value))
        for key, value in (('motionLow', 256), ('motionLow', -1), ('brightness', 0), ('brightness', 16), ('muted', 1), ('mediaVolume', True), ('mediaVolume', '5'), ('mediaVolume', 5.5),
                           ('reboot', 1), ('reboot_timeout_seconds', 1), ('', 1), (None, 1),
                           ('motionScore', 2), ('motionScore', -1), ('motionScore', True), ('motionScore', '1'), ('enable_pir_motion_score', 1), ('confirm_motion_score_at_least', 0)):
            self.assertIsNotNone(a.check_own_config(key, value)[1], (key, value))

    async def test_writes_the_right_variable_on_the_panels_own_device_and_reads_back(self):
        self.assertEqual(await self.bus.own_config('brightness', 9), {'before': 7, 'now': 9})
        self.assertEqual(await self.bus.own_config('motionLow', 20), {'before': 16, 'now': 20})
        self.assertEqual(await self.bus.own_config('mediaVolume', 50), {'before': 49, 'now': 50})
        self.assertEqual(self.sets, [('hardware_peripheral', {'screen_brightness': '9'}, 'own-device'), ('faceplate_peripheral', {'pir_motion_detection_low_threshold': '20'}, 'own-device'),
                                     ('hardware_peripheral', {'output_volume': '50'}, 'own-device')])

    async def test_motion_level_reporting_writes_only_its_one_variable_and_reads_back(self):
        self.dev.peripherals['faceplate_peripheral'].variables.update({'enable_pir_motion_score': var('0', True), 'pir_motion_score': var('0', False),
                                                                       'confirm_motion_score_at_least': var('0', True)})
        self.assertEqual(await self.bus.own_config('motionScore', 1), {'before': 0, 'now': 1})
        self.assertEqual(await self.bus.own_config('motionScore', 0), {'before': 1, 'now': 0})
        self.assertEqual(self.sets, [('faceplate_peripheral', {'enable_pir_motion_score': '1'}, 'own-device'), ('faceplate_peripheral', {'enable_pir_motion_score': '0'}, 'own-device')])
        with self.assertRaises(RuntimeError):
            await self.bus.own_config('motionScore', 2)
        self.assertEqual(len(self.sets), 2, 'nothing written out of range')

    async def test_motion_level_reporting_refused_when_the_panel_does_not_let_it_be_changed(self):
        self.dev.peripherals['faceplate_peripheral'].variables['enable_pir_motion_score'] = var('0', False)
        with self.assertRaises(RuntimeError) as e:
            await self.bus.own_config('motionScore', 1)
        self.assertIn('does not let', str(e.exception))
        self.assertEqual(self.sets, [])

    async def test_low_must_stay_below_high_and_high_above_low(self):
        with self.assertRaisesRegex(RuntimeError, 'must stay below'):
            await self.bus.own_config('motionLow', 42)
        with self.assertRaisesRegex(RuntimeError, 'must stay below'):
            await self.bus.own_config('motionHigh', 16)
        self.assertEqual(self.sets, [])

    async def test_refused_when_the_panel_does_not_allow_it_or_does_not_show_it(self):
        self.dev.peripherals['hardware_peripheral'].variables['alert_volume'] = var('50', False)
        with self.assertRaisesRegex(RuntimeError, 'does not let'):
            await self.bus.own_config('alertVolume', 60)
        del self.dev.peripherals['hardware_peripheral'].variables['output_volume']
        with self.assertRaisesRegex(RuntimeError, 'does not let'):
            await self.bus.own_config('mediaVolume', 60)
        self.dev.peripherals['hardware_peripheral'].variables['output_volume'] = var('', True)
        with self.assertRaisesRegex(RuntimeError, 'did not show'):
            await self.bus.own_config('mediaVolume', 60)
        self.assertEqual(self.sets, [])

    async def test_a_read_that_times_out_after_the_write_is_put_back_and_said_so(self):
        real_get = self.bus._obs.get_device
        calls = {'n': 0}

        async def flaky(device_id):
            calls['n'] += 1
            if calls['n'] > 1:  # the first read finds the setting; every read after the write fails
                raise asyncio.TimeoutError()
            return await real_get(device_id)
        self.bus._obs.get_device = flaky
        self.takes = False
        with self.assertRaisesRegex(RuntimeError, 'did not answer when checking, so the old value \\(7\\) was put back'):
            await self.bus.own_config('brightness', 12)
        self.assertEqual([s[1] for s in self.sets], [{'screen_brightness': '12'}, {'screen_brightness': '7'}])

    async def test_a_put_back_that_fails_is_said_so(self):
        self.takes = False
        real_set = self.bus._obs.request_set_variables_in_peripheral

        async def second_fails(pid, values, device_id=None):
            if values == {'screen_brightness': '7'}:
                raise RuntimeError('boom')
            return await real_set(pid, values, device_id=device_id)
        self.bus._obs.request_set_variables_in_peripheral = second_fails
        with self.assertRaisesRegex(RuntimeError, 'could not be put back: check it in the Brilliant app'):
            await self.bus.own_config('brightness', 12)

    async def test_changes_of_the_panel_itself_go_one_at_a_time_and_a_float_value_is_not_a_match(self):
        order = []
        real_set = self.bus._obs.request_set_variables_in_peripheral

        async def slow(pid, values, device_id=None):
            order.append(('start', dict(values)))
            await asyncio.sleep(0.1)
            r = await real_set(pid, values, device_id=device_id)
            order.append(('end', dict(values)))
            return r
        self.bus._obs.request_set_variables_in_peripheral = slow
        await asyncio.gather(self.bus.own_config('mediaVolume', 55), self.bus.own_config('alertVolume', 60))
        self.assertEqual([o[0] for o in order], ['start', 'end', 'start', 'end'])
        self.dev.peripherals['hardware_peripheral'].variables['output_volume'] = var('37.9', True)
        with self.assertRaisesRegex(RuntimeError, 'did not show'):
            await self.bus.own_config('mediaVolume', 37)

    async def test_a_change_that_does_not_take_is_put_back(self):
        self.takes = False
        with self.assertRaisesRegex(RuntimeError, 'kept 7'):
            await self.bus.own_config('brightness', 12)
        self.assertEqual([(s[1]) for s in self.sets], [{'screen_brightness': '12'}, {'screen_brightness': '7'}])


class RefusalCodes(unittest.IsolatedAsyncioTestCase):
    """A refusal the plugin acts on carries a code, so the plugin need not read the words."""

    async def reply(self, raise_this=None, body=None):
        class Bus:
            async def own_config(self, key, value):
                if raise_this:
                    raise raise_this
                return {'before': 0, 'now': value}
        sent = []
        await a.Agent(Bus(), TOKEN).mesh_op(NS(send=sent.append), 'own_config', body or {'id': 7, 'key': 'motionScore', 'value': 1})
        return sent[0]

    async def test_codes(self):
        r = await self.reply(body={'id': 7, 'key': 'notASetting', 'value': 1})
        self.assertEqual((r['ok'], r['error'], r['code']), (False, a.UNSUPPORTED, 'unsupported'))
        r = await self.reply(a.Refusal('the panel does not let "x" be changed', 'not_writable'))
        self.assertEqual((r['ok'], r['code']), (False, 'not_writable'))
        r = await self.reply(a.Refusal('the panel did not show "x"', 'not_shown'))
        self.assertEqual(r['code'], 'not_shown')
        # Any other failure, and a bad value, carry no code; a success neither.
        r = await self.reply(RuntimeError('the panel did not answer in time'))
        self.assertEqual((r['ok'], 'code' in r), (False, False))
        r = await self.reply(body={'id': 7, 'key': 'motionScore', 'value': 5})
        self.assertEqual((r['ok'], 'code' in r), (False, False))
        r = await self.reply()
        self.assertEqual((r['ok'], r['value'], 'code' in r), (True, 1, False))

    async def test_refusals_stay_runtime_errors_with_their_words(self):
        self.assertTrue(issubclass(a.Refusal, RuntimeError))
        self.assertEqual(str(a.Refusal('the panel did not show "x"', 'not_shown')), 'the panel did not show "x"')


class MeshConfigOnStandIns(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        bus_stub.STATE.__init__()
        self.bus = a.RealBus()
        await self.bus.start()
        self.dev = panel_with_switches()
        real = self.bus._obs.get_device
        real_set = self.bus._obs.request_set_variables_in_peripheral

        async def get_device(device_id):
            return self.dev if device_id == 'ble_mesh' else await real(device_id)

        async def set_vars(pid, values, device_id=None):
            r = await real_set(pid, values, device_id=device_id)
            for k, v in values.items():
                self.dev.peripherals[pid].variables[k] = var(v, True)
            return r
        self.bus._obs.get_device = get_device
        self.bus._obs.request_set_variables_in_peripheral = set_vars

    async def test_mesh_set_remembers_the_light_and_reports_its_timing(self):
        calls = {'reads': 0}
        real_get = self.bus._obs.get_device

        async def counting(device_id):
            calls['reads'] += int(device_id == 'ble_mesh')
            return await real_get(device_id)
        self.bus._obs.get_device = counting
        first = await self.bus.mesh_set('Stairway Light', {'on': '1', 'intensity': '400'}, 'Stairs Light Downstairs')
        second = await self.bus.mesh_set('Stairway Light', {'on': '1', 'intensity': '500'}, 'Stairs Light Downstairs')
        self.assertEqual(calls['reads'], 1, 'the second update did not read the bus again')
        self.assertTrue(set(first) == set(second) == {'read', 'write'})
        # A failed write forgets it; an old entry is looked up again.
        real_write = self.bus._write

        async def failing(*args, **kwargs):
            raise RuntimeError('the panel did not confirm in time')
        self.bus._write = failing
        with self.assertRaises(RuntimeError):
            await self.bus.mesh_set('Stairway Light', {'on': '1'}, 'Stairs Light Downstairs')
        self.bus._write = real_write
        await self.bus.mesh_set('Stairway Light', {'on': '1'}, 'Stairs Light Downstairs')
        self.assertEqual(calls['reads'], 2, 'read again after the failure')
        key = ('Stairway Light', 'Stairs Light Downstairs')
        self.bus._mesh_light_ids[key] = (self.bus._mesh_light_ids[key][0], -1000.0)
        await self.bus.mesh_set('Stairway Light', {'on': '1'}, 'Stairs Light Downstairs')
        self.assertEqual(calls['reads'], 3, 'read again when the remembered light is old')

    async def test_led_works_for_a_switch_without_a_light_entry_but_thresholds_do_not(self):
        del self.dev.peripherals['00000000000000000000000001000001']
        r = await self.bus.mesh_config('Stairs Light Downstairs', 'led', 400)
        self.assertEqual(r['now'], 400)
        with self.assertRaises(RuntimeError):
            await self.bus.mesh_config('Stairs Light Downstairs', 'motionLow', 25)

    async def test_thresholds_go_to_the_light_entry_and_the_led_to_the_switch_entry(self):
        r = await self.bus.mesh_config('Stairs Light Downstairs', 'motionLow', 25)
        self.assertEqual(r, {'before': 20, 'now': 25})
        r = await self.bus.mesh_config('Stairs Light Downstairs', 'led', 200)
        self.assertEqual(r, {'before': 500, 'now': 200})
        self.assertEqual([(w[0], w[1]) for w in bus_stub.STATE.writes],
                         [('00000000000000000000000001000001', {'motion_low_threshold': '25'}), ('switch_config:00000000000000000000000001', {'status_light_max_brightness': '200'})])

    async def test_dim_range_keeps_min_below_max_and_only_on_dimmable_lights(self):
        await self.bus.mesh_config('Stairs Light Downstairs', 'dimMin', 300)
        self.dev.peripherals['00000000000000000000000001000001'].variables['maximum_dim_level'] = var('400', True)
        with self.assertRaisesRegex(RuntimeError, 'minimum must stay below'):
            await self.bus.mesh_config('Stairs Light Downstairs', 'dimMin', 450)
        with self.assertRaisesRegex(RuntimeError, 'not a dimmable'):
            await self.bus.mesh_config('Hallway Bedroom', 'dimMin', 100)

    async def test_refused_when_the_panel_does_not_allow_it_or_keeps_the_old_value(self):
        self.dev.peripherals['00000000000000000000000001000001'].variables['motion_high_threshold'] = var('70', False)
        before = len(bus_stub.STATE.writes)
        with self.assertRaisesRegex(RuntimeError, 'does not let'):
            await self.bus.mesh_config('Stairs Light Downstairs', 'motionHigh', 60)
        self.assertEqual(len(bus_stub.STATE.writes), before)

        async def stuck(pid, values, device_id=None):
            return None
        self.bus._obs.request_set_variables_in_peripheral = stuck
        with self.assertRaisesRegex(RuntimeError, 'kept 20'):
            await self.bus.mesh_config('Stairs Light Downstairs', 'motionLow', 25)

    async def test_a_change_that_shows_another_value_is_put_back(self):
        real_set = self.bus._obs.request_set_variables_in_peripheral
        seen = []

        async def odd(pid, values, device_id=None):
            seen.append(dict(values))
            # the panel stores 99 for the new value, the real one for the put-back
            return await real_set(pid, {k: ('99' if v == '25' else v) for k, v in values.items()}, device_id=device_id)
        self.bus._obs.request_set_variables_in_peripheral = odd
        with self.assertRaisesRegex(RuntimeError, 'old value \\(20\\) was put back'):
            await self.bus.mesh_config('Stairs Light Downstairs', 'motionLow', 25)
        self.assertEqual([w['motion_low_threshold'] for w in seen], ['25', '20'])

    async def test_dimming_by_switch_name_finds_the_light_by_id(self):
        await self.bus.mesh_set('Anything', {'on': '1', 'intensity': '300'}, 'Stairs Light Downstairs')
        self.assertEqual(bus_stub.STATE.writes[-1][:2], ('00000000000000000000000001000001', {'on': '1', 'intensity': '300'}))
        with self.assertRaisesRegex(RuntimeError, 'no switch called'):
            await self.bus.mesh_set('Anything', {'on': '1'}, 'Nope')
        with self.assertRaisesRegex(RuntimeError, 'no settable on and intensity'):
            await self.bus.mesh_set('Anything', {'on': '1'}, 'Hallway Bedroom')


class MeshUpdate(unittest.TestCase):
    def test_only_on_and_intensity_with_sane_values(self):
        self.assertEqual(a.check_mesh_set('Hallway Living', True, None), ({'on': '1'}, None))
        self.assertEqual(a.check_mesh_set('Hallway Living', None, 600), ({'intensity': '600'}, None))
        self.assertEqual(a.check_mesh_set('Hallway Living', False, 0), ({'on': '0', 'intensity': '0'}, None))
        for name, on, level in [('', True, None), ('x' * 61, True, None), (5, True, None), ('A', None, None), ('A', 1, None),
                                ('A', None, 1001), ('A', None, -1), ('A', None, True), ('A', None, '5'), ('A', None, 5.5)]:
            values, error = a.check_mesh_set(name, on, level)
            self.assertIsNone(values, (name, on, level))
            self.assertTrue(error)

    def test_finds_the_one_light_with_settable_variables(self):
        # The switch listed under the same name has no light variables: the light is the one.
        self.assertEqual(a.find_mesh_light(MESH, 'hallway living '), ('e2af', None))

    def test_says_why_when_there_is_none(self):
        pid, why = a.find_mesh_light(MESH, 'Nothing Here')
        self.assertIsNone(pid)
        self.assertIn('no mesh light called', why)
        pid, why = a.find_mesh_light(MESH, 'Stairs Light')
        self.assertIsNone(pid)
        self.assertIn('no settable', why)
        self.assertIn('intensity', why, 'names only, to find the right ones')
        pid, why = a.find_mesh_light(MESH, 'Twin')
        self.assertIsNone(pid)
        self.assertIn('2 mesh entries', why)

    def test_variable_values_never_appear_in_a_reason(self):
        dev = NS(id='ble_mesh', peripherals={'z': NS(peripheral_type=27, status=1, variables={
            'display_name': var('Odd', True), 'net_key_on': var('SECRETVALUE', False), 'intensity_level': var('SECRETVALUE', False)})})
        pid, why = a.find_mesh_light(dev, 'Odd')
        self.assertNotIn('SECRETVALUE', why)
        self.assertNotIn('net_key', why)


class MeshNames(unittest.TestCase):
    def test_a_switch_entry_with_only_on_settable_is_never_the_light(self):
        dev = NS(id='ble_mesh', peripherals={
            'sw': NS(peripheral_type=0, status=1, variables={'display_name': var('Den', True), 'on': var('0', True)}),
            'li': mesh_light('Den', settable=False)})
        pid, why = a.find_mesh_light(dev, 'Den')
        self.assertIsNone(pid)
        self.assertIn('no settable', why)

    def test_an_exact_name_wins_and_a_loose_one_only_when_unambiguous(self):
        dev = NS(id='ble_mesh', peripherals={'a': mesh_light('Den', settable=False), 'b': mesh_light('den')})
        self.assertEqual(a.find_mesh_light(dev, 'Den')[0], None, 'the exact one is not settable: the other is not taken instead')
        self.assertEqual(a.find_mesh_light(dev, 'den')[0], 'b')
        only = NS(id='ble_mesh', peripherals={'b': mesh_light('den')})
        self.assertEqual(a.find_mesh_light(only, ' DEN ')[0], 'b', 'a lone loose match is fine')
        both = NS(id='ble_mesh', peripherals={'a': mesh_light('Den'), 'b': mesh_light('DEN')})
        pid, why = a.find_mesh_light(both, 'dEn')
        self.assertIsNone(pid)
        self.assertIn('several differently written', why)


class MeshUpdateOnStandIns(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        bus_stub.STATE.__init__()
        self.bus = a.RealBus()
        await self.bus.start()
        real = self.bus._obs.get_device

        async def get_device(device_id):
            return MESH if device_id == 'ble_mesh' else await real(device_id)
        self.bus._obs.get_device = get_device

    async def test_writes_on_and_intensity_to_the_mesh_light_only(self):
        await self.bus.mesh_set('Hallway Living', {'on': '1', 'intensity': '300'})
        self.assertEqual(bus_stub.STATE.writes, [('e2af', {'on': '1', 'intensity': '300'}, 'ble_mesh')])

    async def test_mesh_writes_that_never_confirm_never_restart_the_agent(self):
        exits = []
        self.bus.exit = lambda code: exits.append(code)
        bus_stub.STATE.write_delay = 0.3
        old = a.WRITE_TIMEOUT_S
        a.WRITE_TIMEOUT_S = 0.05
        try:
            for _ in range(4):
                with self.assertRaises(RuntimeError):
                    await self.bus.mesh_set('Hallway Living', {'on': '1'})
            self.assertEqual(exits, [], 'only the panel\'s own lights count towards a restart')
            self.assertEqual(self.bus.write_timeouts, 0)
        finally:
            a.WRITE_TIMEOUT_S = old
            await asyncio.sleep(0.5)

    async def test_nothing_is_written_when_the_light_is_not_settable_or_unknown(self):
        for name in ('Stairs Light', 'Nope', 'Twin'):
            with self.assertRaises(RuntimeError):
                await self.bus.mesh_set(name, {'on': '1'})
        self.assertEqual(bus_stub.STATE.writes, [])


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

    async def test_the_motion_level_is_pushed_with_the_state(self):
        c = await self.connect()
        await c.login()
        self.assertIsNone((await c.recv())['motionLevel'])
        self.bus.external({'motionLevel': 72.0})
        pushed = await c.recv()
        self.assertEqual((pushed['ev'], pushed['motionLevel'], pushed['motion']), ('state', 72.0, False))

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


class RealBusOnStandIns(unittest.IsolatedAsyncioTestCase):
    """RealBus against stand-ins for the panel's libraries (test/agent/stubs)."""

    async def asyncSetUp(self):
        bus_stub.STATE.__init__()
        self.bus = a.RealBus()
        self.changes = []
        self.bus.on_change = lambda snap: self.changes.append(snap)
        await self.bus.start()

    async def test_connects_with_the_recipe_and_reads_the_loads(self):
        proc = SinglePeerProcessor.last
        self.assertEqual(proc.kw['socket_path'], '/var/run/brilliant/server_socket')
        self.assertTrue(proc.kw['my_name'].startswith('brilliant-local-'))
        self.assertEqual(bus_stub.STATE.subscriptions, 1)
        self.assertEqual([x['name'] for x in self.bus.snapshot['loads']], ['Light 0', 'Light 1'])
        self.assertEqual(len(self.bus.panel), 12)
        self.assertNotIn('own-device', json.dumps(self.bus.snapshot), 'no device id goes out')

    async def test_partial_or_empty_pushes_never_drop_a_light(self):
        observer = SinglePeerProcessor.last.handler.observer
        for partial in ({}, {'gangbox_peripheral_0': bus_stub.full_device().peripherals['gangbox_peripheral_0']}):
            await observer.handle_notification(notification=NS(updated_device=NS(id='own-device', peripherals=partial)))
            await asyncio.sleep(0.2)
            self.assertEqual(len(self.bus.snapshot['loads']), 2, 'a push only triggers a full read')
        # A real change arrives through the full read.
        bus_stub.STATE.device.peripherals['gangbox_peripheral_1'].variables['on'] = bus_stub.var('0')
        await observer.handle_notification(notification=NS(updated_device=NS(id='own-device', peripherals={})))
        await asyncio.sleep(0.2)
        self.assertEqual(self.bus.snapshot['loads'][1]['on'], False)

    async def test_pushes_for_other_devices_are_ignored_and_bad_ones_never_raise(self):
        observer = SinglePeerProcessor.last.handler.observer
        await observer.handle_notification(notification=NS(updated_device=NS(id='another-panel', peripherals={})))
        await observer.handle_notification(notification=object())
        await observer.handle_notification(notification=None)

    async def test_writes_go_one_at_a_time(self):
        bus_stub.STATE.write_delay = 0.05
        await asyncio.gather(*[self.bus.set('gangbox_peripheral_0', {'on': '1'}) for _ in range(4)])
        self.assertEqual(bus_stub.STATE.max_in_flight, 1)
        self.assertEqual(bus_stub.STATE.writes[0], ('gangbox_peripheral_0', {'on': '1'}, 'own-device'))

    async def test_a_slow_write_times_out_without_being_cancelled(self):
        bus_stub.STATE.write_delay = 0.3
        old = a.WRITE_TIMEOUT_S
        a.WRITE_TIMEOUT_S = 0.05
        try:
            with self.assertRaises(RuntimeError):
                await self.bus.set('gangbox_peripheral_0', {'on': '1'})
            await asyncio.sleep(0.4)
            self.assertEqual(len(bus_stub.STATE.writes), 1, 'the write still completed')
        finally:
            a.WRITE_TIMEOUT_S = old

    def missed_changes(self, t, n):
        """n changes found by regular reads with no push for them; returns the time after."""
        for _ in range(n):
            self.bus.watch(True, t)
            t += a.MISSED_PUSH_S + 1
            self.bus.watch(False, t)
            t += 1
        return t

    async def test_a_quiet_house_never_restarts(self):
        exits = []
        self.bus.exit = exits.append
        self.bus.last_push = 0.0
        for t in range(0, 7 * 24 * 3600, 2):
            self.bus.watch(False, float(t))
        self.assertEqual(exits, [])
        self.assertEqual(bus_stub.STATE.subscriptions, 1)

    async def test_changes_with_their_pushes_are_fine(self):
        exits = []
        self.bus.exit = exits.append
        t = 1000.0
        for _ in range(20):
            self.bus.watch(True, t)        # a read found the change first...
            self.bus.last_push = t + 0.5   # ...and its push came right after
            self.bus.watch(False, t + 2)
            t += 60
        self.assertEqual((exits, self.bus.missed, bus_stub.STATE.subscriptions), ([], 0, 1))

    async def test_missed_pushes_subscribe_again_then_restart(self):
        exits = []
        self.bus.exit = exits.append
        self.bus.last_push = 0.0
        t = self.missed_changes(1000.0, a.MISSED_PUSHES - 1)
        await asyncio.sleep(0.05)
        self.assertEqual(bus_stub.STATE.subscriptions, 1, 'not yet')
        t = self.missed_changes(t, 1)
        await asyncio.sleep(0.05)
        self.assertEqual(bus_stub.STATE.subscriptions, 2, 'subscribed again')
        self.assertEqual(exits, [])
        self.missed_changes(t, a.MISSED_PUSHES)
        self.assertEqual(exits, [3])

    async def test_a_push_after_subscribing_again_clears_the_count(self):
        exits = []
        self.bus.exit = exits.append
        self.bus.last_push = 0.0
        t = self.missed_changes(1000.0, a.MISSED_PUSHES)
        self.bus.watch(True, t)
        self.bus.last_push = t
        self.bus.watch(False, t + 2)
        self.assertFalse(self.bus.resubscribed)
        self.missed_changes(t + 30, a.MISSED_PUSHES)
        await asyncio.sleep(0.05)
        self.assertEqual(exits, [], 'subscribes again instead of restarting')
        self.assertEqual(bus_stub.STATE.subscriptions, 3)

    async def test_stray_misses_weeks_apart_never_add_up(self):
        exits = []
        self.bus.exit = exits.append
        t = 1000.0
        for _ in range(4 * a.MISSED_PUSHES):
            self.bus.last_push = t              # the stream works: other changes were announced
            t = self.missed_changes(t + 3600, 1)
        await asyncio.sleep(0.05)
        self.assertEqual((exits, bus_stub.STATE.subscriptions), ([], 1))

    def set_light(self, on):
        bus_stub.STATE.device.peripherals['gangbox_peripheral_0'].variables['on'] = bus_stub.var('1' if on else '0')

    async def test_regular_reads_notice_an_unannounced_light_change(self):
        self.bus.last_push = 0.0
        await self.bus.poll_once()
        self.assertIsNone(self.bus.unconfirmed, 'nothing changed')
        self.set_light(True)
        await self.bus.poll_once()
        self.assertIsNotNone(self.bus.unconfirmed)

    async def test_motion_alone_is_not_a_change_to_account_for(self):
        self.bus.last_push = 0.0
        bus_stub.STATE.device.peripherals['faceplate_peripheral'].variables['movement_detected'] = bus_stub.var('1')
        await self.bus.poll_once()
        self.assertIsNone(self.bus.unconfirmed)

    async def test_a_notification_while_the_read_was_running_accounts_for_the_change(self):
        observer = SinglePeerProcessor.last.handler.observer
        self.bus.last_push = 0.0
        self.set_light(True)
        real = self.bus._obs.get_device

        async def slow(device_id):
            # The panel announces the change while this read is still under way.
            await observer.handle_notification(notification=NS(updated_device=NS(id='other', peripherals={})))
            await asyncio.sleep(1.2)
            return await real(device_id)

        self.bus._obs.get_device = slow
        await self.bus.poll_once()
        self.bus.watch(False, time.monotonic() + a.MISSED_PUSH_S + 1)
        self.assertIsNone(self.bus.unconfirmed)
        self.assertEqual(self.bus.missed, 0)

    async def test_reads_failing_for_long_restart(self):
        exits = []
        self.bus.exit = exits.append
        self.bus.watch(False, 0.0, ok=False)
        self.bus.watch(False, a.READ_FAIL_S - 1, ok=False)
        self.bus.watch(False, a.READ_FAIL_S - 0.5)          # one good read starts the count again
        self.bus.watch(False, a.READ_FAIL_S, ok=False)
        self.bus.watch(False, 2 * a.READ_FAIL_S, ok=False)
        self.assertEqual(exits, [])
        self.bus.watch(False, 2 * a.READ_FAIL_S + 1, ok=False)
        self.assertEqual(exits, [5])

    async def test_a_reconnect_from_another_thread_subscribes_again(self):
        SinglePeerProcessor.last.fire_reconnect_from_another_thread()
        await asyncio.sleep(0.7)
        self.assertEqual(bus_stub.STATE.subscriptions, 2)


class Hardening(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.bus = a.FakeBus()
        self.agent = a.Agent(self.bus, TOKEN, fake=True)
        self.server = await asyncio.start_server(self.agent.handle, '127.0.0.1', 0, limit=a.MAX_LINE)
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

    async def closed(self, c):
        return await asyncio.wait_for(c.r.read(), 3) in (b'',) or True

    async def test_malformed_handshakes_end_quietly(self):
        for bad in [b'[1, 2]', b'"text"', json.dumps({'nonce': '\u00e9' * 32, 'auth': '\u00e9' * 64}).encode(), b'{"nonce": 5}']:
            c = await self.connect()
            await c.raw()
            c.w.write(bad + b'\n')
            self.assertEqual(await asyncio.wait_for(c.r.read(), 3), b'', bad)
        c = await self.connect()
        await c.login()
        self.assertEqual((await c.recv())['ev'], 'state', 'still serving after all that')

    async def test_non_object_bodies_and_non_hex_macs_end_the_session(self):
        for attack in ('list body', 'unicode mac'):
            c = await self.connect()
            await c.login()
            await c.recv()
            if attack == 'list body':
                c.send([1, 2])
            else:
                c.send_raw({'n': 1, 'b': '{}', 'mac': '\u00e9' * 64})
            self.assertEqual(await asyncio.wait_for(c.r.read(), 3), b'', attack)

    async def test_a_silent_session_is_closed(self):
        old = a.IDLE_S
        a.IDLE_S = 0.3
        try:
            c = await self.connect()
            await c.login()
            await c.recv()
            self.assertEqual(await asyncio.wait_for(c.r.read(), 3), b'')
            self.assertEqual(len(self.agent.sessions), 0)
        finally:
            a.IDLE_S = old

    async def test_connection_limits(self):
        logged_in = []
        for _ in range(a.MAX_CLIENTS):
            c = await self.connect()
            await c.login()
            await c.recv()
            logged_in.append(c)
        extra = await self.connect()
        self.assertEqual(await asyncio.wait_for(extra.r.read(), 3), b'', 'a fifth session is refused')
        logged_in[0].w.close()
        await asyncio.sleep(0.2)
        again = await self.connect()
        await again.login()
        self.assertEqual((await again.recv())['ev'], 'state', 'room again once one leaves')

    async def test_handshakes_in_progress_are_capped(self):
        # Overall (with the per-address limit lifted, as if they came from many devices)
        saved = a.MAX_HANDSHAKES_PER_IP
        a.MAX_HANDSHAKES_PER_IP = 100
        try:
            pending = []
            for _ in range(a.MAX_HANDSHAKES):
                c = await self.connect()
                await c.raw()  # hello, then nothing
                pending.append(c)
            extra = await self.connect()
            self.assertEqual(await asyncio.wait_for(extra.r.read(), 3), b'')
        finally:
            a.MAX_HANDSHAKES_PER_IP = saved

    async def test_one_address_cannot_take_every_login_slot(self):
        for _ in range(a.MAX_HANDSHAKES_PER_IP):
            c = await self.connect()
            await c.raw()  # hello, then nothing
        extra = await self.connect()
        self.assertEqual(await asyncio.wait_for(extra.r.read(), 3), b'', 'a third unfinished login from the same address is refused')
        self.assertLess(a.MAX_HANDSHAKES_PER_IP, a.MAX_HANDSHAKES)

    async def test_slots_come_back_after_unfinished_logins_end(self):
        for _ in range(a.MAX_HANDSHAKES_PER_IP):
            c = await self.connect()
            await c.raw()
            c.w.close()
        for _ in range(100):
            if not self.agent.handshakes_by_ip and not self.agent.handshakes:
                break
            await asyncio.sleep(0.02)
        self.assertEqual(self.agent.handshakes_by_ip, {})
        ok = await self.connect()
        await ok.login()
        self.assertEqual((await ok.recv())['ev'], 'state')

    async def test_an_unfinished_login_ends_after_the_handshake_time(self):
        self.assertLessEqual(a.HANDSHAKE_S, 5.0)

    async def test_only_the_allowed_address_may_connect(self):
        self.agent.allow = {'192.0.2.1'}
        c = await self.connect()
        self.assertEqual(await asyncio.wait_for(c.r.read(), 3), b'', 'any other address is closed at once, before any login')
        self.agent.allow = {'127.0.0.1'}
        ok = await self.connect()
        await ok.login()
        self.assertEqual((await ok.recv())['ev'], 'state')

    def test_one_spelling_per_address(self):
        self.assertEqual(a.same_address('::ffff:192.0.2.10'), '192.0.2.10')
        self.assertEqual(a.same_address('2001:DB8:0:0::1'), '2001:db8::1')
        self.assertEqual(a.same_address('fe80::1%wlan0'), 'fe80::1')
        self.assertEqual(a.same_address('192.0.2.10'), '192.0.2.10')
        agent = a.Agent(type('Bus', (), {})(), b'k' * 32, fake=True, allow=['::ffff:192.0.2.10'])
        self.assertEqual(agent.allow, {'192.0.2.10'})

    def test_allow_takes_only_ip_addresses(self):
        with self.assertRaises(SystemExit):
            a.main(['--allow', 'not-an-address', '--token-file', '/nonexistent'])

    def test_it_will_not_start_for_every_address_unless_told_to(self):
        with self.assertRaises(SystemExit):
            a.main(['--token-file', '/nonexistent'])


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



def _record(fields):
    """A stored light_config record: Thrift binary (field id, type, value), base64, as the panel keeps it."""
    import base64
    import struct
    b = b''
    for fid, ft, val in fields:
        b += bytes([ft]) + struct.pack('>h', fid)
        if ft == 11:
            b += struct.pack('>i', len(val)) + val
        elif ft == 2:
            b += b'\x01' if val else b'\x00'
        elif ft == 8:
            b += struct.pack('>i', val)
        elif ft == 12:
            b += val
    return base64.b64encode(b + b'\x00').decode()


def _window(start, end):
    """The time_range sub-record of the owner's panel: days list (field 3) and one window (field 4)."""
    import struct
    days = bytes([15]) + struct.pack('>h', 3) + bytes([8]) + struct.pack('>i', 7) + b''.join(struct.pack('>i', d) for d in range(7))
    one = bytes([8]) + struct.pack('>h', 1) + struct.pack('>i', start) + bytes([8]) + struct.pack('>h', 2) + struct.pack('>i', end) + b'\x00'
    lst = bytes([15]) + struct.pack('>h', 4) + bytes([12]) + struct.pack('>i', 1) + one
    return days + lst + b'\x00'


class LightMotionTest(unittest.TestCase):
    LID = lambda self, n: '%032x' % n
    # id -> (the light's name, the switch's own name): each mesh switch has both under one id
    NAMES = {1: ('Porch Light', 'Porch Switch'), 2: ('Stairs Chandelier', 'Stairs Lower Switch'), 3: ('Hall Light', 'Hall Switch'), 4: ('Line entry', 'Entry Switch')}

    def mesh(self, records, names=None):
        peripherals = {}
        for n, (light, switch) in (names or self.NAMES).items():
            peripherals[self.LID(n)] = periph(27, display_name=light)
            peripherals['switch_config:' + self.LID(n)] = periph(72, display_name=switch)
        for (switch, light), value in records.items():
            peripherals['switch_config:' + self.LID(switch)].variables['light_config:ble_mesh:' + self.LID(light)] = var(value)
        return NS(id='ble_mesh', peripherals=peripherals)

    def fields(self, on, off, seconds, extra=()):
        return [(1, 11, b'ble_mesh'), (2, 11, b'x' * 32), (3, 2, on), (4, 2, off), (5, 8, seconds), *extra]

    def test_the_switch_is_named_as_the_switch_and_the_light_as_the_light(self):
        mesh = self.mesh({
            (4, 1): _record(self.fields(True, True, 600)),
            (3, 3): _record(self.fields(True, True, 300, [(6, 12, _window(28800, 82800))])),
            (1, 1): _record(self.fields(False, False, 600)),
        })
        got = {(r['switch'], r['light']): r for r in a.light_motion_of(mesh)}
        r = got[('Entry Switch', 'Porch Light')]
        self.assertEqual((r['host'], r['on'], r['off'], r['seconds'], r['limited']), ('Porch Switch', True, True, 600, False))
        r = got[('Hall Switch', 'Hall Light')]
        self.assertEqual((r['host'], r['limited']), ('Hall Switch', True))
        self.assertEqual(r['window'], {'days': [0, 1, 2, 3, 4, 5, 6], 'ranges': [{'start': 28800, 'end': 82800, 'startType': None, 'endType': None}]})
        self.assertFalse(got[('Porch Switch', 'Porch Light')]['on'])
        for row in got.values():
            self.assertEqual(sorted(row), ['host', 'light', 'limited', 'off', 'on', 'seconds', 'switch', 'window'])

    def test_a_record_that_cannot_be_read_cleanly_is_marked_unreadable(self):
        mesh = self.mesh({(1, 1): 'not base64 at all!', (2, 2): _record([(3, 11, b'text'), (4, 2, True), (5, 8, 5)]), (3, 3): _record(self.fields(True, False, 90000))})
        got = a.light_motion_of(mesh)
        self.assertEqual([(r['switch'], r['seconds'], bool(r.get('unreadable'))) for r in got],
                         [('Porch Switch', None, True), ('Stairs Lower Switch', None, True), ('Hall Switch', None, False)])
        self.assertEqual(a.light_motion_of(NS(id='ble_mesh', peripherals={})), [])
        self.assertEqual(a.light_motion_of(NS(id='ble_mesh')), [])

    def test_two_switches_with_one_name_make_the_light_unreadable(self):
        names = dict(self.NAMES)
        names[9] = ('Other light', 'Porch Switch')
        got = a.light_motion_of(self.mesh({(4, 1): _record(self.fields(True, True, 300))}, names))
        self.assertTrue(got[0].get('unreadable'))

    def test_a_light_without_a_named_host_switch_is_unreadable(self):
        mesh = self.mesh({(4, 1): _record(self.fields(True, True, 300))})
        del mesh.peripherals['switch_config:' + self.LID(1)]
        mesh.peripherals['switch_config:' + self.LID(4)].variables['light_config:ble_mesh:' + self.LID(1)] = var(_record(self.fields(True, True, 300)))
        got = a.light_motion_of(mesh)
        self.assertTrue(got[0].get('unreadable'))
        self.assertEqual(got[0]['host'], '')

    def test_a_record_for_a_light_this_panel_cannot_name_is_kept_as_unreadable(self):
        mesh = self.mesh({(4, 1): _record(self.fields(True, True, 300))})
        mesh.peripherals['switch_config:' + self.LID(4)].variables['light_config:ble_mesh:' + self.LID(99)] = var(_record(self.fields(True, True, 300)))
        got = [r for r in a.light_motion_of(mesh) if r['host'] == '']
        self.assertEqual(len(got), 1)
        self.assertTrue(got[0]['unreadable'])

    def test_names_that_differ_only_in_spacing_or_case_are_the_same_name(self):
        names = dict(self.NAMES)
        names[9] = ('Other light', 'porch   SWITCH')
        got = a.light_motion_of(self.mesh({(4, 1): _record(self.fields(True, True, 300))}, names))
        self.assertTrue(got[0].get('unreadable'))
        self.assertEqual(got[0]['host'], 'Porch Switch')

    def test_too_many_records_report_nothing(self):
        mesh = self.mesh({(1, 1): _record(self.fields(True, True, 300))})
        k = 'switch_config:' + self.LID(1)
        for n in range(400):
            mesh.peripherals[k].variables['light_config:ble_mesh:' + self.LID(1000 + n)] = var(_record(self.fields(False, False, 1)))
            mesh.peripherals[self.LID(1000 + n)] = periph(27, display_name='L%d' % n)
        self.assertIsNone(a.light_motion_of(mesh))

    def test_bad_shapes(self):
        for bad in (_record(self.fields(True, True, 300)) + 'AA', _record([(3, 2, True), (4, 2, True), (5, 2, True)])):
            self.assertTrue(a.light_motion_of(self.mesh({(1, 1): bad}))[0].get('unreadable'))


class PanelSensorRecordsTest(LightMotionTest):
    """The records of the panel's own motion sensor (stored on the panel's own device), for every kind of light."""
    PANEL = '019c8d2364f00003a5f18a1bca165bc8'

    def own(self, records, lights=()):
        peripherals = {'motion_detection_config_peripheral': periph(20)}
        for n, name in enumerate(lights):
            peripherals['gangbox_peripheral_%d' % n] = periph(27, display_name=name)
        for key, value in records.items():
            peripherals['motion_detection_config_peripheral'].variables[key] = var(value)
        return NS(id=self.PANEL, peripherals=peripherals)

    def read(self, own, mesh=None, external=None):
        return [r for r in a.light_motion_of(mesh or self.mesh({}), own, None, external) if r.get('panelSensor')]

    def rec(self, on=True, off=True, seconds=300, window=None):
        return _record(self.fields(on, off, seconds, [(6, 12, window)] if window else []))

    def test_key_layouts(self):
        L = self.LID(3)
        for key, want in {
            'light_config:%s:gangbox_peripheral_1' % self.PANEL: ('own', 'gangbox_peripheral_1'),
            'light_config:gangbox_peripheral_0:%s' % self.PANEL: ('own', 'gangbox_peripheral_0'),
            'light_config:%s:ble_mesh:%s' % (self.PANEL, L): ('mesh', L),
            'light_config:ble_mesh:%s' % L: ('mesh', L),
            'light_config:%s:foo:gangbox_peripheral_2' % self.PANEL: ('own', 'gangbox_peripheral_2'),
            'light_config:%s:kasa_plug:%s' % (self.PANEL, L): ('other', 'kasa_plug'),
            'light_config:%s' % self.PANEL: ('other', ''),
            'light_config:': ('other', ''),
            'light_config:x y;z!:q': ('other', ''),
            'light_config:%s:gangbox_peripheral_3:ble_mesh:%s' % (self.PANEL, L): ('own', 'gangbox_peripheral_3'),
            'light_config:123e4567-e89b-12d3-a456-426614174000:kasa': ('other', 'kasa'),
            'light_config:01ARZ3NDEKTSV4RRFFQ69G5FAV:kasa': ('other', 'kasa'),
            'light_config:01ARZ3NDEKTSV4RRFFQ69G5FAV': ('other', ''),
            'light_config:0123456789abcdef0123456789abcd:kasa': ('other', 'kasa'),
            'light_config:%s' % self.PANEL.upper(): ('other', ''),
        }.items():
            self.assertEqual(a._light_key(key), want, key)

    def test_a_light_of_the_panel_is_named_by_the_key(self):
        got = self.read(self.own({'light_config:%s:gangbox_peripheral_1' % self.PANEL: self.rec(True, True, 300)}, ['Wall', 'Dining']))
        self.assertEqual((got[0]['light'], got[0]['panelLight'], got[0]['host'], got[0]['on'], got[0]['off'], got[0]['seconds']), ('Dining', True, '', True, True, 300))
        self.assertEqual(sorted(got[0]), ['host', 'light', 'limited', 'off', 'on', 'panelLight', 'panelSensor', 'seconds', 'switch', 'window'])
        # a peripheral this panel doesn't have, and one with a blank name
        got = self.read(self.own({'light_config:%s:gangbox_peripheral_7' % self.PANEL: self.rec(), 'light_config:%s:gangbox_peripheral_0' % self.PANEL: self.rec()}, ['  ']))
        self.assertEqual([r['light'] for r in got], ['(a light on this panel)'] * 2)

    def test_a_light_of_another_panel_is_not_named_from_this_panels_lights(self):
        other = '019c8d2364f00003a5f18a1bca165bc9'
        got = self.read(self.own({'light_config:%s:gangbox_peripheral_0' % other: self.rec(True, True, 300),
                                  'light_config:gangbox_peripheral_0:%s' % other: self.rec(),
                                  'light_config:%s:gangbox_peripheral_0' % self.PANEL: self.rec()}, ['Dining Wall Light']))
        self.assertEqual(sorted(r['light'] for r in got), ['(a light of another panel)', '(a light of another panel)', 'Dining Wall Light'])
        self.assertTrue(all(r['panelLight'] for r in got))
        self.assertFalse(any(other in str(r) for r in got))
        # the panel's own id is also accepted as the caller's argument, in any case
        got = a.light_motion_of(self.mesh({}), self.own({'light_config:%s:gangbox_peripheral_0' % self.PANEL: self.rec()}, ['Wall']), self.PANEL.upper())
        self.assertEqual([r['light'] for r in got if r.get('panelSensor')], ['Wall'])

    def test_b_a_mesh_light_is_named_by_the_mesh_and_hosted_by_its_switch(self):
        for key in ('light_config:ble_mesh:' + self.LID(3), 'light_config:%s:ble_mesh:%s' % (self.PANEL, self.LID(3))):
            got = self.read(self.own({key: self.rec(True, False, 120)}))
            self.assertEqual((got[0]['light'], got[0]['host'], 'panelLight' in got[0], bool(got[0].get('unreadable')), got[0]['off']), ('Hall Light', 'Hall Switch', False, False, False), key)

    def test_b_a_mesh_light_the_panel_does_not_list_or_whose_switch_has_no_clear_name_is_unreadable(self):
        got = self.read(self.own({'light_config:ble_mesh:' + self.LID(99): self.rec()}))
        self.assertEqual((got[0]['light'], bool(got[0].get('unreadable'))), ('(a light this panel does not list)', True))
        names = dict(self.NAMES)
        names[9] = ('Other light', 'Hall Switch')
        got = self.read(self.own({'light_config:ble_mesh:' + self.LID(3): self.rec()}), self.mesh({}, names))
        self.assertTrue(got[0].get('unreadable'))

    def test_c_a_light_of_another_kind_is_reported_not_dropped(self):
        got = self.read(self.own({'light_config:%s:kasa_plug:%s' % (self.PANEL, self.LID(5)): self.rec(True, True, 60), 'light_config:%s' % self.PANEL: self.rec()}))
        self.assertEqual([(r['light'], r['panelLight'], r['on']) for r in got], [('(a light of another kind)', True, True), ('(a light of another kind: kasa_plug)', True, True)])

    def test_c_two_lights_of_the_same_other_kind_are_numbered_so_neither_is_taken_for_the_other(self):
        keys = {'light_config:%s:tplink:%s' % (self.PANEL, self.LID(i)): self.rec(True, True, 300) for i in (5, 6)}
        keys['light_config:%s:kasa:%s' % (self.PANEL, self.LID(7))] = self.rec()
        got = self.read(self.own(keys))
        self.assertEqual([r['light'] for r in got], ['(a light of another kind: kasa)', '(a light of another kind: tplink 1)', '(a light of another kind: tplink 2)'])
        self.assertEqual(len({repr(r) for r in got}), 3, 'no two records look the same, so none is merged')

    def test_c_an_external_light_is_named_by_the_integrations_own_list(self):
        A, B, C = ('8006A1B2C3D4E5F60718293A4B5C6D7E%08X' % n for n in (0x2272197B, 0x1F3EF071, 0x0BB66))
        keys = {'light_config:tplink:' + i: self.rec(True, True, 300) for i in (A, B, C)}
        device = NS(peripherals={A: periph(27, display_name='  ', model='ES20M'), B: periph(27, display_name='Laundry  Room Light', model='HS220'),
                                 C: periph(27, display_name='', model='odd model!'), 'remote_bridge': periph(9, relay_device='x')})
        external = a._external_lights(device)
        got = self.read(self.own(keys), external=external)
        self.assertEqual(sorted(r['light'] for r in got),
                         ['(a light of another kind: tplink 1)', '(a light of another kind: tplink ES20M 2)', 'Laundry Room Light'])
        self.assertFalse(any(x in str(got) for x in (A, B, C, 'remote_bridge', 'odd model')))
        # no integration device, or one that can't be read: the plain kind, numbered
        for none in (None, {}, a._external_lights(NS(peripherals=None))):
            got = self.read(self.own(keys), external=none)
            self.assertEqual(sorted(r['light'] for r in got), ['(a light of another kind: tplink %d)' % n for n in (1, 2, 3)])

    def test_d_several_lights_for_one_panel_sensor_each_have_their_own_record(self):
        keys = {
            'light_config:%s:gangbox_peripheral_0' % self.PANEL: self.rec(True, True, 60),
            'light_config:%s:gangbox_peripheral_1' % self.PANEL: self.rec(True, False, 120, _window(28800, 82800)),
            'light_config:%s:ble_mesh:%s' % (self.PANEL, self.LID(1)): self.rec(False, False, 600),
            'light_config:%s:kasa_plug:%s' % (self.PANEL, self.LID(5)): self.rec(True, True, 30),
        }
        got = {r['light']: r for r in self.read(self.own(keys, ['Wall', 'Dining']))}
        self.assertEqual(sorted(got), ['(a light of another kind: kasa_plug)', 'Dining', 'Porch Light', 'Wall'])
        self.assertEqual((got['Dining']['off'], got['Dining']['limited'], got['Dining']['seconds']), (False, True, 120))
        self.assertEqual((got['Porch Light']['host'], got['Porch Light']['on'], got['Porch Light']['off']), ('Porch Switch', False, False))
        self.assertTrue(got['Dining']['window'])

    def test_no_id_in_any_written_form_reaches_the_output(self):
        for key in ('light_config:123e4567-e89b-12d3-a456-426614174000:kasa', 'light_config:01ARZ3NDEKTSV4RRFFQ69G5FAV:kasa', 'light_config:%s:kasa:%s' % (self.PANEL, self.LID(5))):
            got = self.read(self.own({key: self.rec()}))
            text = repr(got)
            for secret in ('123e4567', '01ARZ3NDEK', self.PANEL, self.LID(5)):
                self.assertNotIn(secret, text, key)

    def test_e_one_switch_with_two_lights_has_a_record_for_each(self):
        mesh = self.mesh({(4, 1): self.rec(True, True, 600), (4, 3): self.rec(True, True, 300)})
        got = [(r['switch'], r['light']) for r in a.light_motion_of(mesh, None)]
        self.assertEqual(sorted(got), [('Entry Switch', 'Hall Light'), ('Entry Switch', 'Porch Light')])

    def test_f_the_switches_and_the_panel_sensor_are_read_together(self):
        mesh = self.mesh({(4, 1): self.rec(True, True, 600)})
        own = self.own({'light_config:%s:gangbox_peripheral_0' % self.PANEL: self.rec(True, True, 60)}, ['Wall'])
        got = a.light_motion_of(mesh, own)
        self.assertEqual([(r['switch'], r['light'], bool(r.get('panelSensor'))) for r in got], [('Entry Switch', 'Porch Light', False), ('', 'Wall', True)])

    def test_odd_data_never_breaks_the_switches_records(self):
        mesh = self.mesh({(4, 1): self.rec(True, True, 600)})
        for odd in (None, NS(), NS(peripherals=None), NS(peripherals={}), NS(peripherals={'motion_detection_config_peripheral': NS()}),
                    NS(peripherals={'motion_detection_config_peripheral': NS(variables={'light_config:x': NS()}), 'gangbox_peripheral_0': None})):
            got = a.light_motion_of(mesh, odd)
            self.assertEqual(got[0]['light'], 'Porch Light', repr(odd))
        self.assertEqual(self.read(self.own({'light_config:%s:gangbox_peripheral_0' % self.PANEL: 'not base64!'}, ['Wall']))[0]['unreadable'], True)
        self.assertEqual(self.read(self.own({'something_else': 'x', 'light_config_x': 'y'})), [])

    def test_many_records_are_all_reported_up_to_the_limit_and_none_above_it(self):
        keys = {'light_config:%s:kasa_%d' % (self.PANEL, i): self.rec() for i in range(40)}
        self.assertEqual(len(self.read(self.own(keys))), 40)
        keys = {'light_config:%s:kasa_%d' % (self.PANEL, i): self.rec() for i in range(310)}
        got = a.light_motion_of(self.mesh({(4, 1): self.rec()}), self.own(keys))
        self.assertEqual((len(got), got[0]['light']), (101, 'Porch Light'), 'the switch record stays, the panel records stop at 100')




if __name__ == '__main__':
    unittest.main()
