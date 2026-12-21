#!/usr/bin/env python3
"""Panel agent for homebridge-brilliant-local.

Runs on a Brilliant control panel and lets the plugin switch and dim that panel's own wired
lights over the local network, with no cloud. It talks to the panel's internal message bus the
way Brilliant's own services do (the connection recipe brilliant-mqtt verified, and the
author's read-only probe confirmed on firmware v26.11.18.1), and to the plugin over TCP.

Safety: it only ever sets "on" and "intensity" on this panel's own LIGHT loads
(gangbox_peripheral_N). Every other peripheral and variable is refused. It also answers
"details" (the panel's own motion thresholds and level, and its temperatures): a read. "own_config": one
setting of the panel itself (its motion thresholds, whether it reports its motion level, screen brightness,
volumes), only within the ranges in OWN_CONFIG_KEYS. And, only
when the plugin's "update the panels" option is on, "mesh_set": it tells the panel a switch light's
new on/intensity, on the one mesh light ("ble_mesh") with that name whose variables the panel marks
settable from outside; and "mesh_config": one setting of the panel's stored copy of a mesh switch (its
motion thresholds, status light brightness, or a light's dim range), found by the switch's name and the
start of its id, only within the ranges in MESH_CONFIG_KEYS; and "load_config": the dim range (lowest and
highest level) of one of the panel's own dimmable lights, only within the ranges in LOAD_CONFIG_KEYS; again nothing else is ever written.

Security: the plugin and the agent share a secret token (64 hex characters, in the token file).
It never crosses the network: each connection starts with a challenge-response in both
directions, then every message carries an HMAC-SHA256 under a per-connection key and a
sequence number, so nothing can be forged, replayed or injected.

The default port, 38765, is above 32767: Brilliant's panel firewall lets those through
(brilliant-mqtt's finding), so nothing on the panel's firewall has to change.

Python 3.9 or later (the panel's own), standard library plus the panel's own libraries.
--fake-bus replaces the panel's bus with a simulated one, for tests.
"""
import argparse
import base64
import ipaddress
import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import struct
import sys
import time

VERSION = 1
# The plugin release this agent came with: the installer replaces the placeholder with the plugin's version.
RELEASE = '__RELEASE__'
DEFAULT_PORT = 38765
LIGHT, ALWAYS_ON, MOTION_SENSOR = 27, 46, 5
ONLINE = 1
POLL_S = 2.0
WRITE_TIMEOUT_S = 5.0
MESH_ID_TTL_S = 120.0    # how long a found mesh light is remembered (then the bus is read again, so renames and re-pairing are noticed)
# The bus is read every POLL_S anyway; pushes only make changes show sooner. A quiet house sends no
# pushes, so silence proves nothing: only a change found by a read with no push for it does.
MISSED_PUSH_S = 10.0     # a change a read found, with no push this long before or after it, is a missed push
MISSED_PUSHES = 3        # this many in a row: subscribe again; this many again after that: restart
READ_FAIL_S = 120.0      # reads failing this long: restart (systemd starts the agent again)
IDLE_S = 70.0            # the plugin pings every 20 s; a session silent this long is dead
HANDSHAKE_S = 5.0        # a login must finish this fast (the plugin's takes milliseconds)
MAX_CLIENTS = 4          # logged-in sessions
MAX_HANDSHAKES = 8       # connections still logging in
MAX_HANDSHAKES_PER_IP = 2  # so one device on the network can't take every login slot
MAX_LINE = 64 * 1024
HEX = set('0123456789abcdef')

log = logging.getLogger('brilliant-local-agent')


class Throttled:
    """Logs a repeating message at most once a minute (so the panel's journal can't be flooded)."""

    def __init__(self, every=60.0):
        self.every = every
        self.last = {}

    def __call__(self, level, key, msg, *args, **kwargs):
        now = time.monotonic()
        if now - self.last.get(key, -1e9) >= self.every:
            self.last[key] = now
            log.log(level, msg, *args, **kwargs)


throttled = Throttled()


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


def lights_of(snapshot):
    """What the push check compares: each light's on/off and brightness."""
    return [(x['id'], x['on'], x['level']) for x in snapshot['loads']]


def snapshot_from_device(device):
    """The panel's loads and motion from a full device (as get_device returns it). `motionLevel` is the
    motion sensor's level, on the same scale as its thresholds, only while the panel's own "motion level
    reporting" (enable_pir_motion_score) is on: otherwise the panel doesn't update it, so it says nothing."""
    loads = []
    motion = None
    motion_level = None
    for pid, p in sorted((device.peripherals or {}).items()):
        load = load_from_peripheral(pid, p)
        if load:
            loads.append(load)
        elif pid == 'faceplate_peripheral' and p.peripheral_type == MOTION_SENSOR:
            variables = p.variables or {}
            m = variables.get('movement_detected')
            motion = None if m is None else m.value == '1'
            on = variables.get('enable_pir_motion_score')
            if on is not None and str(on.value) == '1':
                motion_level = _number(variables.get('pir_motion_score'), 0, 100000)
    return {'loads': loads, 'motion': motion, 'motionLevel': motion_level}


def _number(x, low=-1000.0, high=100000.0):
    """A bus value as a number, or None (a missing, empty or silly one)."""
    try:
        v = float(x.value)
    except (AttributeError, TypeError, ValueError):
        return None
    return v if low <= v <= high and v == v else None


MESH_NAME_MAX = 60


def check_mesh_set(name, on, level):
    """The values for telling the panel about a switch light's new state: (values, error). Only the
    two variables a light has, nothing else, and only sane values."""
    if not isinstance(name, str) or not name.strip() or len(name) > MESH_NAME_MAX:
        return None, 'bad light name'
    values = {}
    if on is not None:
        if not isinstance(on, bool):
            return None, 'bad on'
        values['on'] = '1' if on else '0'
    if level is not None:
        if isinstance(level, bool) or not isinstance(level, int) or level < 0 or level > 1000:
            return None, 'bad level'
        values['intensity'] = str(level)
    if not values:
        return None, 'nothing to set'
    return values, None


def _display_name(peripheral):
    variables = getattr(peripheral, 'variables', None) or {}
    v = variables.get('display_name')
    return str(getattr(v, 'value', v)) if v is not None else ''


MESH_LIGHT_KEYS = ('intensity', 'on')


def find_mesh_light(device, name):
    """(peripheral id, None) for the one mesh light called `name` whose "on" and "intensity" are both
    marked settable from outside; otherwise (None, why), with variable names (only) that help find the
    right ones. An exact name is tried first; a name that differs only in case or spacing counts only
    when it can't be another light's name."""
    entries = [(pid, p, _display_name(p)) for pid, p in (getattr(device, 'peripherals', None) or {}).items()]
    lights = [e for e in entries if e[2].strip() == name.strip()]
    if not lights:
        loose = [e for e in entries if e[2].strip().casefold() == name.strip().casefold()]
        if len({e[2].strip() for e in loose}) > 1:
            return None, 'the name "%s" matches several differently written mesh names' % name
        lights = loose
    if not lights:
        have = sorted({n.strip() for _pid, p, n in entries if n.strip() and all(
            k in (getattr(p, 'variables', None) or {}) for k in MESH_LIGHT_KEYS)})[:12]
        return None, 'the panel has no mesh light called "%s" (its mesh lights: %s)' % (name, ', '.join(have) or 'none')
    # A switch can be listed next to its light under one name: the light is the one with the light variables.
    ok = []
    for pid, p, _n in lights:
        variables = getattr(p, 'variables', None) or {}
        if all(k in variables and getattr(variables[k], 'externally_settable', False) for k in MESH_LIGHT_KEYS):
            ok.append(pid)
    if len(ok) == 1:
        return ok[0], None
    if len(ok) > 1:
        return None, '%d mesh entries called "%s" have those variables' % (len(ok), name)
    names = sorted({str(k) for _, p, _n in lights for k in (getattr(p, 'variables', None) or {})
                    if re.search(r'on|intens|level|bright|dim', str(k), re.I) and not re.search(r'key|token|secret|pass|wifi|ssid', str(k), re.I)})[:12]
    return None, 'no settable on and intensity on "%s" (its variables with on/intensity/level/bright/dim in the name: %s)' % (
        name, ', '.join(names) or 'none')


