# Builds a made-up panel saved state (Thrift binary, base64) shaped like a real panel's, for
# tools/extract-mesh.py's tests: mesh keys, two switches, a panel (type 19) and a removed switch.
# Usage: make_snapshot.py <dir> raw|b64   (whether each mesh_device record is stored raw or as base64)
import base64, struct, os, sys
def s(b): return struct.pack('>i', len(b)) + b
def field(t, fid, payload): return bytes([t]) + struct.pack('>h', fid) + payload
def st(*fields): return b''.join(fields) + b'\x00'
def lst(et, items): return bytes([et]) + struct.pack('>i', len(items)) + b''.join(items)
def mp(kt, vt, pairs): return bytes([kt, vt]) + struct.pack('>i', len(pairs)) + b''.join(k + v for k, v in pairs)
def var(name, value): return field(11, 1, s(name.encode())) + field(11, 2, s(value))
def keystruct(entries): return base64.b64encode(st(field(15, 1, lst(12, entries))))
def elements(addr): return base64.b64encode(st(field(15, 1, lst(12, [st(field(8, 1, struct.pack('>i', 0)), field(8, 2, struct.pack('>i', addr)))]))))
def record(t, addr, b64):
    settings = [(s(b'device_key'), s(b'ab' * 16)), (s(b'mesh_elements'), s(elements(addr)))]
    r = st(field(11, 1, s(b'')), field(8, 3, struct.pack('>i', t)), field(13, 6, mp(11, 11, settings)))
    return base64.b64encode(r) if b64 else r
ids = {'a' * 31 + str(n): n for n in range(10)}
devs = [(ids['a'*31+'1'], 27, 31), (ids['a'*31+'2'], 46, 52), (ids['a'*31+'3'], 19, 5), (ids['a'*31+'4'], 27, 77)]
blob = b'junk'
blob += var('net_keys', keystruct([st(field(8, 1, struct.pack('>i', 0)), field(11, 2, s(b'11' * 16)))]))
blob += var('app_keys', keystruct([st(field(8, 1, struct.pack('>i', 0)), field(8, 2, struct.pack('>i', 0)), field(11, 3, s(bytes(range(16)))))]))
blob += var('iv_index', b'7')
b64 = sys.argv[2] == 'b64'
for n, t, a in devs:
    name = ('mesh_device:' + 'a' * 31 + str(n)).encode()
    blob += field(11, 1, s(name)) + field(11, 2, s(record(t, a, b64)))
    blob += field(11, 1, s(name)) + field(11, 2, s(record(t, a, b64)))   # repeated history entry
os.makedirs(sys.argv[1] + '/x.history/y', exist_ok=True)
open(sys.argv[1] + '/x.history/y/20200923', 'wb').write(base64.b64encode(blob))
