// The access messages the plugin sends and reads. Lights use the standard Generic OnOff and
// Generic Level models; motion and settings use Brilliant's vendor message (company 0x0820,
// opcode bytes c1 20 08) with a get (11) / set (12) / report (13) property scheme.
// Formats as observed on real switches (Brilliant Mesh Findings, Nov 2026).

import { RANGES } from '../ranges.js';

export const OP_ONOFF_GET = 0x8201;
export const OP_ONOFF_SET = 0x8202;
export const OP_ONOFF_STATUS = 0x8204;
export const OP_LEVEL_GET = 0x8205;
export const OP_LEVEL_SET = 0x8206;
export const OP_LEVEL_STATUS = 0x8208;
export const OP_BRILLIANT = 0xc12008;

const BRILLIANT_GET = 0x11;
const BRILLIANT_SET = 0x12;
const BRILLIANT_REPORT = 0x13;

/** Brilliant's switch properties the plugin knows (SwitchPropertyID). */
export const PROP_MOTION_LOW_THRESHOLD = 0x05;
export const PROP_MOTION_HIGH_THRESHOLD = 0x06;
export const PROP_MOTION_DETECTED = 0x0c;
export const PROP_TEMPERATURE = 0x0d;
/** Read-only here: the status light's brightness (0x07) and whether double tap is on (0x19). */
export const PROP_STATUS_LIGHT_MAX_BRIGHTNESS = 0x07;
export const PROP_DOUBLE_TAP_ENABLED = 0x19;


// The motion filtering properties (experiments from the Tuning tab).
export const PROP_MOTION_MIN_SAMPLES = 0x20;
export const PROP_MOTION_MEDIAN_FILTER = 0x50;

/**
 * The properties this plugin may ever write, each with the range it may be set within. Everything
 * else (load type, dimming limits, reboot, proxy and replay-cache resets, firmware update, touch
 * tuning…) can damage hardware or break the mesh, so writing it is refused in code, not just left
 * out of the settings. The two motion
 * thresholds are 0–255 (the Brilliant app shows 0–100, but the switches read up to 255). The status light's brightness and the motion
 * filtering are experiments from the Tuning tab: bounded tightly, one switch at a time, read back
 * and put back if they don't take.
 */
export const WRITABLE_RANGES: ReadonlyMap<number, { min: number; max: number }> = new Map<number, { min: number; max: number }>([
  [PROP_MOTION_LOW_THRESHOLD, RANGES.motionThreshold],
  [PROP_MOTION_HIGH_THRESHOLD, RANGES.motionThreshold],
  [PROP_STATUS_LIGHT_MAX_BRIGHTNESS, RANGES.statusLight],
  [PROP_MOTION_MIN_SAMPLES, RANGES.motionMinSamples],
  [PROP_MOTION_MEDIAN_FILTER, RANGES.motionMedianFilter],
]);
export const WRITABLE_PROPERTIES: ReadonlySet<number> = new Set(WRITABLE_RANGES.keys());

/** Brilliant's brightness scale: level 0–1000 is 0–100 %. */
export const MAX_LEVEL = 1000;

const op2 = (op: number) => Buffer.from([op >> 8, op & 0xff]);
const BRILLIANT = Buffer.from([0xc1, 0x20, 0x08]);

export function onOffGet(): Buffer {
  return op2(OP_ONOFF_GET);
}

export function onOffSet(on: boolean, tid: number): Buffer {
  return Buffer.concat([op2(OP_ONOFF_SET), Buffer.from([on ? 1 : 0, tid & 0xff])]);
}

export function levelGet(): Buffer {
  return op2(OP_LEVEL_GET);
}

export function levelSet(level: number, tid: number): Buffer {
  if (!Number.isInteger(level) || level < 0 || level > MAX_LEVEL) throw new RangeError(`level ${level} is outside 0–${MAX_LEVEL}`);
  const b = Buffer.alloc(5);
  op2(OP_LEVEL_SET).copy(b);
  b.writeUInt16LE(level, 2);
  b[4] = tid & 0xff;
  return b;
}

export function propertyGet(property: number): Buffer {
  return Buffer.concat([BRILLIANT, Buffer.from([BRILLIANT_GET, property & 0xff])]);
}

/**
 * How many bytes the Brilliant app puts after the property number when it sets one, as sniffed from it:
 * the motion thresholds take 2 (`…05 2000`), the status light takes 3 (`…07 580200` for 600). A switch ignores
 * a write of the wrong length without an error, so the other properties keep 2: that is verified for 0x05 and 0x06, and NOT for 0x20 and 0x50 (never sniffed; if a write to them is ignored, the width is the first thing to check).
 */
const SET_VALUE_BYTES: ReadonlyMap<number, number> = new Map([[PROP_STATUS_LIGHT_MAX_BRIGHTNESS, 3]]);

export function propertySet(property: number, value: number): Buffer {
  if (!WRITABLE_PROPERTIES.has(property)) throw new Error(`writing switch property 0x${property.toString(16).padStart(2, '0')} is not allowed`);
  const range = WRITABLE_RANGES.get(property)!;
  if (!Number.isInteger(value) || value < range.min || value > range.max) throw new RangeError(`value ${value} is outside ${range.min}–${range.max}`);
  const b = Buffer.alloc(5 + (SET_VALUE_BYTES.get(property) ?? 2));
  BRILLIANT.copy(b);
  b[3] = BRILLIANT_SET;
  b[4] = property;
  b.writeUIntLE(value, 5, b.length - 5);
  return b;
}

export type Status =
  | { kind: 'onoff'; on: boolean }
  | { kind: 'level'; level: number }
  | { kind: 'property'; property: number; value: number };

/** Reads a status or report message; null for anything else (gets, sets, unknown messages). */
export function parseStatus(opcode: number, params: Buffer): Status | null {
  switch (opcode) {
    case OP_ONOFF_STATUS:
      // present state, then (on Brilliant switches) 2 extra bytes and the request's TID or id.
      return params.length >= 1 && params[0] <= 1 ? { kind: 'onoff', on: params[0] === 1 } : null;
    case OP_LEVEL_STATUS: {
      // present level (little-endian), then 3 extra bytes and the request's TID or id.
      if (params.length < 2) return null;
      const level = params.readUInt16LE(0);
      return level <= MAX_LEVEL ? { kind: 'level', level } : null;
    }
    case OP_BRILLIANT: {
      // 13 <property> <value, 2 bytes LE> [status byte on replies]
      if (params.length < 4 || params[0] !== BRILLIANT_REPORT) return null;
      return { kind: 'property', property: params[1], value: params.readUInt16LE(2) };
    }
    default:
      return null;
  }
}

/**
 * The transaction id a Brilliant switch echoes at the end of an on/off or level status (the
 * request's TID), or null when the status is too short to carry one.
 */
export function statusTid(opcode: number, params: Buffer): number | null {
  if (opcode === OP_ONOFF_STATUS && params.length >= 4) return params[3];
  if (opcode === OP_LEVEL_STATUS && params.length >= 6) return params[5];
  return null;
}

/** HomeKit brightness (0–100 %) to Brilliant's level, and back. */
export const percentToLevel = (percent: number): number => Math.round(Math.min(100, Math.max(0, percent)) * 10);
export const levelToPercent = (level: number): number => Math.round(Math.min(MAX_LEVEL, Math.max(0, level)) / 10);
