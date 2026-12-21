// The motion input socket: other programs say "motion" at a configured input, and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InputSocket, inputSocketPath, readInputLine } from '../src/inputSocket.js';
import { send } from '../src/sendMotionCli.js';

const logger = () => {
  const lines: string[] = [];
  return { lines, log: { debug: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(m) } };
};
const folder = () => mkdtempSync(join(tmpdir(), 'bl-sock-'));
const raw = (path: string, text: string) =>
  new Promise<string>((resolve) => {
    const s = connect(path);
    let out = '';
    s.setEncoding('utf8');
    s.on('connect', () => s.write(text));
    s.on('data', (c: string) => (out += c));
    s.on('close', () => resolve(out.trim()));
    s.on('error', () => resolve('error'));
  });

test('input line: only {"input": name} is understood', () => {
  assert.deepEqual(readInputLine('{"input":" Ring kitchen "}'), { name: 'Ring kitchen' });
  for (const bad of ['', 'hello', '[]', '{"input":5}', '{"input":""}', '{"other":"x"}', `{"input":"${'x'.repeat(200)}"}`, 'x'.repeat(2000)]) assert.deepEqual(readInputLine(bad), { error: 'bad request' }, bad.slice(0, 20));
});

test('input line: {"cleared": name} is the end of motion; both keys at once are not understood', () => {
  assert.deepEqual(readInputLine('{"cleared":" Ring kitchen "}'), { name: 'Ring kitchen', cleared: true });
  for (const bad of ['{"input":"a","cleared":"a"}', '{"cleared":""}', '{"cleared":true}']) assert.deepEqual(readInputLine(bad), { error: 'bad request' }, bad);
});

test('input socket: an end of motion goes to onCleared, not to the rules; without onCleared it is "bad request"', async () => {
  const dir = folder();
  const motion: string[] = [], ended: string[] = [];
  const l = logger();
  const sock = new InputSocket({ folder: dir, log: l.log, onInput: (n) => (motion.push(n), 'ok' as const), onCleared: (n) => (n === 'Ring kitchen' ? (ended.push(n), 'ok' as const) : ('unknown input' as const)) });
  assert.equal(await sock.start(), true);
  const path = inputSocketPath(dir);
  assert.equal(await send(path, 'Ring kitchen', 3000, true), 'ok');
  assert.equal(await send(path, 'Nope', 3000, true), 'unknown input');
  assert.deepEqual([motion, ended], [[], ['Ring kitchen']]);
  sock.stop();
  const dir2 = folder();
  const old = new InputSocket({ folder: dir2, log: l.log, onInput: () => 'ok' as const });
  assert.equal(await old.start(), true);
  assert.equal(await send(inputSocketPath(dir2), 'Ring kitchen', 3000, true), 'bad request');
  old.stop();
});

test('input socket: a configured input gets its motion, an unknown name and a bad line do not', async () => {
  const dir = folder();
  const seen: string[] = [];
  const l = logger();
  const sock = new InputSocket({ folder: dir, log: l.log, onInput: (n) => (n === 'Ring kitchen' ? (seen.push(n), 'ok' as const) : ('unknown input' as const)) });
  assert.equal(await sock.start(), true);
  const path = inputSocketPath(dir);
  assert.equal(statSync(path).mode & 0o777, 0o600, 'private to its owner');
  assert.equal(await send(path, 'Ring kitchen'), 'ok');
  assert.equal(await send(path, 'Garage'), 'unknown input');
  assert.equal(await raw(path, 'not json\n'), 'bad request');
  assert.equal(await raw(path, 'x'.repeat(5000)), 'bad request');
  assert.deepEqual(seen, ['Ring kitchen']);
  sock.stop();
  assert.equal(existsSync(path), false, 'the socket file goes with the plugin');
});

test('input socket: too many messages in a second are answered "busy"', async () => {
  const dir = folder();
  let t = 1_000_000;
  const sock = new InputSocket({ folder: dir, log: logger().log, onInput: () => 'ok' as const, now: () => t });
  await sock.start();
  const path = inputSocketPath(dir);
  const answers: string[] = [];
  for (let i = 0; i < 55; i++) answers.push(await send(path, 'A'));
  assert.equal(answers.filter((a) => a === 'ok').length, 50);
  assert.equal(answers.filter((a) => a === 'busy').length, 5);
  t += 1500;
  assert.equal(await send(path, 'A'), 'ok');
  sock.stop();
});

test('input socket: an old socket file nobody holds is replaced; a running one is left; a plain file is never removed', async () => {
  const dir = folder();
  const path = inputSocketPath(dir);
  // An old socket: a server that stopped without removing its file.
  const old = createServer();
  await new Promise<void>((r) => old.listen(path, r));
  (old as unknown as { _handle: { close: () => void } })._handle.close(); // stop listening, keep the file
  const a = new InputSocket({ folder: dir, log: logger().log, onInput: () => 'ok' as const });
  assert.equal(await a.start(), true);
  assert.equal(await send(path, 'X'), 'ok');
  const l = logger();
  const b = new InputSocket({ folder: dir, log: l.log, onInput: () => 'ok' as const });
  assert.equal(await b.start(), false, 'a running one is left alone');
  assert.ok(l.lines.some((x) => /already holds the socket/.test(x)));
  assert.equal(await send(path, 'X'), 'ok', 'and still answers');
  a.stop();

  const dir2 = folder();
  writeFileSync(inputSocketPath(dir2), 'precious');
  const l2 = logger();
  const c = new InputSocket({ folder: dir2, log: l2.log, onInput: () => 'ok' as const });
  assert.equal(await c.start(), false);
  assert.ok(existsSync(inputSocketPath(dir2)), 'a file that is not a socket is never removed');
  assert.ok(l2.lines.some((x) => /not a socket/.test(x)));
});

test('input socket: a path too long for a socket is refused cleanly, and nothing is left listening', async () => {
  const dir = join(folder(), 'a'.repeat(90));
  const l = logger();
  const sock = new InputSocket({ folder: dir, log: l.log, onInput: () => 'ok' });
  assert.equal(await sock.start(), false);
  assert.ok(l.lines.some((x) => /too long for a socket/.test(x)), l.lines.join(' / '));
});

test('input socket: stopped while starting, it does not stay open; the answer says when the rules are not ready', async () => {
  const dir = folder();
  const sock = new InputSocket({ folder: dir, log: logger().log, onInput: () => 'not ready' });
  const started = sock.start();
  sock.stop();
  assert.equal(await started, false);
  assert.equal(existsSync(inputSocketPath(dir)), false);

  const dir2 = folder();
  const s2 = new InputSocket({ folder: dir2, log: logger().log, onInput: () => 'not ready' });
  await s2.start();
  assert.equal(await send(inputSocketPath(dir2), 'A'), 'not ready');
  s2.stop();
});

test('input socket: a client that keeps sending after its answer is cut off', async () => {
  const dir = folder();
  const sock = new InputSocket({ folder: dir, log: logger().log, onInput: () => 'ok' });
  await sock.start();
  const closed = await new Promise<boolean>((resolve) => {
    const s = connect(inputSocketPath(dir));
    s.on('connect', () => {
      s.write('{"input":"A"}\n');
      const t = setInterval(() => s.write('x'), 50);
      s.on('close', () => {
        clearInterval(t);
        resolve(true);
      });
      s.on('error', () => undefined);
      setTimeout(() => {
        clearInterval(t);
        s.destroy();
        resolve(false);
      }, 1500);
    });
  });
  assert.equal(closed, true);
  sock.stop();
});
