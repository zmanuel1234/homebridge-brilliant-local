// The connection to the radio helper (helper/brilliant_mesh_radio.py): a small service that owns
// the Bluetooth adapter and only moves mesh network PDUs on and off the air. The plugin keeps
// the keys and does all the encryption; the helper never sees a key.
//
// Protocol: one JSON object per line over a unix socket.
//   helper → plugin  {"ev":"hello","version":1}                    on connect
//                    {"ev":"rx","pdu":"<hex>","rssi":-80,"addr":"AA:BB:CC:DD:EE:FF"}
//                                                                    a mesh PDU heard (AD type 0x2A); addr = who advertised it
//                                                                    (optional: helpers before 0.2.3 leave it out)
//                    {"ev":"sent","id":7,"ok":true}                  a send finished ("error" when not ok)
//                    {"ev":"error","message":"…"}                    a radio problem worth logging
//   plugin → helper  {"op":"send","id":7,"pdu":"<hex>"}             advertise one PDU
import { EventEmitter } from 'node:events';
import { createConnection, type Socket } from 'node:net';

export const RADIO_PROTOCOL_VERSION = 1;

export interface RadioEvents {
  pdu: [pdu: Buffer, rssi: number];
  up: [];
  down: [reason: string];
  problem: [message: string];
}

/** How long a send waited behind earlier ones, and how long the helper took to put it on the air. */
export interface SendTiming {
  waitedMs: number;
  airMs: number;
}

export interface Radio extends EventEmitter<RadioEvents> {
  readonly isUp: boolean;
  /** Advertises one network PDU; resolves once the helper has sent it (with its timing, if known). */
  send(pdu: Buffer): Promise<SendTiming | void>;
  close(): void;
}

interface Waiting {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class HelperRadio extends EventEmitter<RadioEvents> implements Radio {
  private socket: Socket | null = null;
  private buffer = '';
  private nextId = 1;
  private readonly waiting = new Map<number, Waiting>();
  private retryMs = 1000;
  private retryTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private up = false;
  /** The previous send: each waits for it (see send). */
  private queue: Promise<void> = Promise.resolve();
  /** Why the last connection attempt failed, for the "down" message. */
  private lastError = '';
  /** "down" was already reported for this outage (it's reported once, not on every retry). */
  private reportedDown = false;

  constructor(
    private readonly path: string,
    private readonly sendTimeoutMs = 5000,
  ) {
    super();
  }

  get isUp(): boolean {
    return this.up;
  }

  start(): void {
    this.connect();
  }

  /**
   * Sends go to the helper one at a time: it advertises each for about 300 ms, so with several
   * outstanding, the later ones would time out while still queued there (and be sent twice).
   */
  send(pdu: Buffer): Promise<SendTiming> {
    const asked = Date.now();
    const mine = this.queue.then(async () => {
      const started = Date.now();
      await this.sendNow(pdu);
      return { waitedMs: started - asked, airMs: Date.now() - started };
    });
    this.queue = mine.then(
      () => {},
      () => {},
    );
    return mine;
  }

  private sendNow(pdu: Buffer): Promise<void> {
    if (!this.up || !this.socket) return Promise.reject(new Error('the radio helper is not connected'));
    const id = this.nextId++;
    const socket = this.socket;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('the radio helper did not answer'));
      }, this.sendTimeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      socket.write(`${JSON.stringify({ op: 'send', id, pdu: pdu.toString('hex') })}\n`);
    });
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.socket?.destroy();
    this.markDown('closed');
  }

  private connect(): void {
    if (this.closed) return;
    const socket = createConnection(this.path);
    this.socket = socket;
    socket.setEncoding('utf8');
    // Something is listening but never says hello (a stuck helper): drop it and try again instead of waiting for ever.
    const helloTimer = setTimeout(() => {
      if (this.socket === socket && !this.up) {
        this.lastError = 'the radio helper did not say hello within 10 seconds';
        socket.destroy();
      }
    }, 10_000);
    helloTimer.unref?.();
    socket.on('data', (chunk: string) => {
      try {
        this.receive(chunk);
      } catch (err) {
        // A listener that threw must not become an uncaught exception: drop the link and reconnect.
        this.lastError = `an error handling the radio helper's message: ${(err as Error).message}`;
        socket.destroy();
      }
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      // Reported once per outage through "down"; the reason helps the first message.
      this.lastError = err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? `no radio helper at ${this.path}` : err.message;
    });
    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (this.socket === socket) this.socket = null;
      this.markDown(this.lastError || 'the radio helper closed the connection');
      this.scheduleRetry();
    });
  }


  private scheduleRetry(): void {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      try {
        this.connect();
      } catch {
        // A connection that can't even be started (a bad port, say) is tried again later, never thrown from a timer.
        this.scheduleRetry();
      }
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
  }

  private markDown(reason: string): void {
    for (const [, w] of this.waiting) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
    this.waiting.clear();
    this.buffer = '';
    if (this.up) {
      this.up = false;
      this.emit('down', reason);
    } else if (!this.reportedDown) {
      this.emit('down', reason);
    }
    this.reportedDown = true;
  }


  private receive(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > 1_000_000) {
      this.socket?.destroy(new Error('the radio helper sent too much without a line break'));
      return;
    }
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.handle(line);
    }
  }

  private handle(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.emit('problem', 'the radio helper sent a line that is not JSON');
      return;
    }
    switch (msg.ev) {
      case 'hello':
        if (msg.version !== RADIO_PROTOCOL_VERSION) {
          this.emit('problem', `the radio helper speaks protocol ${String(msg.version)}, the plugin ${RADIO_PROTOCOL_VERSION}: update both together`);
          this.socket?.destroy();
          return;
        }
        this.up = true;
        this.reportedDown = false;
        this.lastError = '';
        this.retryMs = 1000;
        this.emit('up');
        return;
      case 'rx': {
        if (typeof msg.pdu !== 'string' || !/^([0-9a-f]{2})+$/i.test(msg.pdu)) return;
        this.emit('pdu', Buffer.from(msg.pdu, 'hex'), typeof msg.rssi === 'number' ? msg.rssi : 0);
        return;
      }
      case 'sent': {
        const w = typeof msg.id === 'number' ? this.waiting.get(msg.id) : undefined;
        if (!w) return;
        this.waiting.delete(msg.id as number);
        clearTimeout(w.timer);
        if (msg.ok === true) w.resolve();
        else w.reject(new Error(`the radio couldn't send: ${typeof msg.error === 'string' ? msg.error : 'unknown error'}`));
        return;
      }
      case 'error':
        this.emit('problem', `radio helper: ${typeof msg.message === 'string' ? msg.message : 'unknown error'}`);
        return;
      default:
        return;
    }
  }
}
