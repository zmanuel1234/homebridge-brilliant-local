#!/usr/bin/env node
// Tells the motion rules there is motion at one of the motion inputs, from a script or another plugin that can run a command.
//   node dist/sendMotionCli.js "Ring kitchen" [--cleared] [--folder /var/lib/homebridge/brilliant-local]
// --cleared says the motion there ended (only written to the sensor level log, if that is on).
// Exit status: 0 motion sent, 1 not a configured input, 2 the plugin could not be reached (or a mistake in the command).
import { connect } from 'node:net';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { inputSocketPath } from './inputSocket.js';

const complain = (text: string): void => void process.stderr.write(`${text}\n`);

function defaultFolder(): string {
  const storage = process.env.UIX_STORAGE_PATH ?? process.env.HOMEBRIDGE_STORAGE_PATH;
  if (storage) return join(storage, 'brilliant-local');
  const candidates = ['/var/lib/homebridge', join(homedir(), '.homebridge')];
  return join(candidates.find((c) => existsSync(join(c, 'brilliant-local'))) ?? candidates[0] as string, 'brilliant-local');
}

export function send(path: string, name: string, timeoutMs = 3000, cleared = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let answer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('no answer'));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(`${JSON.stringify(cleared ? { cleared: name } : { input: name })}\n`));
    socket.on('data', (chunk: string) => (answer += chunk));
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(answer.trim());
    });
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let folder = defaultFolder();
  const names: string[] = [];
  let cleared = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--cleared') cleared = true;
    else if (args[i] === '--folder' && args[i + 1] !== undefined) folder = args[++i] as string;
    else if (!(args[i] as string).startsWith('--')) names.push(args[i] as string);
    else {
      complain(`unknown or incomplete option ${String(args[i])}`);
      process.exit(2);
    }
  }
  if (names.length !== 1) {
    complain('usage: node dist/sendMotionCli.js "Input name" [--cleared] [--folder DIR]');
    process.exit(2);
  }
  try {
    const answer = await send(inputSocketPath(folder), names[0] as string, 3000, cleared);
    if (answer === 'ok') return;
    complain(answer === 'unknown input' ? `"${names[0]}" is not one of the motion inputs in the plugin's settings` : `the plugin answered: ${answer.replace(/[^\x20-\x7e]/g, '?').slice(0, 40) || 'nothing'}`);
    process.exit(answer === 'unknown input' ? 1 : 2);
  } catch (err) {
    complain(`the plugin could not be reached (${(err as Error).message}); is Homebridge running with the motion inputs set up?`);
    process.exit(2);
  }
}

if (process.argv[1] && /sendMotionCli\.[jt]s$/.test(process.argv[1])) void main();
