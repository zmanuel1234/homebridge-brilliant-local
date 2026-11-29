// Bluetooth mesh security functions (Mesh Profile specification, section 3.8), on Node's own
// AES. The same steps as the author's proven Raspberry Pi test code; test/vectors holds the
// byte-for-byte references.
import { createCipheriv, createDecipheriv } from 'node:crypto';

const ZERO16 = Buffer.alloc(16);

/** AES-128 of one 16-byte block. */
export function aesEcb(key: Buffer, block: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

function shiftLeft(b: Buffer): Buffer {
  const out = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) out[i] = ((b[i] << 1) | (i < 15 ? b[i + 1] >> 7 : 0)) & 0xff;
  return out;
}

function subkey(b: Buffer): Buffer {
  const out = shiftLeft(b);
  if (b[0] & 0x80) out[15] ^= 0x87;
  return out;
}

/** AES-CMAC (RFC 4493). */
export function aesCmac(key: Buffer, message: Buffer): Buffer {
  const k1 = subkey(aesEcb(key, ZERO16));
  const k2 = subkey(k1);
  const blocks = Math.max(1, Math.ceil(message.length / 16));
  const complete = message.length > 0 && message.length % 16 === 0;
  const last = Buffer.alloc(16);
  const tail = message.subarray((blocks - 1) * 16);
  tail.copy(last);
  if (!complete) last[tail.length] = 0x80;
  const sub = complete ? k1 : k2;
  for (let i = 0; i < 16; i++) last[i] ^= sub[i];
  let x: Buffer = Buffer.alloc(16);
  for (let b = 0; b < blocks - 1; b++) {
    const y = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) y[i] = x[i] ^ message[b * 16 + i];
    x = aesEcb(key, y);
  }
  for (let i = 0; i < 16; i++) last[i] ^= x[i];
  return aesEcb(key, last);
}

/** s1: the salt generation function. */
export function s1(m: Buffer | string): Buffer {
  return aesCmac(ZERO16, typeof m === 'string' ? Buffer.from(m, 'ascii') : m);
}

export interface NetworkKeys {
  nid: number;
  encryptionKey: Buffer;
  privacyKey: Buffer;
}

/** k2 with P = 0x00: the network key's NID, encryption key and privacy key (master credentials). */
export function k2(netKey: Buffer, p: Buffer = Buffer.from([0])): NetworkKeys {
  const t = aesCmac(s1('smk2'), netKey);
  const t1 = aesCmac(t, Buffer.concat([p, Buffer.from([1])]));
  const t2 = aesCmac(t, Buffer.concat([t1, p, Buffer.from([2])]));
  const t3 = aesCmac(t, Buffer.concat([t2, p, Buffer.from([3])]));
  return { nid: t1[15] & 0x7f, encryptionKey: t2, privacyKey: t3 };
}

/** k4: the application key's AID. */
export function k4(appKey: Buffer): number {
  return aesCmac(aesCmac(s1('smk4'), appKey), Buffer.from('id6\x01', 'latin1'))[15] & 0x3f;
}

/** AES-CCM with a 13-byte nonce and no additional data; returns ciphertext + MIC. */
export function ccmEncrypt(key: Buffer, nonce: Buffer, plaintext: Buffer, micLength: 4 | 8): Buffer {
  const cipher = createCipheriv('aes-128-ccm', key, nonce, { authTagLength: micLength });
  cipher.setAAD(Buffer.alloc(0), { plaintextLength: plaintext.length });
  const out = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([out, cipher.getAuthTag()]);
}

/** AES-CCM decryption; null when the MIC doesn't match. */
export function ccmDecrypt(key: Buffer, nonce: Buffer, data: Buffer, micLength: 4 | 8): Buffer | null {
  if (data.length < micLength) return null;
  const body = data.subarray(0, data.length - micLength);
  try {
    const decipher = createDecipheriv('aes-128-ccm', key, nonce, { authTagLength: micLength });
    decipher.setAuthTag(data.subarray(data.length - micLength));
    decipher.setAAD(Buffer.alloc(0), { plaintextLength: body.length });
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null;
  }
}