def details_of(device):
    """Read-only extras for the settings page, from a full device: the panel's own motion sensor
    (its two thresholds and its level) and the temperatures it reports. Numbers and the lights'
    display names only; nothing is ever set."""
    peripherals = device.peripherals or {}

    def variables(pid):
        p = peripherals.get(pid)
        return (p.variables or {}) if p is not None else {}

    fp = variables('faceplate_peripheral')
    flag = lambda name: None if fp.get(name) is None else fp[name].value == '1'
    sensor = {
        'low': _number(fp.get('pir_motion_detection_low_threshold'), 0, 255),
        'high': _number(fp.get('pir_motion_detection_high_threshold'), 0, 255),
        'level': _number(fp.get('pir_motion_score'), 0, 100000),
        'levelOn': flag('enable_pir_motion_score'),
        'screen': flag('enable_screen_motion_detection'),
        'lights': flag('enable_light_motion_detection'),
    }
    modules = []
    for pid in sorted(peripherals):
        if pid.startswith('gangbox_peripheral_'):
            v = variables(pid)
            name = v.get('display_name')
            modules.append({'name': str(name.value)[:60] if name is not None and name.value else pid, 'c': _number(v.get('temperature'), -50, 200)})
    # The panel's own lights with a dim range: shown on the settings page, and the only ones load_config can change.
    loads = []
    for pid in sorted(peripherals):
        if LOAD_ID.fullmatch(pid) and getattr(peripherals[pid], 'peripheral_type', None) == LIGHT:
            v = variables(pid)
            name = v.get('display_name')
            loads.append({'id': pid, 'name': str(name.value)[:60] if name is not None and name.value else pid,
                          'dimmable': (v.get('dimmable').value == '1') if v.get('dimmable') is not None else None,
                          'dimMin': _number(v.get('minimum_dim_level'), 0, 1000), 'dimMax': _number(v.get('maximum_dim_level'), 0, 1000),
                          'dimMinSet': bool(getattr(v.get('minimum_dim_level'), 'externally_settable', False)),
                          'dimMaxSet': bool(getattr(v.get('maximum_dim_level'), 'externally_settable', False))})
    temps = {
        'cpu': _number(variables('hardware_peripheral').get('cpu_temperature'), -50, 200),
        'faceplateMin': _number(fp.get('coldest_internal_temperature'), -50, 200),
        'faceplateMax': _number(fp.get('hottest_internal_temperature'), -50, 200),
        'modules': modules[:8],
    }
    return {'sensor': sensor, 'temps': temps, 'loads': loads[:8]}


def mesh_thresholds_of(device):
    """The panel's stored copy of each mesh light's motion thresholds (a read): light name, the two
    numbers, and whether the panel marks each settable from outside. Names and numbers only."""
    out = []
    for pid in sorted(getattr(device, 'peripherals', None) or {}):
        variables = getattr(device.peripherals[pid], 'variables', None) or {}
        low, high = variables.get('motion_low_threshold'), variables.get('motion_high_threshold')
        if low is None and high is None:
            continue
        name = _display_name(device.peripherals[pid]).strip()
        out.append({
            'name': name[:60] or pid[:12],
            'low': _number(low, 0, 255), 'high': _number(high, 0, 255),
            'lowSet': bool(getattr(low, 'externally_settable', False)),
            'highSet': bool(getattr(high, 'externally_settable', False)),
        })
    return out[:40]


def _thrift_struct(raw):
    """A stored settings record (Thrift binary, no type information) as {field id: value}. Only the
    kinds a motion rule holds are read (booleans, integers, text, lists and records); anything
    else, or a record that doesn't end where it should, raises."""
    def read(b, i, t, depth=0):
        if depth > 5:
            raise ValueError('too deep')
        if t == 2:
            return b[i] != 0, i + 1
        if t == 3:
            return struct.unpack('>b', b[i:i + 1])[0], i + 1
        if t == 6:
            return struct.unpack('>h', b[i:i + 2])[0], i + 2
        if t == 8:
            return struct.unpack('>i', b[i:i + 4])[0], i + 4
        if t == 10:
            return struct.unpack('>q', b[i:i + 8])[0], i + 8
        if t == 11:
            n = struct.unpack('>i', b[i:i + 4])[0]
            i += 4
            if n < 0 or i + n > len(b):
                raise ValueError('bad length')
            return bytes(b[i:i + n]), i + n
        if t == 12:
            out = {}
            while True:
                ft = b[i]
                i += 1
                if ft == 0:
                    return out, i
                fid = struct.unpack('>h', b[i:i + 2])[0]
                i += 2
                out[fid], i = read(b, i, ft, depth + 1)
        if t in (14, 15):
            et = b[i]
            n = struct.unpack('>i', b[i + 1:i + 5])[0]
            i += 5
            if n < 0 or n > len(b):
                raise ValueError('bad length')
            out = []
            for _ in range(n):
                v, i = read(b, i, et, depth + 1)
                out.append(v)
            return out, i
        raise ValueError('type %d' % t)
    value, end = read(raw, 0, 12)
    if end != len(raw):
        raise ValueError('not all read')
    return value


def _window_of(tr):
    """The time window of a record as plain numbers (weekdays 0-6; for each range its start and end in
    seconds and their two type codes), or None when there is none. The codes are passed on as stored."""
    if not isinstance(tr, dict):
        return None
    ints = lambda v, lo, hi: v if isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi else None
    days = [d for d in (tr.get(3) if isinstance(tr.get(3), list) else []) if ints(d, 0, 6) is not None][:7]
    ranges = []
    for r in (tr.get(4) if isinstance(tr.get(4), list) else [])[:6]:
        if isinstance(r, dict):
            ranges.append({'start': ints(r.get(1), 0, 86400), 'end': ints(r.get(2), 0, 86400),
                           'startType': ints(r.get(3), 0, 99), 'endType': ints(r.get(4), 0, 99)})
    return {'days': days, 'ranges': ranges} if ranges else None


