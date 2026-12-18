// Motion inputs: switches in Home that something else turns on to say "motion" for a rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import type * as HapNodejs from '@homebridge/hap-nodejs';
import type { API, Logging, PlatformAccessory } from 'homebridge';
import { parseMotionRules } from '../src/rules/settings.js';
import { MotionRulesRunner, type RulesLink } from '../src/rules/runner.js';
import { MotionInput } from '../src/inputs.js';

const logger = () => {
  const lines: string[] = [];
  const push = (m: string) => void lines.push(m);
  return { lines, log: { debug: push, info: push, warn: push, error: push, success: push, log: push, prefix: '' } as never };
};
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const link = () => Object.assign({ client: Object.assign(new EventEmitter(), { setLevel: async () => 0, setOnOff: async () => undefined, getOnOff: async () => true }), isUp: true, onHomeChange: undefined, homeLevelListeners: new Set(), resolved: { lights: [{ address: 5, name: 'Kitchen' }], motionSensors: [] }, sensors: [] }) as unknown as RulesLink & { client: EventEmitter & { setLevel: (a: number, l: number) => Promise<number> } };

test('inputs: names are read, trimmed, de-duplicated and limited', () => {
  const errors: string[] = [];
  const s = parseMotionRules({ enabled: true, inputs: [' Ring kitchen ', { name: 'Hall' }, 'ring KITCHEN', '', null, 5], rules: [] }, errors);
  assert.deepEqual(s.inputs, ['Ring kitchen', 'Hall']);
  assert.ok(errors.some((e) => /listed twice/.test(e)) && errors.some((e) => /is not a name/.test(e)), errors.join(' / '));
  assert.deepEqual(parseMotionRules({ enabled: true, inputs: 'x' }, []).inputs, []);
  const many = Array.from({ length: 20 }, (_, i) => `Input ${i}`);
  assert.equal(parseMotionRules({ enabled: true, inputs: many }, []).inputs.length, 16);
  assert.deepEqual(parseMotionRules(undefined, []).inputs, []);
});

test('inputs: a rule can use an input as its sensor, and the input\'s motion switches the light on', async () => {
  const l = link();
  const calls: string[] = [];
  l.client.setLevel = async (a, level) => {
    calls.push(`level ${a} ${level}`);
    return level;
  };
  const settings = parseMotionRules({ enabled: true, inputs: ['Ring kitchen'], rules: [{ light: 'Kitchen', profiles: [{ name: 'Day', sensors: ['Ring kitchen'], when: 'always', brightness: 70 }] }] }, []);
  const lg = logger();
  const runner = new MotionRulesRunner({ link: l, settings, log: lg.log, tickMs: 1000 });
  runner.start();
  assert.deepEqual(runner.status().map((s) => s.name), ['Kitchen'], lg.lines.join(' / '));
  l.client.emit('onoff', 5, false);
  runner.onInput('Ring kitchen');
  await settle();
  assert.deepEqual(calls, ['level 5 700']);
  runner.onInput('Unknown'); // not an input: ignored
  runner.stop();
});

const require = createRequire(import.meta.url);
let hap: typeof HapNodejs | null = null;
try {
  hap = require('@homebridge/hap-nodejs') as typeof HapNodejs;
} catch {
  hap = null;
}

test('inputs: the switch tells the rules once per turn-on and falls back to off by itself', { skip: !hap }, async () => {
  const h = hap as typeof HapNodejs;
  const api = { hap: h } as unknown as API;
  const accessory = Object.assign(new h.Accessory('Ring kitchen', h.uuid.generate('x')), { context: {} }) as unknown as PlatformAccessory;
  let motions = 0;
  const input = new MotionInput(api, logger().log as Logging, accessory, 'Ring kitchen', () => void motions++, 30);
  const on = (accessory as unknown as HapNodejs.Accessory).getService(h.Service.Switch)!.getCharacteristic(h.Characteristic.On);
  assert.equal(await on.handleGetRequest(), false);
  await on.handleSetRequest(true);
  assert.equal(motions, 1);
  assert.equal(await on.handleGetRequest(), true);
  await on.handleSetRequest(false); // nothing
  assert.equal(motions, 1);
  await settle(80);
  assert.equal(on.value, false, 'back to off');
  await on.handleSetRequest(true);
  assert.equal(motions, 2);
  input.stop();
});

test('inputs: an input turned on while the rules don\'t know it says so; switching the rules on live says a restart is needed', () => {
  const lg = logger();
  const off = parseMotionRules({ enabled: false, inputs: ['Hall'], rules: [] }, []);
  const runner = new MotionRulesRunner({ link: link(), settings: off, log: lg.log, tickMs: 1000 });
  runner.start();
  runner.onInput('Hall');
  assert.ok(lg.lines.some((x) => /turned on, but the rules aren't running/.test(x)), lg.lines.join(' / '));
  runner.update(parseMotionRules({ enabled: true, inputs: ['Hall'], rules: [] }, []));
  assert.ok(lg.lines.some((x) => /Restart the child bridge/.test(x)), lg.lines.join(' / '));
  runner.stop();
});
