#!/usr/bin/env python3
# The proven mesh code from the author's Raspberry Pi test scripts (mesh_test.py, sniff.py),
# which controlled real Brilliant switches on Nov 28 2026, turned into functions. It generates
# test/vectors/mesh-vectors.json, which the TypeScript tests must match byte for byte.
# Keys here are the Bluetooth Mesh specification's published sample keys, never real ones.
#   python3 test/vectors/reference.py > test/vectors/mesh-vectors.json   (needs: cryptography)
import json, sys
from cryptography.hazmat.primitives import cmac
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESCCM

def cm(k, m): c = cmac.CMAC(algorithms.AES(k)); c.update(m); return c.finalize()
def ecb(k, m): x = Cipher(algorithms.AES(k), modes.ECB()).encryptor(); return x.update(m) + x.finalize()
def s1(m): return cm(bytes(16), m)
def k2(n, p=b'\x00'):
    t = cm(s1(b'smk2'), n); t1 = cm(t, p + b'\x01'); t2 = cm(t, t1 + p + b'\x02'); t3 = cm(t, t2 + p + b'\x03')
    return t1[15] & 0x7f, t2, t3
def k4(n): return cm(cm(s1(b'smk4'), n), b'id6\x01')[15] & 0x3f

# mesh_test.py build(), with the key material and addresses as parameters.
def build(netkey, appkey, iv, src, ttl, access, seq, dst):
    NID, EK, PK = k2(netkey); AID = k4(appkey); IVB = iv.to_bytes(4, 'big')
    an = b'\x01\x00' + seq.to_bytes(3, 'big') + src.to_bytes(2, 'big') + dst.to_bytes(2, 'big') + IVB
    ltp = bytes([0x40 | AID]) + AESCCM(appkey, tag_length=4).encrypt(an, access, None)
    nn = bytes([0x00, ttl]) + seq.to_bytes(3, 'big') + src.to_bytes(2, 'big') + b'\x00\x00' + IVB
    enc = AESCCM(EK, tag_length=4).encrypt(nn, dst.to_bytes(2, 'big') + ltp, None)
    pecb = ecb(PK, bytes(5) + IVB + enc[:7])
    hdr = bytes([ttl]) + seq.to_bytes(3, 'big') + src.to_bytes(2, 'big')
    return bytes([((iv & 1) << 7) | NID]) + bytes(a ^ b for a, b in zip(hdr, pecb)) + enc

# A segmented access message, built per the specification (the Pi scripts only received these;
# sniff.py's segment() is the proven receiving side, used below to check them).
def build_segmented(netkey, appkey, iv, src, ttl, access, seq, dst, szmic=0):
    NID, EK, PK = k2(netkey); AID = k4(appkey); IVB = iv.to_bytes(4, 'big')
    an = bytes([0x01, szmic << 7]) + seq.to_bytes(3, 'big') + src.to_bytes(2, 'big') + dst.to_bytes(2, 'big') + IVB
    upper = AESCCM(appkey, tag_length=8 if szmic else 4).encrypt(an, access, None)
    chunks = [upper[i:i+12] for i in range(0, len(upper), 12)]
    segn = len(chunks) - 1; seqzero = seq & 0x1fff; out = []
    for sego, chunk in enumerate(chunks):
        s = seq + sego
        ltp = bytes([0x80 | 0x40 | AID, (szmic << 7) | (seqzero >> 6), ((seqzero & 0x3f) << 2) | (sego >> 3), ((sego & 0x07) << 5) | segn]) + chunk
        nn = bytes([0x00, ttl]) + s.to_bytes(3, 'big') + src.to_bytes(2, 'big') + b'\x00\x00' + IVB
        enc = AESCCM(EK, tag_length=4).encrypt(nn, dst.to_bytes(2, 'big') + ltp, None)
        pecb = ecb(PK, bytes(5) + IVB + enc[:7])
        hdr = bytes([ttl]) + s.to_bytes(3, 'big') + src.to_bytes(2, 'big')
        out.append(bytes([((iv & 1) << 7) | NID]) + bytes(a ^ b for a, b in zip(hdr, pecb)) + enc)
    return out