def light_motion_of(mesh, own=None, own_id=None, external=None):
    """Brilliant's own motion lighting, as the panel stores it (a read). Every mesh switch has two
    entries under one id: its switch settings (`switch_config:<id>`, named as the switch is in the
    Brilliant app) and its light (named as the light is). A switch's settings hold a
    "light_config:ble_mesh:<light id>" record for each light its motion sensor controls; a light's id
    is the id of the switch that hosts it. For each record: the switch it is stored under, the light's
    name, the switch hosting the light (`host`), whether motion turns the light on and/or off, after how
    many seconds, and the time window. A record that can't be read cleanly, or whose hosting switch has
    no name or shares it with another switch, is reported as `unreadable` (it counts as unknown, never
    as off); too many records to report means nothing is reported at all. Names, true/false, numbers.
    With `own` (the panel's own device) the records of the panel's own motion sensor are added, marked
    `panelSensor`: the plugin gives them the panel's name, as the panel's own agent can't know it."""
    peripherals = getattr(mesh, 'peripherals', None) or {}
    light_names, switch_names = {}, {}
    for pid, p in peripherals.items():
        m = re.search(r'[0-9a-f]{32}$', str(pid).lower())
        name = _display_name(p).strip()
        if m and name:
            (switch_names if str(pid).startswith('switch_config:') else light_names).setdefault(m.group(0), name)
    norm = lambda t: ' '.join(str(t).split()).lower()
    taken = [norm(n) for n in switch_names.values()]
    out = []
    for pid in sorted(peripherals):
        if not str(pid).startswith('switch_config:'):
            continue
        m = re.search(r'[0-9a-f]{32}$', str(pid).lower())
        if not m:
            continue
        switch = switch_names.get(m.group(0)) or light_names.get(m.group(0), '')
        variables = getattr(peripherals[pid], 'variables', None) or {}
        for key in sorted(variables):
            if not str(key).startswith('light_config:'):
                continue
            light_id = re.search(r'[0-9a-f]{32}$', str(key).lower())
            raw = str(getattr(variables[key], 'value', variables[key]))
            lid = light_id.group(0) if light_id else ''
            light = light_names.get(lid, '') or switch_names.get(lid, '')
            host = switch_names.get(lid, '')
            # A record for a light this panel can't name is kept, as unreadable: it might be the active one.
            ambiguous = not host or taken.count(norm(host)) > 1
            base = {'switch': switch[:60], 'light': (light or '(a light this panel does not list)')[:60], 'host': host[:60]}
            try:
                rec = _thrift_struct(base64.b64decode(raw + '=' * (-len(raw) % 4), validate=True))
                on, off, seconds = rec.get(3), rec.get(4), rec.get(5)
                if not isinstance(on, bool) or not isinstance(off, bool) or isinstance(seconds, bool) or not isinstance(seconds, int):
                    raise ValueError('unexpected record')
                limited = isinstance(rec.get(6), dict) and bool(rec[6].get(4))
                window = _window_of(rec.get(6))
            except Exception as e:
                log.debug('light motion record not read: %r', e)
                out.append({**base, 'on': False, 'off': False, 'seconds': None, 'limited': False, 'window': None, 'unreadable': True})
                continue
            out.append({**base, 'on': on, 'off': off,
                        'seconds': seconds if 0 <= seconds <= 86400 else None, 'limited': limited, 'window': window,
                        **({'unreadable': True} if ambiguous else {})})
    if own is not None:
        try:
            # The switches' records come first and are never given up for these: at most 100, and only what fits.
            out.extend(_panel_sensor_records(own, light_names, switch_names, taken, own_id or getattr(own, 'id', None), external)[:max(0, min(100, 300 - len(out)))])
        except Exception as e:  # the switches' records are still good
            log.debug('panel sensor records not read: %r', e)
    return out if len(out) <= 300 else None


_HEX32 = re.compile(r'[0-9a-fA-F]{32}')


def _light_key(key):
    """What a `light_config:...` variable name says about the light, whatever its layout: ('own', the
    panel light's peripheral id) when a part is `gangbox_peripheral_N`; ('mesh', the last 32-hex id) when
    a part is `ble_mesh`; otherwise ('other', the first part that isn't an id, cut to plain characters)."""
    parts = str(key).split(':')[1:]
    ids = [x.lower() for x in parts if _HEX32.fullmatch(x)]
    words = [x for x in parts if not _HEX32.fullmatch(x)]
    for w in words:
        if re.fullmatch(r'gangbox_peripheral_\d{1,3}', w):
            return 'own', w
    if 'ble_mesh' in words:
        return 'mesh', ids[-1] if ids else ''
    # Only a plain kind name is passed on (never anything that could be an id in another form).
    names = [w for w in words if re.fullmatch(r'[a-z][a-z0-9_]{1,24}', w) and not re.fullmatch(r'[a-f0-9_]+', w)]
    return 'other', names[0] if names else ''


def _external_lights(device):
    """The lights of the panel's external integration (the `tplink` device), by their id: (name, model). The
    name is cut to 60 characters (blank when none is stored), the model is kept only if it is plain."""
    out = {}
    for pid, p in (getattr(device, 'peripherals', None) or {}).items():
        if not re.fullmatch(r'[0-9A-Za-z]{20,64}', str(pid)):
            continue
        model = getattr(getattr(p, 'variables', {}).get('model'), 'value', '')
        model = str(model) if re.fullmatch(r'[A-Za-z0-9-]{1,20}', str(model)) else ''
        out[str(pid).lower()] = (' '.join(_display_name(p).split())[:60], model)
    return out


def _external_id(key):
    """The device id at the end of a `light_config:<kind>:<id>` key, lower case, or ''."""
    last = str(key).split(':')[-1]
    return last.lower() if re.fullmatch(r'[0-9A-Za-z]{20,64}', last) and not _HEX32.fullmatch(last) else ''


def _owner_of(key):
    """The panel id written next to `gangbox_peripheral_N` in a key, lower case, or '' when there is none."""
    parts = str(key).split(':')[1:]
    for i, w in enumerate(parts):
        if re.fullmatch(r'gangbox_peripheral_\d{1,3}', w):
            for j in (i - 1, i + 1):
                if 0 <= j < len(parts) and _HEX32.fullmatch(parts[j]):
                    return parts[j].lower()
    return ''


def _panel_sensor_records(own, light_names, switch_names, taken, own_id=None, external=None):
    """The records of the panel's own motion sensor: variables `light_config:...` of its
    `motion_detection_config_peripheral`, whatever the layout of the name (see _light_key). A light of the
    panel itself is named by that peripheral's own name, a mesh light by the names of the mesh, and a light
    of another kind (an external integration) as such; every record is reported, none is dropped. Read only."""
    peripherals = getattr(own, 'peripherals', None) or {}
    config = peripherals.get('motion_detection_config_peripheral')
    variables = getattr(config, 'variables', None) or {}
    norm = lambda t: ' '.join(str(t).split()).lower()
    out = []
    # Lights of another kind have no name here: when several share a label (two Kasa plugs, say) each gets
    # its own number, in the order of their keys, so none of them is taken for another.
    others = [_light_key(k)[1] for k in sorted(variables) if str(k).startswith('light_config:') and _light_key(k)[0] == 'other']
    seen_other = {}
    for key in sorted(variables):
        if not str(key).startswith('light_config:'):
            continue
        kind, word = _light_key(key)
        host = ''
        ambiguous = False
        if kind == 'mesh':
            light = light_names.get(word, '') or switch_names.get(word, '') or '(a light this panel does not list)'
            host = switch_names.get(word, '')
            ambiguous = not host or taken.count(norm(host)) > 1
        elif kind == 'own':
            owner = _owner_of(key)
            if own_id and owner and owner != str(own_id).lower():
                light = '(a light of another panel)'  # that panel's own peripheral number means nothing here
            else:
                named = _display_name(peripherals[word]).strip() if word in peripherals else ''
                light = named or '(a light on this panel)'
        else:
            name, model = (external or {}).get(_external_id(key), ('', None))
            if name:
                light = name
            else:
                seen_other[word] = seen_other.get(word, 0) + 1
                number = ' %d' % seen_other[word] if others.count(word) > 1 else ''
                light = '(a light of another kind%s%s%s)' % (': ' + word if word else '', ' ' + model if model else '', number)
        base = {'switch': '', 'light': light[:60], 'host': host[:60], 'panelSensor': True,
                **({} if kind == 'mesh' else {'panelLight': True})}
        raw = str(getattr(variables[key], 'value', variables[key]))
        try:
            rec = _thrift_struct(base64.b64decode(raw + '=' * (-len(raw) % 4), validate=True))
            on, off, seconds = rec.get(3), rec.get(4), rec.get(5)
            if not isinstance(on, bool) or not isinstance(off, bool) or isinstance(seconds, bool) or not isinstance(seconds, int):
                raise ValueError('unexpected record')
            limited = isinstance(rec.get(6), dict) and bool(rec[6].get(4))
            window = _window_of(rec.get(6))
        except Exception as e:
            log.debug('panel sensor record not read: %r', e)
            out.append({**base, 'on': False, 'off': False, 'seconds': None, 'limited': False, 'window': None, 'unreadable': True})
            continue
        out.append({**base, 'on': on, 'off': off, 'seconds': seconds if 0 <= seconds <= 86400 else None,
                    'limited': limited, 'window': window, **({'unreadable': True} if ambiguous else {})})
    return out


