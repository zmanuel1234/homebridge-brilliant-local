# Writes homebridge-brilliant-local's keys file: the mesh keys and the list of Brilliant switches
# (mesh address, name in the app, light or companion, and whether its motion sensor is set up in
# Brilliant), as JSON on stdout. Runs once on one of your
# own panels, as root (see the README); read-only there: it reads the panel's saved state and asks
# its message bus for the switches' names, and changes nothing. Only a summary without keys goes
# to stderr. Runs on the panel's own Python (3.10 today; 3.9 or later).
import asyncio, base64, glob, json, os, re, secrets, signal, struct, sys
def fail(msg):
    sys.stderr.write(msg + '\n'); sys.stderr.flush(); os._exit(1)   # never waits for library threads
signal.signal(signal.SIGALRM, lambda *a: fail('timed out; nothing written'))
signal.alarm(60)
OUT = os.dup(1); os.dup2(2, 1)   # anything else printing goes to stderr; only the final JSON reaches stdout
STATE_DIR = os.environ.get('BRILLIANT_STATE_DIR', '/var/brilliant')   # changed only by the tests
files = glob.glob(STATE_DIR + '/*.history/*/20200923')
if not files: fail('no saved state found on this panel')
f = max(files, key=os.path.getmtime)
d = base64.b64decode(re.sub(rb'[^A-Za-z0-9+/]', b'', open(f, 'rb').read()) + b'==')
I = lambda b, i, n, fmt: (struct.unpack(fmt, b[i:i+n])[0], i+n)
def read(b, i, t):
    if t in (2, 3): return b[i], i+1
    if t == 6: return I(b, i, 2, '>h')
    if t == 8: return I(b, i, 4, '>i')
    if t in (4, 10): return I(b, i, 8, '>q')
    if t == 11:
        n, i = I(b, i, 4, '>i')
        if n < 0 or i + n > len(b): raise ValueError('bad length')
        return b[i:i+n], i+n
    if t == 12:
        out = {}
        while True:
            ft = b[i]; i += 1
            if ft == 0: return out, i
            fid, i = I(b, i, 2, '>h'); out[fid], i = read(b, i, ft)
    if t in (14, 15):
        et = b[i]; n, i = I(b, i+1, 4, '>i'); out = []
        if n < 0 or n > len(b): raise ValueError('bad length')
        for _ in range(n): x, i = read(b, i, et); out.append(x)
        return out, i
    if t == 13:
        kt, vt = b[i], b[i+1]; n, i = I(b, i+2, 4, '>i'); out = {}
        if n < 0 or n > len(b): raise ValueError('bad length')
        for _ in range(n): k, i = read(b, i, kt); v, i = read(b, i, vt); out[k] = v
        return out, i
    raise ValueError(t)
def var(name):
    n = name.encode()
    for m in re.finditer(rb'\x0b\x00\x01' + struct.pack('>i', len(n)) + re.escape(n) + rb'\x0b\x00\x02', d):
        L, j = I(d, m.end(), 4, '>i'); yield d[j:j+L]
def keylist(v):
    raw = base64.b64decode(v + b'=' * (-len(v) % 4)); return read(raw, 0, 12)[0].get(1, [])
def hexkey(k):
    if isinstance(k, bytes) and re.fullmatch(rb'[0-9a-fA-F]{32}', k): return k.decode().lower()
    if isinstance(k, bytes) and len(k) == 16: return k.hex()
    fail('unexpected key format, length %d' % (len(k) if k else 0))
nets = {(x.get(1), x.get(2)) for v in var('net_keys') for x in keylist(v)}
apps = {(x.get(1), x.get(2), x.get(3)) for v in var('app_keys') for x in keylist(v)}
ivs = sorted({int(v) for v in var('iv_index') if v.strip().isdigit()})
if len(nets) != 1 or len(apps) != 1: fail(f'expected 1 net key and 1 app key, found {len(nets)} and {len(apps)}')
if len(ivs) != 1: fail(f'expected one IV index, found {ivs}')
(ni, nk), (ai, ab, ak) = nets.pop(), apps.pop()
out = {'net_key_index': ni, 'net_key': hexkey(nk), 'app_key_index': ai, 'app_bound_net_index': ab,
       'app_key': hexkey(ak), 'iv_index': ivs[0]}

# ---- the switches: mesh address and type from each saved mesh_device record
ROLES = {27: 'light', 45: 'light', 46: 'companion'}   # LIGHT, GENERIC_ON_OFF, ALWAYS_ON
def struct_of(raw):
    for cand in (raw, None):
        try:
            if cand is None:
                cand = base64.b64decode(raw + b'=' * (-len(raw) % 4))
            v, end = read(cand, 0, 12)
            if end == len(cand) and v: return v
        except Exception:
            pass
    return None
