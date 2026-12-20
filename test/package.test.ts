// Strict layer: checks the built package, the way Homebridge and npm will load it.
// npm builds dist/ on install (prepare) and the release workflow before packing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; main: string; type: string; files: string[]; scripts: Record<string, string> };
const schema = JSON.parse(readFileSync(join(root, 'config.schema.json'), 'utf8')) as { pluginAlias: string };
const skip = existsSync(join(root, pkg.main)) ? false : 'dist/ not built; run npm run build';

test('package: the main entry registers the platform under the schema alias', { skip }, async () => {
  const entry = (await import(pathToFileURL(join(root, pkg.main)).href)) as { default: (api: unknown) => void };
  const calls: unknown[][] = [];
  entry.default({ registerPlatform: (...args: unknown[]) => calls.push(args) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], schema.pluginAlias);
  assert.equal(typeof calls[0][1], 'function');
});

test('package: an ES module, published with its build', () => {
  assert.equal(pkg.type, 'module');
  assert.ok(pkg.files.includes('dist'));
  assert.ok(pkg.files.includes('config.schema.json'));
  assert.match(pkg.main, /^dist\//);
  assert.ok(pkg.scripts.prepare.includes('build'), 'npm must build on git installs and npm ci');
});

test('settings form: every setting the plugin reads can be changed in the form (none only in config.json)', () => {
  const schema = JSON.parse(readFileSync(join(root, 'config.schema.json'), 'utf8')) as { schema: { properties: Record<string, Prop> }; layout: unknown[] };
  interface Prop {
    type?: string;
    properties?: Record<string, Prop>;
    items?: Prop;
  }
  const keys: string[] = [];
  const walk = (props: Record<string, Prop>, prefix: string) => {
    for (const [k, v] of Object.entries(props)) {
      const key = prefix + k;
      if (v.type === 'object' && v.properties) walk(v.properties, `${key}.`);
      else if (v.type === 'array' && v.items?.properties) walk(v.items.properties, `${key}[].`);
      else keys.push(key);
    }
  };
  walk(schema.schema.properties, '');
  const inLayout = new Set<string>();
  const collect = (item: unknown) => {
    if (typeof item === 'string') inLayout.add(item);
    else if (item && typeof item === 'object') {
      const o = item as { key?: string; items?: unknown[] };
      if (o.key) inLayout.add(o.key);
      (o.items ?? []).forEach(collect);
    }
  };
  schema.layout.forEach(collect);
  // An array of objects shown as a whole (no per-field items) shows all its fields.
  const shown = (key: string) => inLayout.has(key) || [...inLayout].some((k) => key.startsWith(`${k}[].`) && !schema.layout.some((l) => JSON.stringify(l).includes(`"${k}[].`)));
  // The name word is changed on the Setup tab (step 3), not in this form.
  const onSetupTab = ['nameSuffixOn', 'nameSuffix'];
  // The motion rules are changed on the Rules tab only (not repeated in this form): every one of their settings must have an editor there.
  const onRulesTab = keys.filter((k) => k.startsWith('motionRules.'));
  assert.ok(onRulesTab.length > 20);
  const rulesPage = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  const viaPage: Record<string, RegExp> = {
    'motionRules.enabled': /setRulesEnabled/,
    'motionRules.latitude': /setLocation/,
    'motionRules.longitude': /setLocation/,
    'motionRules.inputs': /addInput/,
    'motionRules.rules': /addRule/,
    'motionRules.rules[].alsoLights': /addAlsoLight/,
    'motionRules.rules[].profiles': /addProfile/,
    'motionRules.rules[].profiles[].sensors': /setProfileSensor/,
    'motionRules.rules[].profiles[].days': /setProfileDays/,
    'motionRules.smoothing.scale': /select\('scale'/,
    'motionRules.smoothing.ease': /select\('ease'/,
    'motionRules.smoothing.power': /number\('power'/,
    'motionRules.smoothing.stepSeconds': /number\('stepSeconds'/,
    'motionRules.smoothing.maxStep': /number\('maxStep'/,
    'motionRules.rules[].smoothing.scale': /select\('scale'/,
    'motionRules.rules[].smoothing.ease': /select\('ease'/,
    'motionRules.rules[].smoothing.power': /number\('power'/,
    'motionRules.rules[].smoothing.stepSeconds': /number\('stepSeconds'/,
    'motionRules.rules[].smoothing.maxStep': /number\('maxStep'/,
  };
  for (const k of onRulesTab) {
    const field = k.split('.').pop()?.replace('[]', '') ?? k;
    const found = viaPage[k] ?? new RegExp(`set${k.includes('.profiles[]') ? 'Profile' : 'Rule'}Field\\([^)]*'${field}'`);
    assert.match(rulesPage, found, `${k} has an editor on the Rules tab`);
  }
  for (const k of onRulesTab) assert.ok(!shown(k), `${k} is not repeated in the Settings form`);
  assert.deepEqual(keys.filter((k) => !shown(k) && !onSetupTab.includes(k) && !onRulesTab.includes(k)), []);
  const pageScript = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  for (const k of onSetupTab) assert.ok(pageScript.includes(`c.${k} =`) || pageScript.includes(`c.${k};`) || pageScript.includes(`config.${k}`), `${k} is changed on the Setup tab`);
  // And every setting src/config.ts reads is in the schema.
  const source = readFileSync(join(root, 'src', 'config.ts'), 'utf8');
  for (const [, field] of source.matchAll(/\bm\.([a-zA-Z]+)/g)) assert.ok(keys.includes(`mesh.${field}`) || keys.some((k) => k.startsWith(`mesh.${field}[]`)), `mesh.${field} is in the form`);
  for (const [, field] of source.matchAll(/\bitem\.([a-zA-Z]+)/g)) assert.ok(keys.some((k) => k.endsWith(`[].${field}`)), `${field} is in the form`);
});

test('settings form: every list starts empty (a blank row with required fields shows a warning next to Save)', () => {
  const schema = JSON.parse(readFileSync(join(root, 'config.schema.json'), 'utf8')) as { schema: { properties: Record<string, SchemaProp> }; layout: unknown[] };
  interface SchemaProp {
    type?: string;
    default?: unknown;
    properties?: Record<string, SchemaProp>;
    items?: SchemaProp;
  }
  const arrays: string[] = [];
  const walk = (props: Record<string, SchemaProp>, prefix: string) => {
    for (const [k, v] of Object.entries(props)) {
      if (v.type === 'array') {
        arrays.push(prefix + k);
        if (!prefix.includes('[]')) assert.deepEqual(v.default, [], `${prefix + k} defaults to an empty list`);
        if (v.items?.properties) {
          // Nothing inside a row has a default: the form fills a blank row with defaults, which
          // then saves as a half-filled entry (a panel with only a port) and fails validation.
          // Nor a rule a blank row would fail (the plugin checks rows itself, and skips blank ones).
          for (const [field, f] of Object.entries(v.items.properties) as [string, SchemaProp & { required?: unknown; pattern?: unknown; minLength?: unknown }][]) {
            assert.equal(f.default, undefined, `${prefix + k}[].${field} has no default`);
            for (const rule of ['required', 'pattern', 'minLength'] as const) assert.equal(f[rule], undefined, `${prefix + k}[].${field} has no ${rule}`);
          }
          walk(v.items.properties, `${prefix + k}[].`);
        }
      } else if (v.type === 'object' && v.properties) walk(v.properties, `${prefix + k}.`);
    }
  };
  walk(schema.schema.properties, '');
  const listItems = new Map<string, unknown>();
  const collect = (item: unknown) => {
    if (!item || typeof item !== 'object') return;
    const o = item as { key?: string; listItems?: unknown; items?: unknown[] };
    if (o.key) listItems.set(o.key, o.listItems);
    (o.items ?? []).forEach(collect);
  };
  schema.layout.forEach(collect);
  // (The motion rules' lists are on the Rules tab, not in this form.)
  for (const key of arrays.filter((k) => !k.startsWith('motionRules.'))) assert.equal(listItems.get(key), 0, `${key} shows no blank row`);
});