# Never reported, whatever the panel stores under them.
_SECRET_NAME = re.compile(r'key|token|secret|pass|wifi|ssid|credential|cert|auth|psk|iv_index|network|net_', re.I)
_LONG_HEX = re.compile(r'^[0-9a-fA-F]{24,}$')
# The panel's own device also holds network, account and hardware entries: only the entries about its
# screen, lights and motion sensor are listed, and names/values that look like addresses or ids are left out.
_OWN_ENTRY = re.compile(r'faceplate|display|screen|backlight|motion|pir|light|gangbox|lock|audio|speaker|volume|sound|hardware', re.I)
_OWN_SECRET_NAME = re.compile(r'(^|_)(ip|mac|serial|email|phone|uuid|salt|nonce|pin|user|home|house|lat|lon|zip|address|jwt|bearer|private)(_|$)', re.I)
_OWN_ODD_VALUE = re.compile(r'^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$|^\d{1,3}(\.\d{1,3}){3}$|^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-|^[A-Za-z0-9+/=_-]{20,}$')


def mesh_all_of(device, label, budget=200000, own=False):
    """Everything the panel stores for the mesh switches and lights, read only: every variable's
    name and value (cut short) and whether it can be changed from outside. Anything that looks like
    a key, a password or Wi-Fi data is left out, and so is a value that is just a long hex string."""
    out = []
    used = 0
    peripherals = getattr(device, 'peripherals', None) or {}
    for pid in sorted(peripherals)[:80]:
        if own and not _OWN_ENTRY.search(str(pid)):
            continue
        if used > budget:  # keeps the reply well under the plugin's limit
            break
        variables = getattr(peripherals[pid], 'variables', None) or {}
        rows = []
        for k in sorted(variables)[:60]:
            k = str(k)
            if _SECRET_NAME.search(k) or (own and _OWN_SECRET_NAME.search(k)):
                continue
            v = variables[k]
            value = str(getattr(v, 'value', v))
            if _LONG_HEX.match(value) or (own and _OWN_ODD_VALUE.match(value)):
                continue
            rows.append({'k': k[:60], 'v': value[:80], 's': bool(getattr(v, 'externally_settable', False))})
            used += len(k) + len(value) + 30
        if rows:
            out.append({'device': label, 'id': str(pid)[:64], 'name': _display_name(peripherals[pid]).strip()[:60], 'vars': rows})
    return out


SWITCH_PREFIX = 'switch_config:'

# The only settings that can be written to the panel's stored copy of a mesh switch: which entry
# holds them (the light's own, or the switch's), the variable, and the allowed range.
MESH_CONFIG_KEYS = {
    'motionLow': ('light', 'motion_low_threshold', 0, 255),
    'motionHigh': ('light', 'motion_high_threshold', 0, 255),
    'led': ('switch', 'status_light_max_brightness', 0, 1000),
    'dimMin': ('light', 'minimum_dim_level', 0, 1000),
    'dimMax': ('light', 'maximum_dim_level', 0, 1000),
}


def find_switch_entries(device, name):
    """(switch entry id, light entry id, None) for the switch called `name` in the Brilliant app, or
    (None, None, why). The switch's own entry ("switch_config:<id>") and its light's entry share the
    start of their ids, so no name of a light is needed."""
    peripherals = getattr(device, 'peripherals', None) or {}
    wanted = name.strip()
    switches = [pid for pid, p in peripherals.items() if str(pid).startswith(SWITCH_PREFIX) and _display_name(p).strip() == wanted]
    if not switches:
        have = sorted({_display_name(p).strip() for pid, p in peripherals.items() if str(pid).startswith(SWITCH_PREFIX) and _display_name(p).strip()})[:12]
        return None, None, 'the panel has no switch called "%s" (its switches: %s)' % (name, ', '.join(have) or 'none')
    if len(switches) > 1:
        return None, None, 'the panel has several switches called "%s"' % name
    prefix = str(switches[0])[len(SWITCH_PREFIX):]
    if len(prefix) < 16:
        return None, None, 'the switch\'s id is too short to match its light'
    # Its light entry shares the start of the id and looks like a light entry (it holds the motion thresholds).
    lights = [pid for pid, p in peripherals.items() if not str(pid).startswith(SWITCH_PREFIX) and str(pid).startswith(prefix)
              and 'motion_low_threshold' in (getattr(p, 'variables', None) or {})]
    if len(lights) > 1:
        return None, None, 'the panel has %d light entries for "%s", not one' % (len(lights), name)
    # No light entry at all is possible (a switch with nothing of its own): only the switch's own settings can be reached then.
    return switches[0], (lights[0] if lights else None), None


# What the agent sends with a refusal the plugin acts on (`code` in a result), so the plugin need not read the words.
UNSUPPORTED = 'not a setting this agent changes'


class Refusal(RuntimeError):
    """A refusal with a code the plugin acts on: 'not_writable' (the panel doesn't let it be changed), 'not_shown'
    (the panel doesn't show it)."""

    def __init__(self, message, code):
        super().__init__(message)
        self.code = code


def check_mesh_config(name, key, value):
    """(spec, None) for a stored-copy setting the agent may write, or (None, why)."""
    if not isinstance(name, str) or not name.strip() or len(name) > MESH_NAME_MAX:
        return None, 'bad switch name'
    spec = MESH_CONFIG_KEYS.get(key) if isinstance(key, str) else None
    if spec is None:
        return None, UNSUPPORTED
    if isinstance(value, bool) or not isinstance(value, int) or value < spec[2] or value > spec[3]:
        return None, 'bad value (%d to %d)' % (spec[2], spec[3])
    return spec, None


# The only settings of the panel itself that can be written: which entry holds them, the variable and
# the allowed range (the Brilliant app's own scales). Everything else on the panel is refused here.
OWN_CONFIG_KEYS = {
    'motionLow': ('faceplate_peripheral', 'pir_motion_detection_low_threshold', 0, 255),
    'motionHigh': ('faceplate_peripheral', 'pir_motion_detection_high_threshold', 0, 255),
    # Whether the panel reports its motion level (pir_motion_score): 0 off (Brilliant's default), 1 on.
    'motionScore': ('faceplate_peripheral', 'enable_pir_motion_score', 0, 1),
    'brightness': ('hardware_peripheral', 'screen_brightness', 1, 15),
    'mediaVolume': ('hardware_peripheral', 'output_volume', 0, 100),
    'alertVolume': ('hardware_peripheral', 'alert_volume', 0, 100),
}


# The only settings that can be written to one of the panel's own lights (gangbox_peripheral_N): the
# variable and the allowed range (the panel's own units, 0 to 1000).
LOAD_CONFIG_KEYS = {
    'dimMin': ('minimum_dim_level', 0, 1000),
    'dimMax': ('maximum_dim_level', 0, 1000),
}
LOAD_ID = re.compile(r'gangbox_peripheral_[0-9]{1,2}')


def check_load_config(load, key, value):
    """((entry, variable, low, high), None) for a dim range setting of one of the panel's own lights the agent
    may write, or (None, why)."""
    if not isinstance(load, str) or not LOAD_ID.fullmatch(load):
        return None, 'not one of this panel\'s lights'
    spec = LOAD_CONFIG_KEYS.get(key) if isinstance(key, str) else None
    if spec is None:
        return None, UNSUPPORTED
    if isinstance(value, bool) or not isinstance(value, int) or value < spec[1] or value > spec[2]:
        return None, 'bad value (%d to %d)' % (spec[1], spec[2])
    return (load, spec[0], spec[1], spec[2]), None