switches, conflicts = {}, set()
for name in sorted(set(re.findall(rb'mesh_device:[0-9a-f]{32}', d))):
    dev_id = name.split(b':')[1].decode()
    for m in re.finditer(re.escape(name), d):
        rec = None
        for k in range(0, 13):
            try:
                L, j = I(d, m.end() + k, 4, '>i')
            except struct.error:
                break
            if 2 <= L <= len(d) - j:
                rec = struct_of(d[j:j+L])
                if rec is not None: break
        if rec is None: continue
        try:
            role = ROLES.get(rec.get(3))
            settings = rec.get(6) if isinstance(rec.get(6), dict) else {}
            raw = settings.get(b'mesh_elements', b'')
            elements = (struct_of(raw) if isinstance(raw, bytes) else None) or {}
            lst = elements.get(1)
            first = lst[0] if isinstance(lst, list) and lst else None
            address = first.get(2) if isinstance(first, dict) else None
        except Exception:
            continue
        if role and isinstance(address, int) and 1 <= address <= 0x7FFF:
            found = {'address': address, 'role': role}
            if switches.setdefault(dev_id, found) != found: conflicts.add(dev_id)
for dev_id in conflicts: del switches[dev_id]

# ---- their names, from the panel's message bus (the ble_mesh virtual device)
async def names():
    import lib.protocol.message_bus_peer_service as mbps
    from lib.protocol.processor import SinglePeerProcessor
    from lib.message_bus_api.observer_interface import RPCObserver
    class Obs(RPCObserver):
        async def handle_notification(self, notification):
            pass
    loop = asyncio.get_running_loop()
    obs = Obs(loop)
    proc = SinglePeerProcessor(socket_path='/var/run/brilliant/server_socket', my_name='bl-extract-' + secrets.token_hex(4),
                               handler=mbps.PeripheralServer(obs), client_class=mbps.MessageBusClient, loop=loop)
    await proc.start()
    for _ in range(40):
        if proc.is_connected(): break
        await asyncio.sleep(0.25)
    await obs.start(proc, None)
    dev = await asyncio.wait_for(obs.get_device('ble_mesh'), 10)
    found, motion, switch_named = {}, {}, {}
    for pid, p in (dev.peripherals or {}).items():
        v = p.variables or {}
        m = re.search(r'[0-9a-f]{32}$', str(pid).lower())
        name = getattr(v.get('display_name'), 'value', None)
        if m and isinstance(name, str):
            if str(pid).startswith('switch_config:'):
                # the switch's own name in the Brilliant app (the light's name is on the light's own entry)
                switch_named[m.group(0)] = switch_named.get(m.group(0)) or name.strip()
                found.setdefault(m.group(0), '')   # listed even with no light name
            else:
                # listed even with an empty name (kept, unnamed); a non-empty name wins
                found[m.group(0)] = found.get(m.group(0)) or name.strip()
        # A switch's motion sensor only reports when, in Brilliant, its motion controls a light:
        # its settings then have a "light_config:ble_mesh:<light id>" entry
        if m and str(pid).startswith('switch_config:'):
            motion[m.group(0)] = any(str(k).startswith('light_config:') for k in v)
    return found, motion, switch_named
try:
    app_names, motion_set, switch_names = asyncio.run(asyncio.wait_for(names(), 20))
except Exception as e:
    # Without the bus, removed switches can't be told apart from current ones: a removed switch's
    # old address could now belong to something else, so nothing is written.
    fail('could not read the switch list from the panel (%s); nothing written. Try again in a minute.' % type(e).__name__)

# Only the switches the bus knows: saved records of removed switches stay out.
if switches and not set(switches) & set(app_names):
    fail('the panel\'s switch list matched none of its saved switches; nothing written')
kept = {i: x for i, x in switches.items() if i in app_names}
def entry(i, x):
    # name: the light's name (a companion's is made from it); switch: the switch's own name in the app
    e = {'address': x['address'], 'name': app_names.get(i) or switch_names.get(i) or None, 'role': x['role']}
    if switch_names.get(i) and switch_names[i] != e['name']: e['switch'] = switch_names[i]   # only when it differs
    if i in motion_set: e['motion'] = motion_set[i]   # left out when the panel doesn't say
    return e
out['devices'] = sorted((entry(i, x) for i, x in kept.items()), key=lambda x: x['address'])
if len({x['address'] for x in out['devices']}) != len(out['devices']):
    fail('two switches share a mesh address; nothing written')
text = json.dumps(out).encode()
signal.alarm(0)
while text: text = text[os.write(OUT, text):]
os.close(OUT)
print('%d switches:' % len(out['devices']), file=sys.stderr)
for x in out['devices']:
    m = {True: '  motion set up', False: '  no motion in Brilliant'}.get(x.get('motion'), '')
    sw = ('  switch: ' + x['switch']) if x.get('switch') else ''
    print('  %5d  %-9s  %s%s%s' % (x['address'], x['role'], x['name'] or '(no name)', sw, m), file=sys.stderr)
if len(kept) < len(switches):
    print('skipped %d saved switch record(s) the bus does not list (removed switches)' % (len(switches) - len(kept)), file=sys.stderr)
if conflicts:
    print('skipped %d switch(es) with conflicting saved addresses' % len(conflicts), file=sys.stderr)
missing = [n for i, n in app_names.items() if i not in switches and n]

if missing: print('the bus lists %d switch(es) with no saved address: %s' % (len(missing), ', '.join(sorted(missing))), file=sys.stderr)
sys.stderr.flush()
os._exit(0)   # the bus library may leave threads running
