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
  assert.deepEqual(keys.filter((k) => !shown(k)), []);
  // And every setting src/config.ts reads is in the schema.
  const source = readFileSync(join(root, 'src', 'config.ts'), 'utf8');
  for (const [, field] of source.matchAll(/\bm\.([a-zA-Z]+)/g)) assert.ok(keys.includes(`mesh.${field}`) || keys.some((k) => k.startsWith(`mesh.${field}[]`)), `mesh.${field} is in the form`);
  for (const [, field] of source.matchAll(/\bitem\.([a-zA-Z]+)/g)) assert.ok(keys.some((k) => k.endsWith(`[].${field}`)), `${field} is in the form`);
});
