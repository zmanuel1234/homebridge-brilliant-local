// Nothing the plugin does in the background may become an uncaught exception: that would take
// Homebridge (or its child bridge) down with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerSoon } from '../src/answerSoon.js';
import { takeRequestText } from '../src/limits.js';
import { PanelClient } from '../src/panels/client.js';
import { connectPanel, PanelLoginError } from '../src/setup/shell.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PYTHON = process.env.PYTHON || 'python3';
const skip = spawnSync(PYTHON, ['--version']).status === 0 ? false : `${PYTHON} isn't available`;
const TOKEN = 'cd'.repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Counts uncaught exceptions while `body` runs. */
async function uncaughtDuring(body: () => Promise<void>): Promise<Error[]> {
  const seen: Error[] = [];
  const keep = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  const on = (e: Error) => void seen.push(e);
  process.on('uncaughtException', on);
  try {
    await body();
    await sleep(300);
  } finally {
    process.off('uncaughtException', on);
    for (const l of keep) process.on('uncaughtException', l);
  }
  return seen;
}

test('a request "file" that is really a folder is ignored, not thrown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'req-'));
  const folder = join(dir, 'limits-request.json');
  mkdirSync(folder);
  assert.equal(takeRequestText(folder), null);
});

test('an SSH login to something that is not an SSH server fails once, with no uncaught error', { timeout: 20_000 }, async () => {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.write('not ssh at all\r\n');
    setTimeout(() => socket.destroy(), 50);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  try {
    let rejected: unknown;
    const uncaught = await uncaughtDuring(async () => {
      rejected = await connectPanel('127.0.0.1', 'x', { port, readyTimeoutMs: 3000 }).then(
        () => null,
        (e: unknown) => e,
      );
    });
    assert.ok(rejected instanceof PanelLoginError, String(rejected));
    assert.deepEqual(uncaught, []);
  } finally {
    server.close();
  }
});

async function startAgent(port: number): Promise<ChildProcess> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${TOKEN}\n`);
  chmodSync(tokenFile, 0o600);
  const agent = join(root, 'agent', 'brilliant_local_agent.py');
  const child = spawn(PYTHON, [agent, '--fake-bus', '--host', '127.0.0.1', '--port', String(port), '--token-file', tokenFile], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
  for (let i = 0; i < 100 && !err.includes('listening on port'); i++) await sleep(50);
  assert.match(err, /listening on port/, err);
  return child;
}

test('a listener that throws while a panel message is handled drops the connection, not the process', { skip, timeout: 30_000 }, async () => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  probe.close();
  await once(probe, 'close');
  const agent = await startAgent(port);
  const client = new PanelClient({ host: '127.0.0.1', port, token: TOKEN });
  try {
    client.on('state', () => {
      throw new Error('a listener went wrong');
    });
    const down = once(client, 'down');
    const uncaught = await uncaughtDuring(async () => {
      client.start();
      const reason = (await down)[0] as unknown;
      assert.match(String(reason), /a listener went wrong/);
    });
    assert.deepEqual(uncaught, []);
  } finally {
    client.close();
    agent.kill();
  }
});

test('a failure shown late to Home that itself throws is not an unhandled rejection', async () => {
  const seen: unknown[] = [];
  const on = (e: unknown) => void seen.push(e);
  process.on('unhandledRejection', on);
  try {
    let fail!: (e: Error) => void;
    const work = new Promise<void>((_, reject) => (fail = reject));
    await answerSoon(work, () => {
      throw new Error('Home refused');
    }, 10);
    fail(new Error('late'));
    await sleep(100);
  } finally {
    process.off('unhandledRejection', on);
  }
  assert.deepEqual(seen, []);
});