def check_own_config(key, value):
    """(spec, None) for a setting of the panel itself the agent may write, or (None, why)."""
    spec = OWN_CONFIG_KEYS.get(key) if isinstance(key, str) else None
    if spec is None:
        return None, UNSUPPORTED
    if isinstance(value, bool) or not isinstance(value, int) or value < spec[2] or value > spec[3]:
        return None, 'bad value (%d to %d)' % (spec[2], spec[3])
    return spec, None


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


def report(task):
    """Logs a background task's failure instead of losing it."""
    if not task.cancelled() and task.exception() is not None:
        throttled(logging.WARNING, 'bg:%s' % task.get_name(), 'background step failed: %s', task.exception())


def background(coro, name):
    task = asyncio.ensure_future(coro)
    task.set_name(name)
    task.add_done_callback(report)
    return task


# ---------------------------------------------------------------- buses

class RealBus:
    """The panel's message bus (lib.* and thrift_types are the panel's own libraries)."""

    def __init__(self):
        self.on_change = lambda snapshot: None
        self.snapshot = {'loads': [], 'motion': None, 'motionLevel': None}
        self.panel = ''
        self.connected = False
        self.last_push = time.monotonic()
        self.unconfirmed = None    # when a read that found a change no push has accounted for started
        self.missed = 0
        self.last_miss = 0.0
        self.resubscribed = False
        self.failing_since = None
        self.exit = os._exit       # replaced by the tests
        self._subscribe = None
        self.write_timeouts = 0
        self.write_lock = None
        self.own_lock = None
        self.read_lock = None
        self._mesh_light_ids = {}  # (light name, switch name) -> (the panel's id of that mesh light, when found)
        self._obs = None
        self._proc = None
        self._own = None
        self._refresh_pending = False

    async def start(self):
        import lib.protocol.message_bus_peer_service as mbps
        from lib.message_bus_api.observer_interface import RPCObserver
        from lib.protocol.processor import SinglePeerProcessor
        from thrift_types.message_bus.ttypes import SubscriptionRequest

        bus = self
        self.write_lock = asyncio.Lock()
        self.own_lock = asyncio.Lock()  # one change of the panel itself at a time
        self.read_lock = asyncio.Lock()

        class Observer(RPCObserver):
            async def handle_notification(self, notification):
                # Must be a coroutine, named exactly "notification", and must never raise.
                # A push may carry only part of the device: it only triggers a full read, so a
                # partial or empty push can never make a light disappear.
                try:
                    bus.last_push = time.monotonic()
                    device = getattr(notification, 'updated_device', None)
                    if device is not None and getattr(device, 'id', None) == bus._own:
                        bus.refresh_soon(0.05)
                except Exception:
                    throttled(logging.WARNING, 'push', 'push handling failed', exc_info=True)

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

        self._subscribe = subscribe
        await subscribe()

        def reconnected(*args, **kwargs):
            # May be called from another thread: hand the work to the event loop.
            loop.call_soon_threadsafe(lambda: (background(subscribe(), 'resubscribe'), self.refresh_soon(0.5)))

        self._proc.add_reconnect_callback(reconnected)
        self.connected = True
        self.last_push = time.monotonic()
        await self.refresh()

    def _update(self, snapshot):
        if snapshot != self.snapshot:
            self.snapshot = snapshot
            self.on_change(snapshot)

    async def refresh(self):
        # One read at a time, so an older read finishing last can't overwrite a newer one.
        async with self.read_lock:
            device = await asyncio.wait_for(self._obs.get_device(self._own), 5)
            self._update(snapshot_from_device(device))

    async def details(self):
        """The panel's extras (see details_of): one read, never a write."""
        async with self.read_lock:
            # Short: a light command arriving meanwhile waits behind this read.
            device = await asyncio.wait_for(self._obs.get_device(self._own), 2)
        data = details_of(device)
        data['agent'] = None if RELEASE.startswith('__') else RELEASE[:40]
        data['meshLights'] = None
        data['meshAll'] = None
        data['lightMotion'] = None
        # The panel's own entries (its motion sensor, screen, lights...), read only, same filter as the mesh ones.
        try:
            data['panelAll'] = mesh_all_of(device, 'own', 60000, own=True)
        except Exception as e:  # the rest of the details are still good
            log.debug('panel entries not read: %r', e)
            data['panelAll'] = None
        external = None
        try:  # the names of the external lights (Kasa), where the panel keeps them; a panel without any has no such device
            async with self.read_lock:
                external = _external_lights(await asyncio.wait_for(self._obs.get_device('tplink'), 2))
        except Exception as e:
            log.debug('external lights not read: %r', e)
        for label in ('ble_mesh', 'mesh'):
            try:
                async with self.read_lock:
                    mesh = await asyncio.wait_for(self._obs.get_device(label), 2)
            except Exception as e:  # the rest of the details are still good
                log.debug('%s not read: %r', label, e)
                continue
            data['meshAll'] = (data['meshAll'] or []) + mesh_all_of(mesh, label)
            if label == 'ble_mesh':
                data['meshLights'] = mesh_thresholds_of(mesh)
                try:
                    data['lightMotion'] = light_motion_of(mesh, device, self._own, external)
                except Exception as e:  # the rest of the details are still good
                    log.debug('light motion not read: %r', e)
        return data

    def refresh_soon(self, delay):
        """One full read shortly, however many pushes arrive meanwhile."""
        if self._refresh_pending:
            return
        self._refresh_pending = True

        async def later():
            await asyncio.sleep(delay)
            self._refresh_pending = False
            await self.refresh()

        background(later(), 'refresh')

    async def poll(self):
        while True:
            await asyncio.sleep(POLL_S)
            await self.poll_once()

    async def poll_once(self):
        # Only the lights' on and brightness count: the panel was seen announcing every change of
        # those, while motion ending or a load going offline may come without a notification.
        before = lights_of(self.snapshot)
        started = time.monotonic()
        try:
            await self.refresh()
        except Exception as e:
            if self.failing_since is None:
                log.warning('reading the panel failed: %s', e)
            self.watch(False, time.monotonic(), ok=False)
            return
        if self.failing_since is not None:
            log.info('reading the panel works again')
        self.watch(lights_of(self.snapshot) != before, time.monotonic(), started=started)

    def watch(self, changed, now, ok=True, started=None):
        """After each regular read: restart if reads keep failing, and notice a push stream that
        stopped. A push makes the agent read at once, so a change first found by a regular read,
        with no push for it soon after, is a missed push."""
        if ok:
            self.failing_since = None
        elif self.failing_since is None:
            self.failing_since = now
        elif now - self.failing_since > READ_FAIL_S:
            log.error('reading the panel has failed for %d s: restarting', READ_FAIL_S)
            self.exit(5)
            return
        # Any notification since the last miss shows the stream works: "in a row" means just that.
        if (self.missed or self.resubscribed) and self.last_push > self.last_miss:
            self.missed, self.resubscribed = 0, False
        if changed and self.unconfirmed is None:
            # From when the read started: a notification that came while it waited still counts.
            self.unconfirmed = now if started is None else started
        if self.unconfirmed is None:
            return
        # A notification shortly before or after the change accounts for it (a dimmer still
        # ramping when the notified read happened, say).
        if self.last_push >= self.unconfirmed - MISSED_PUSH_S:
            self.unconfirmed = None
        elif now - self.unconfirmed > MISSED_PUSH_S:
            self.unconfirmed = None
            self.missed += 1
            self.last_miss = now
            log.debug('a change came without a bus notification (%d in a row)', self.missed)
            if self.missed < MISSED_PUSHES:
                return
            self.missed = 0
            if not self.resubscribed:
                log.warning('%d changes in a row came without a bus notification: subscribing again', MISSED_PUSHES)
                self.resubscribed = True
                background(self._subscribe(), 'resubscribe')
            else:
                log.error('bus notifications still missing after subscribing again: restarting')
                self.exit(3)

    async def set(self, load_id, values):
        await self._write(load_id, values, self._own)

    async def mesh_set(self, name, values, switch=None):
        """Tells the panel a switch light's new state: only on/intensity, only on the one mesh light
        with that name whose "on" and "intensity" the panel marks settable. The panel's own mesh
        control then follows, so the panel screens and the Brilliant app agree with the switch.
        Returns how long the lookup and the write took (milliseconds), for the plugin's timing log."""
        key = (name, switch)
        t0 = time.monotonic()
        found = self._mesh_light_ids.get(key)  # found and checked a short while ago: skips a read of the whole bus
        pid = found[0] if found and t0 - found[1] < MESH_ID_TTL_S else None
        if pid is None:
            try:
                async with self.read_lock:
                    device = await asyncio.wait_for(self._obs.get_device('ble_mesh'), 3)
            except asyncio.TimeoutError:
                raise RuntimeError('the panel did not answer in time')
            if switch:
                # By the switch's name in the Brilliant app, through the start of its id: no mesh light name.
                _sid, pid, why = find_switch_entries(device, switch)
                if pid is not None:
                    variables = getattr(device.peripherals[pid], 'variables', None) or {}
                    if not all(k in variables and getattr(variables[k], 'externally_settable', False) for k in MESH_LIGHT_KEYS):
                        pid, why = None, 'the light of "%s" has no settable on and intensity' % switch
                if pid is None:
                    # Not found by id: the older way, by the light's name, before giving up.
                    by_name, why_name = find_mesh_light(device, name)
                    if by_name is not None:
                        pid = by_name
                    else:
                        why = '%s; and by its name: %s' % (why, why_name)
            else:
                pid, why = find_mesh_light(device, name)
            if pid is None:
                raise RuntimeError(why)
            self._mesh_light_ids[key] = (pid, t0)
        t1 = time.monotonic()
        try:
            await self._write(pid, values, 'ble_mesh', own=False)
        except Exception:
            self._mesh_light_ids.pop(key, None)  # look it up afresh next time
            raise
        t2 = time.monotonic()
        return {'read': int((t1 - t0) * 1000), 'write': int((t2 - t1) * 1000)}

    async def mesh_config(self, name, key, value):
        """Changes one setting of the panel's stored copy of a mesh switch, found by the switch's
        name in the Brilliant app and the start of its id. Only the settings in MESH_CONFIG_KEYS, only
        within their ranges, only where the panel marks the variable settable; read back after."""
        spec, why = check_mesh_config(name, key, value)
        if spec is None:
            raise RuntimeError(why)
        entry, variable, low, high = spec

        async def read():
            try:
                async with self.read_lock:
                    return await asyncio.wait_for(self._obs.get_device('ble_mesh'), 3)
            except asyncio.TimeoutError:
                raise RuntimeError('the panel did not answer in time')

        device = await read()
        switch_id, light_id, why = find_switch_entries(device, name)
        if switch_id is None:
            raise RuntimeError(why)
        pid = light_id if entry == 'light' else switch_id
        if pid is None:
            raise RuntimeError('the panel has no light entry for "%s"' % name)
        variables = getattr(device.peripherals[pid], 'variables', None) or {}
        if key in ('dimMin', 'dimMax'):
            if str(getattr(variables.get('dimmable'), 'value', '0')) != '1':
                raise RuntimeError('"%s" is not a dimmable light' % name)
            other = variables.get('maximum_dim_level' if key == 'dimMin' else 'minimum_dim_level')
            try:
                other_value = int(str(getattr(other, 'value', '')))
            except ValueError:
                raise RuntimeError('the other end of the dim range is not readable')
            if (key == 'dimMin' and value >= other_value) or (key == 'dimMax' and value <= other_value):
                raise RuntimeError('the minimum must stay below the maximum (now %d)' % other_value)
        var = variables.get(variable)
        if var is None or not getattr(var, 'externally_settable', False):
            raise Refusal('the panel does not let "%s" be changed' % variable, 'not_writable')
        try:
            before = int(str(getattr(var, 'value', '')))
        except ValueError:
            before = None
        await self._write(pid, {variable: str(value)}, 'ble_mesh', own=False)
        now_value = None
        for attempt in range(3):  # the panel may take a moment to show its own change
            after = await read()
            now = getattr(after.peripherals.get(pid), 'variables', {}).get(variable)
            try:
                now_value = int(str(getattr(now, 'value', '')))
            except ValueError:
                now_value = None
            if now_value == value:
                break
            await asyncio.sleep(0.4)
        if now_value != value:
            if before is not None and now_value != before:
                # It did not show as changed (or was unreadable): put the old value back, and say what is known.
                try:
                    await self._write(pid, {variable: str(before)}, 'ble_mesh', own=False)
                except Exception as e:
                    log.warning('could not put %s back to %s: %s', variable, before, e)
                    raise RuntimeError('the panel did not confirm the change and the old value (%d) could not be put back: check it in the Brilliant app' % before)
                raise RuntimeError('the panel did not confirm the change, so the old value (%d) was put back' % before)
            raise RuntimeError('the panel kept %s' % ('its old value' if now_value is None else now_value))
        return {'before': before, 'now': now_value}

    async def own_config(self, key, value):
        """Changes one setting of the panel itself (see OWN_CONFIG_KEYS): only within its range, only where
        the panel marks the variable settable; read back after, and put back if it did not take. One at a time."""
        spec, why = check_own_config(key, value)
        if spec is None:
            raise RuntimeError(why)
        async with self.own_lock:
            return await self._own_config(spec, key, value)

    async def load_config(self, load, key, value):
        """Changes the dim range (lowest or highest level) of one of the panel's own dimmable lights (see
        LOAD_CONFIG_KEYS): the light must be a LIGHT entry that dims, the new end must stay on its side of the other
        end, the panel must mark the variable settable; read back after, and put back if it did not take."""
        spec, why = check_load_config(load, key, value)
        if spec is None:
            raise RuntimeError(why)
        async with self.own_lock:
            try:
                async with self.read_lock:
                    device = await asyncio.wait_for(self._obs.get_device(self._own), 3)
            except asyncio.TimeoutError:
                raise RuntimeError('the panel did not answer in time')
            p = (getattr(device, 'peripherals', None) or {}).get(load)
            if p is None or getattr(p, 'peripheral_type', None) != LIGHT:
                raise RuntimeError('the panel has no light "%s"' % load)
            if str(getattr(((getattr(p, 'variables', None) or {}).get('dimmable')), 'value', '0')) != '1':
                raise RuntimeError('this light does not dim')
            return await self._own_config(spec, key, value)

    async def _own_config(self, spec, key, value):
        entry, variable, low, high = spec

        async def read():
            try:
                async with self.read_lock:
                    return await asyncio.wait_for(self._obs.get_device(self._own), 3)
            except asyncio.TimeoutError:
                raise RuntimeError('the panel did not answer in time')

        def number(device, name):
            peripheral = (getattr(device, 'peripherals', None) or {}).get(entry)
            var = (getattr(peripheral, 'variables', None) or {}).get(name)
            try:
                return var, int(str(getattr(var, 'value', '')).strip())
            except ValueError:
                return var, None

        device = await read()
        var, before = number(device, variable)
        if var is None or not getattr(var, 'externally_settable', False):
            raise Refusal('the panel does not let "%s" be changed' % variable, 'not_writable')
        if before is None:
            raise Refusal('the panel did not show "%s"' % variable, 'not_shown')
        if key in ('motionLow', 'motionHigh'):
            _, other = number(device, 'pir_motion_detection_high_threshold' if key == 'motionLow' else 'pir_motion_detection_low_threshold')
            if other is None:
                raise RuntimeError('the other motion threshold is not readable')
            if (key == 'motionLow' and value >= other) or (key == 'motionHigh' and value <= other):
                raise RuntimeError('"no motion below" must stay below "motion above" (the other is now %d)' % other)
        if key in ('dimMin', 'dimMax'):
            _, other = number(device, 'maximum_dim_level' if key == 'dimMin' else 'minimum_dim_level')
            if other is None:
                raise RuntimeError('the other end of the dim range is not readable')
            if (key == 'dimMin' and value >= other) or (key == 'dimMax' and value <= other):
                raise RuntimeError('the lowest level must stay below the highest (the other is now %d)' % other)
        await self._write(entry, {variable: str(value)}, self._own, own=False)
        now_value = None
        unreadable = False
        for attempt in range(4):  # the panel may take a moment to show its own change
            await asyncio.sleep(0.4)
            try:
                _, now_value = number(await read(), variable)
                unreadable = False
            except RuntimeError:
                now_value = None
                unreadable = True
            if now_value == value:
                break
        if now_value == value:
            return {'before': before, 'now': now_value}
        # It did not show as changed (or could not be read): put the old value back, and say what is known.
        try:
            await self._write(entry, {variable: str(before)}, self._own, own=False)
        except Exception as e:
            log.warning('could not put %s back to %s: %s', variable, before, e)
            raise RuntimeError('the panel did not confirm the change and the old value (%d) could not be put back: check it in the Brilliant app' % before)
        if unreadable:
            raise RuntimeError('the panel did not answer when checking, so the old value (%d) was put back' % before)
        raise RuntimeError('the panel kept %s' % ('its old value' if now_value is None else now_value))

    async def _write(self, load_id, values, device_id, own=True):
        # One write at a time, as brilliant-mqtt does. Never cancel the panel library's call (it may
        # hold internal locks): wait for it with a deadline and let a late one finish on its own.
        # Only this panel's own lights count towards restarting the agent: a mesh update that is
        # never confirmed must not restart the agent the panel's own lights depend on.
        async with self.write_lock:
            call = asyncio.ensure_future(self._obs.request_set_variables_in_peripheral(load_id, values, device_id=device_id))
            call.set_name('write')
            call.add_done_callback(report)
            try:
                response = await asyncio.wait_for(asyncio.shield(call), WRITE_TIMEOUT_S)
                if own:
                    self.write_timeouts = 0
                log.debug('write %s %s: %r', load_id, values, response)
            except asyncio.TimeoutError:
                if own:
                    self.write_timeouts += 1
                    if self.write_timeouts >= 3:
                        log.error('three bus writes in a row timed out: restarting')
                        self.exit(4)
                raise RuntimeError('the panel did not confirm in time')
        self.refresh_soon(0.3)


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
            'motionLevel': None,
        }
        self.writes = []
        self.mesh_writes = []
        self.mesh_config_writes = []
        self.load_config_writes = []
        self.own_config_writes = []

    async def start(self):
        pass

    async def poll(self):
        while True:
            await asyncio.sleep(3600)

    async def details(self):
        return {
            'sensor': {'low': 14.0, 'high': 25.0, 'level': 7.0, 'levelOn': False, 'screen': True, 'lights': False},
            'temps': {'cpu': 39.0, 'faceplateMin': 34.4, 'faceplateMax': 41.9, 'modules': [{'name': 'Test Light', 'c': 44.3}, {'name': 'Test Lamp', 'c': 37.9}]},
            'meshLights': [{'name': 'Test Mesh', 'low': 20, 'high': 70, 'lowSet': True, 'highSet': True}],
            'lightMotion': [{'switch': 'Test Mesh', 'light': 'Test Mesh', 'host': 'Test Mesh', 'on': True, 'off': True, 'seconds': 300, 'limited': False, 'window': None}],
            'panelAll': [{'device': 'own', 'id': 'faceplate_peripheral', 'name': 'Faceplate', 'vars': [{'k': 'pir_motion_detection_low_threshold', 'v': '14', 's': False}]}],
            'meshAll': [{'device': 'ble_mesh', 'id': 'x1', 'name': 'Test Mesh', 'vars': [{'k': 'motion_low_threshold', 'v': '20', 's': True}]}],
        }

    async def mesh_set(self, name, values, switch=None):
        if switch is not None and switch != 'Test Switch':
            raise RuntimeError('the panel has no switch called "%s"' % switch)
        if switch is None and name != 'Test Mesh':
            raise RuntimeError('the panel has no mesh light called "%s"' % name)
        self.mesh_writes.append((name, dict(values)))
        return {'read': 1, 'write': 2}

    async def mesh_config(self, name, key, value):
        spec, why = check_mesh_config(name, key, value)
        if spec is None:
            raise RuntimeError(why)
        if name != 'Test Switch':
            raise RuntimeError('the panel has no switch called "%s"' % name)
        self.mesh_config_writes.append((name, key, value))
        return {'before': 20, 'now': value}

    async def own_config(self, key, value):
        spec, why = check_own_config(key, value)
        if spec is None:
            raise RuntimeError(why)
        self.own_config_writes.append((key, value))
        return {'before': 16, 'now': value}

    async def load_config(self, load, key, value):
        spec, why = check_load_config(load, key, value)
        if spec is None:
            raise RuntimeError(why)
        if load != 'gangbox_peripheral_0':
            raise RuntimeError('the panel has no light "%s"' % load)
        self.load_config_writes.append((load, key, value))
        return {'before': 200, 'now': value}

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
        if 'motionLevel' in change:
            changed['motionLevel'] = change['motionLevel']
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