# sniff.py handle() + segment(): decode to (src, dst, seq, access) or None.
def decode_all(netkey, appkey, iv, pdus):
    NID, EK, PK = k2(netkey); AID = k4(appkey); IVB = iv.to_bytes(4, 'big'); SEGS = {}; out = []
    for p in pdus:
        if len(p) < 14 or (p[0] & 0x7f) != NID: continue
        enc = p[7:]; h = bytes(a ^ b for a, b in zip(p[1:7], ecb(PK, bytes(5) + IVB + enc[:7])))
        ctl = h[0] >> 7
        dec = AESCCM(EK, tag_length=8 if ctl else 4).decrypt(bytes([0, h[0]]) + h[1:6] + b'\x00\x00' + IVB, enc, None)
        seq, src, dst, l = int.from_bytes(h[1:4], 'big'), int.from_bytes(h[4:6], 'big'), int.from_bytes(dec[:2], 'big'), dec[2:]
        if ctl: continue
        if l[0] & 0x80:
            szmic = l[1] >> 7; seqzero = ((l[1] & 0x7f) << 6) | (l[2] >> 2)
            sego = ((l[2] & 0x03) << 3) | (l[3] >> 5); segn = l[3] & 0x1f
            first = (seq & ~0x1fff) | seqzero
            if first > seq: first -= 0x2000
            e = SEGS.setdefault((src, dst, seqzero), {'p': {}, 'done': False}); e['p'][sego] = l[4:]
            if e['done'] or len(e['p']) < segn + 1: continue
            e['done'] = True; data = b''.join(e['p'][i] for i in range(segn + 1))
            an = bytes([0x01, szmic << 7]) + first.to_bytes(3, 'big') + src.to_bytes(2, 'big') + dst.to_bytes(2, 'big') + IVB
            out.append(dict(src=src, dst=dst, seq=first, access=AESCCM(appkey, tag_length=8 if szmic else 4).decrypt(an, data, None).hex(), segmented=True))
            continue
        an = b'\x01\x00' + seq.to_bytes(3, 'big') + src.to_bytes(2, 'big') + dst.to_bytes(2, 'big') + IVB
        out.append(dict(src=src, dst=dst, seq=seq, access=AESCCM(appkey, tag_length=4).decrypt(an, l[1:], None).hex(), segmented=False))
    return out

NET = bytes.fromhex('7dd7364cd842ad18c17c2b820c84c3d6')   # specification sample network key
APP = bytes.fromhex('63964771734fbd76e3b40519d1d94a48')   # specification sample application key
out = {
    'note': 'Generated by test/vectors/reference.py from the proven Pi code. Sample keys only.',
    'spec': {
        's1_test': s1(b'test').hex(),
        'k2': [dict(n='f7a2a44f8e8a8029064f173ddc1e2b00', nid=k2(bytes.fromhex('f7a2a44f8e8a8029064f173ddc1e2b00'))[0],
                    enc=k2(bytes.fromhex('f7a2a44f8e8a8029064f173ddc1e2b00'))[1].hex(), priv=k2(bytes.fromhex('f7a2a44f8e8a8029064f173ddc1e2b00'))[2].hex())],
        'k4': [dict(n='3216d1509884b533248541792b877f98', aid=k4(bytes.fromhex('3216d1509884b533248541792b877f98')))],
    },
    'keys': dict(net=NET.hex(), app=APP.hex(), nid=k2(NET)[0], aid=k4(APP)),
    'messages': [],
    'segmented': [],
}
cases = [
    # (iv, src, ttl, access, seq, dst)
    (0, 0x7F01, 7, '8201', 1, 34),                 # Generic OnOff Get (mesh_test.py's default)
    (0, 0x7F01, 7, '82020105', 2, 31),             # OnOff Set on, TID 5
    (0, 0x7F01, 7, '8206e80306', 3, 31),           # Level Set 1000, TID 6
    (0, 0x7F01, 7, '82050002', 0x123456, 50),      # Level Get with a request id
    (0, 31, 4, '8204016b0205', 77, 0x7F01),        # OnOff Status (Brilliant's 2 extra bytes), TID echo
    (0, 31, 4, '82080e03040029', 78, 0x7F01),      # Level Status 782 + 3 extra bytes + id
    (0, 31, 5, 'c120081 30c0100'.replace(' ', ''), 900, 0xFFFF),  # motion detected broadcast
    (0x12345679, 0x7F01, 7, '8201', 5, 34),        # odd IV index: IVI bit set
]
for iv, src, ttl, access, seq, dst in cases:
    pdu = build(NET, APP, iv, src, ttl, bytes.fromhex(access), seq, dst)
    dec = decode_all(NET, APP, iv, [pdu])
    assert dec and dec[0]['access'] == access and dec[0]['src'] == src and dec[0]['dst'] == dst, (access, dec)
    out['messages'].append(dict(iv=iv, src=src, ttl=ttl, access=access, seq=seq, dst=dst, pdu=pdu.hex()))
seg_cases = [
    (0, 41, 4, 'c120081108190a1a1c' + '00' * 6, 0x2001, 38, 0),   # 15-byte access, 2 segments
    (0, 5, 4, 'c1200813' + '0102030405060708090a0b0c0d0e0f1011', 4100, 31, 1),  # 8-byte MIC
]
for iv, src, ttl, access, seq, dst, szmic in seg_cases:
    pdus = build_segmented(NET, APP, iv, src, ttl, bytes.fromhex(access), seq, dst, szmic)
    dec = decode_all(NET, APP, iv, list(reversed(pdus)))   # out of order on purpose
    assert dec and dec[0]['access'] == access and dec[0]['seq'] == seq, dec
    out['segmented'].append(dict(iv=iv, src=src, ttl=ttl, access=access, seq=seq, dst=dst, szmic=szmic, pdus=[p.hex() for p in pdus]))
json.dump(out, sys.stdout, indent=2); print()
