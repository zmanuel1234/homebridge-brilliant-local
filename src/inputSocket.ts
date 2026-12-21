// A local socket other programs (another Homebridge plugin, a script) use to say "motion" at one of the motion inputs,
// with no Home automation in between. One JSON line per connection: {"input":"Ring kitchen"} for motion, or
// {"cleared":"Ring kitchen"} when that motion ended (only written to the level log; the rules don't use it, and a
// different key so that an older plugin answers "bad request" instead of taking it for motion). The answer is one line:
// "ok", or "unknown input", "bad request", "busy". Only the names listed under Motion rules -> Motion inputs count,
// and all a message can do is the same as turning that input's switch on. The socket file is private to the user that
// runs Homebridge (mode 0600 in a 0700 folder); there is no network port.
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { getuid } from 'node:process';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';

export const INPUT_SOCKET_FILE = 'motion-input.sock';
const MAX_LINE = 1024;
const MAX_CONNECTIONS = 16;
const IDLE_MS = 5000;
/** Messages answered per second, all together: more is answered "busy" (a sensor stuck on can't flood the rules). */
const MAX_PER_SECOND = 50;
/** The longest socket path that works everywhere (macOS allows 103 bytes, Linux 107): a longer one is cut by the system, silently. */
const MAX_PATH_BYTES = 100;

export const inputSocketPath = (folder: string): string => join(folder, INPUT_SOCKET_FILE);

export interface InputSocketOptions {
  /** The folder the socket file lives in (the plugin's own folder in Homebridge's storage). */
  folder: string;
  /** Motion at an input: 'ok' when delivered, 'unknown input' when the name isn't a configured input, 'not ready' when the rules aren't running yet. */
  onInput: (name: string) => 'ok' | 'unknown input' | 'not ready';
  /** The end of an input's motion: 'ok', or 'unknown input'. Optional: without it, an end is answered "bad request". */
  onCleared?: (name: string) => 'ok' | 'unknown input';
  log: { debug: (m: string) => void; warn: (m: string) => void };
  now?: () => number;
}

/** What a line says, as the answer a client gets (and the name to act on when it is "ok"): motion, or the end of it. */
export function readInputLine(line: string): { name: string; cleared?: true } | { error: 'bad request' } {
  if (line.length === 0 || line.length > MAX_LINE) return { error: 'bad request' };
  try {
    const o: unknown = JSON.parse(line);
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return { error: 'bad request' };
    const { input, cleared } = o as { input?: unknown; cleared?: unknown };
    const ok = (n: unknown): n is string => typeof n === 'string' && n.trim() !== '' && n.length <= 100;
    if (input !== undefined && cleared !== undefined) return { error: 'bad request' }; // one or the other
    if (ok(input)) return { name: input.trim() };
    if (ok(cleared)) return { name: cleared.trim(), cleared: true };
    return { error: 'bad request' };
  } catch {
    return { error: 'bad request' };
  }
}

export class InputSocket {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private windowStart = 0;
  private windowCount = 0;
  private stopped = false;

  constructor(private readonly o: InputSocketOptions) {}

  /** Starts listening; resolves false (and says why in the log) when it can't: the rest of the plugin never depends on it. */
  async start(): Promise<boolean> {
    const path = inputSocketPath(this.o.folder);
    let server: Server | null = null;
    try {
      if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw new Error(`the path is too long for a socket (${Buffer.byteLength(path)} bytes, at most ${MAX_PATH_BYTES})`);
      mkdirSync(this.o.folder, { recursive: true, mode: 0o700 });
      // A folder that already exists keeps its mode when made: close it to others, when it is ours to close.
      if (getuid && lstatSync(this.o.folder).uid === getuid()) chmodSync(this.o.folder, 0o700);
      if (!(await this.clearStale(path))) return false;
      if (this.stopped) return false;
      server = createServer((socket) => this.accept(socket));
      server.maxConnections = MAX_CONNECTIONS;
      const listening = server;
      await new Promise<void>((resolve, reject) => {
        listening.once('error', reject);
        listening.listen(path, () => {
          listening.off('error', reject);
          resolve();
        });
      });
      chmodSync(path, 0o600);
      server.on('error', (err) => this.o.log.debug(`Motion inputs: socket: ${err.message}`));
      if (this.stopped) throw new Error('stopped while starting');
      this.server = server;
      return true;
    } catch (err) {
      if (server) {
        server.close(); // never leave a listener nobody can stop
        try {
          if (lstatSync(path).isSocket()) unlinkSync(path);
        } catch {
          // nothing there
        }
      }
      this.o.log.warn(`Motion inputs: the socket other programs use couldn't be opened (${(err as Error).message}). The input switches in Home still work.`);
      return false;
    }
  }

  /** An old socket file nobody listens on is removed; one that answers belongs to a running plugin, and is left. Nothing else is ever removed. */
  private async clearStale(path: string): Promise<boolean> {
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      return true; // nothing there
    }
    if (!stat.isSocket()) throw new Error(`${path} exists and is not a socket`);
    // Only a refused connection says nobody listens: any other answer (a full backlog, a slow volume) leaves the file alone.
    const alive = await new Promise<boolean>((resolve) => {
      const probe = connect(path);
      probe.once('connect', () => {
        probe.destroy();
        resolve(true);
      });
      probe.once('error', (err: NodeJS.ErrnoException) => resolve(err.code !== 'ECONNREFUSED' && err.code !== 'ENOENT'));
    });
    if (alive) {
      this.o.log.warn('Motion inputs: another running plugin already holds the socket, so this one does not open it.');
      return false;
    }
    unlinkSync(path);
    return true;
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding('utf8');
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    let buffer = '';
    let done = false;
    const answer = (text: string) => {
      if (done) return;
      done = true;
      socket.end(`${text}\n`);
      socket.destroySoon?.(); // whatever more the client sends is not read
    };
    socket.on('data', (chunk: string) => {
      if (done) return;
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) {
        if (buffer.length > MAX_LINE) answer('bad request');
        return;
      }
      answer(this.handle(buffer.slice(0, end).replace(/\r$/, '')));
    });
    socket.on('error', () => undefined);
    socket.on('close', () => this.sockets.delete(socket));
  }

  private handle(line: string): string {
    const now = (this.o.now ?? Date.now)();
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    const read = readInputLine(line);
    if ('error' in read) return read.error;
    if (++this.windowCount > MAX_PER_SECOND) return 'busy';
    let result: string = 'not ready';
    try {
      if (read.cleared) result = this.o.onCleared ? this.o.onCleared(read.name) : 'bad request';
      else result = this.o.onInput(read.name);
    } catch (err) {
      this.o.log.debug(`Motion inputs: ${(err as Error).message}`);
    }
    this.o.log.debug(`Motion inputs: "${read.name.replace(/[^\x20-\x7e]/g, '?')}"${read.cleared ? ' cleared' : ''} over the socket: ${result}.`);
    return result;
  }

  stop(): void {
    this.stopped = true;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = null;
    try {
      const path = inputSocketPath(this.o.folder);
      if (lstatSync(path).isSocket()) unlinkSync(path);
    } catch {
      // already gone
    }
  }
}