def is_hex(value, length):
    return isinstance(value, str) and len(value) == length and set(value) <= HEX


class Session:
    """One authenticated connection: challenge-response, then MAC'd, numbered messages."""

    def __init__(self, reader, writer, token):
        self.reader = reader
        self.writer = writer
        self.token = token
        self.key = None
        self.out_n = 0
        self.in_n = 0

    async def line(self, timeout):
        raw = await asyncio.wait_for(self.reader.readline(), timeout)
        if not raw:
            raise ConnectionError('closed')
        msg = json.loads(raw)
        if not isinstance(msg, dict):
            raise ValueError('not a JSON object')
        return msg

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
        msg = await self.line(HANDSHAKE_S)
        nc, auth = msg.get('nonce'), msg.get('auth')
        if not is_hex(nc, 32) or not is_hex(auth, 64):
            raise PermissionError('bad handshake')
        if not hmac.compare_digest(auth, mac(self.token, 'client|%s|%s' % (ns, nc))):
            await asyncio.sleep(1)  # slows down guessing
            self.write_raw({'error': 'auth'})
            raise PermissionError('wrong token')
        self.write_raw({'auth': mac(self.token, 'server|%s|%s' % (nc, ns))})
        self.key = hmac.new(self.token, ('session|%s|%s' % (ns, nc)).encode(), hashlib.sha256).digest()

    async def receive(self):
        msg = await self.line(IDLE_S)
        n, b, m = msg.get('n'), msg.get('b'), msg.get('mac')
        if not isinstance(n, int) or isinstance(n, bool) or not isinstance(b, str) or not is_hex(m, 64):
            raise PermissionError('bad message')
        if not hmac.compare_digest(m, mac(self.key, 'p|%d|%s' % (n, b))) or n != self.in_n + 1:
            raise PermissionError('message failed its check')
        self.in_n = n
        body = json.loads(b)
        if not isinstance(body, dict):
            raise ValueError('not a JSON object')
        return body


def same_address(addr):
    """One spelling per address: IPv4 seen through an IPv6 socket (::ffff:a.b.c.d) as plain IPv4,
    IPv6 in its short form, any zone (%eth0) dropped."""
    try:
        ip = ipaddress.ip_address(str(addr).split('%', 1)[0])
    except ValueError:
        return str(addr)
    mapped = getattr(ip, 'ipv4_mapped', None)
    return str(mapped or ip)


class Agent:
    def __init__(self, bus, token, fake=False, allow=None):
        self.bus = bus
        self.token = token
        self.fake = fake
        # Addresses allowed to connect (the Homebridge computer, set at install); empty: any.
        self.allow = {same_address(a) for a in allow or []}
        self.sessions = set()
        self.tasks = set()  # background mesh requests, kept so they aren't dropped
        self.handshakes = 0
        self.handshakes_by_ip = {}
        bus.on_change = self.changed

    def state_body(self):
        return {'ev': 'state', 'panel': self.bus.panel, 'loads': self.bus.snapshot['loads'], 'motion': self.bus.snapshot['motion'],
                'motionLevel': self.bus.snapshot.get('motionLevel')}

    def changed(self, snapshot):
        body = self.state_body()
        for s in list(self.sessions):
            try:
                s.send(body)
            except Exception:
                self.sessions.discard(s)

    async def handle(self, reader, writer):
        peer = writer.get_extra_info('peername')
        who = same_address(peer[0]) if peer else '?'
        s = None
        try:
            if self.allow and who not in self.allow:
                throttled(logging.WARNING, 'refused:%s' % who, 'refused a connection from %s: only %s may connect (reinstall the agent if Homebridge moved)', who, ', '.join(sorted(self.allow)))
                return
            if len(self.sessions) >= MAX_CLIENTS or self.handshakes >= MAX_HANDSHAKES or self.handshakes_by_ip.get(who, 0) >= MAX_HANDSHAKES_PER_IP:
                throttled(logging.WARNING, 'busy:%s' % who, 'refused a connection from %s: too many connections at once', who)
                return
            self.handshakes += 1
            self.handshakes_by_ip[who] = self.handshakes_by_ip.get(who, 0) + 1
            try:
                s = Session(reader, writer, self.token)
                await s.handshake()
            finally:
                self.handshakes -= 1
                left = self.handshakes_by_ip.get(who, 1) - 1
                if left > 0:
                    self.handshakes_by_ip[who] = left
                else:
                    self.handshakes_by_ip.pop(who, None)
            if len(self.sessions) >= MAX_CLIENTS:
                return
            log.info('plugin connected from %s', who)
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
            throttled(logging.WARNING, 'drop:%s' % who, 'dropped a connection from %s: %s', who, e)
        except Exception as e:
            throttled(logging.WARNING, 'error:%s' % who, 'connection from %s failed: %s', who, e)
        finally:
            if s is not None:
                self.sessions.discard(s)
            try:
                writer.close()
            except Exception:
                pass

    async def mesh_op(self, s, op, body):
        req_id = body.get('id')
        error = None
        done = None
        timing = None
        try:
            if op == 'mesh_set':
                values, error = check_mesh_set(body.get('name'), body.get('on'), body.get('level'))
                if error is None:
                    switch = body.get('switch')
                    if switch is not None and (not isinstance(switch, str) or not switch.strip() or len(switch) > MESH_NAME_MAX):
                        raise RuntimeError('bad switch name')
                    timing = await self.bus.mesh_set(body['name'].strip(), values, switch.strip() if isinstance(switch, str) else None)
            elif op == 'own_config':
                spec, error = check_own_config(body.get('key'), body.get('value'))
                if error is None:
                    done = await self.bus.own_config(body['key'], body['value'])
            elif op == 'load_config':
                spec, error = check_load_config(body.get('load'), body.get('key'), body.get('value'))
                if error is None:
                    done = await self.bus.load_config(body['load'], body['key'], body['value'])
            else:
                spec, error = check_mesh_config(body.get('name'), body.get('key'), body.get('value'))
                if error is None:
                    done = await self.bus.mesh_config(body['name'].strip(), body['key'], body['value'])
        except Exception as e:
            error = str(e) or 'failed'
            code = getattr(e, 'code', None) if isinstance(e, Refusal) else None
        else:
            code = 'unsupported' if error == UNSUPPORTED else None
        reply = {'ev': 'result', 'id': req_id, 'ok': error is None}
        if error and code:
            reply['code'] = code
        if error is None and timing:
            reply['ms'] = timing
        if error:
            reply['error'] = error
        elif done:
            reply['value'] = done['now']
            reply['before'] = done['before']
        try:
            s.send(reply)
        except Exception:
            pass  # the connection went away meanwhile

    async def request(self, s, body):
        op = body.get('op')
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
        elif op in ('mesh_set', 'mesh_config', 'own_config', 'load_config'):
            # Slow (a read, a write, a read): run alongside, so the panel's own lights on this connection aren't held up.
            task = asyncio.ensure_future(self.mesh_op(s, op, body))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)
        elif op == 'details':
            req_id = body.get('id')
            try:
                data = await self.bus.details()
                s.send({'ev': 'details', 'id': req_id, 'ok': True, 'data': data})
            except Exception as e:
                s.send({'ev': 'details', 'id': req_id, 'ok': False, 'error': str(e) or 'failed'})
        elif op == 'fake' and self.fake:
            self.bus.external(body.get('change') or {})
        else:
            s.send({'ev': 'error', 'message': 'unknown request'})


def read_token(path):
    with open(path) as f:
        text = f.read().strip().lower()
    if not is_hex(text, 64):
        raise ValueError('the token file must hold 64 hex characters')
    if os.stat(path).st_mode & 0o077:
        log.warning('the token file can be read by other users: chmod 600 %s', path)
    return bytes.fromhex(text)


async def run(args):
    token = read_token(args.token_file)
    bus = FakeBus() if args.fake_bus else RealBus()
    await bus.start()
    agent = Agent(bus, token, fake=args.fake_bus, allow=args.allow)
    server = await asyncio.start_server(agent.handle, args.host, args.port, limit=MAX_LINE)
    log.info('listening on port %d (%d loads)', args.port, len(bus.snapshot['loads']))
    async with server:
        await asyncio.gather(server.serve_forever(), bus.poll())


def main(argv=None):
    ap = argparse.ArgumentParser(description='Brilliant panel agent for homebridge-brilliant-local')
    ap.add_argument('--port', type=int, default=DEFAULT_PORT)
    ap.add_argument('--host', default='0.0.0.0')
    ap.add_argument('--token-file', default='/var/brilliant-local-agent/token')
    ap.add_argument('--allow', action='append', default=[], metavar='ADDRESS',
                    help='only this address may connect (repeatable; the installer sets the Homebridge computer)')
    ap.add_argument('--allow-any', action='store_true',
                    help='let any address connect (not recommended: the traffic is signed but not encrypted; the installer never sets this)')
    ap.add_argument('--fake-bus', action='store_true', help='a simulated panel, for tests')
    args = ap.parse_args(argv)
    if not args.allow and not args.allow_any and not args.fake_bus:
        ap.error('--allow ADDRESS is needed (the Homebridge computer; the installer sets it), or --allow-any to let any address connect')
    for a in args.allow:
        try:
            ipaddress.ip_address(a)
        except ValueError:
            ap.error('--allow needs an IP address, not %r' % a)
    logging.basicConfig(level=logging.INFO, format='%(name)s: %(message)s', stream=sys.stderr)
    try:
        asyncio.run(run(args))
    except (OSError, ValueError, RuntimeError) as e:
        log.error('%s', e)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
