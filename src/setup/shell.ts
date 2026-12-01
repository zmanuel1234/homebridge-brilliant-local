// Commands on a Brilliant panel over SSH as root, with the password Brilliant emails for Root SSH.
// The password is only used to log in: never stored or logged.
import { createHash } from 'node:crypto';
import { Client, type ClientChannel } from 'ssh2';

export interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface PanelShell {
  /** Runs a command in the panel's shell, with `stdin` as its input. */
  run(command: string, stdin?: Buffer | string, timeoutMs?: number): Promise<RunResult>;
  close(): void;
  /** The panel's SSH host key fingerprint (SHA256:…), when known. */
  hostKey?: string;
}

/** The SSH host key fingerprint, as OpenSSH shows it. */
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/**
 * The panel answered with a different SSH identity than last time. Refused before the password is
 * sent. Normal after a panel software update; otherwise something else may be answering for it.
 */
export class HostKeyChangedError extends Error {
  constructor(readonly hostKey: string) {
    super(
      "this panel's identity changed since it was last set up. That's normal after a panel software update; if the panel hasn't updated, stop and check that the address is right. To go on, enter the password and click again: the new identity is accepted then",
    );
  }
}

/** A login problem, worded for the settings page. */
export class PanelLoginError extends Error {}

export function loginMessage(err: Error & { code?: string; level?: string }): string {
  if (err.code === 'ECONNREFUSED') return "Root SSH is off on this panel: turn it on in the Brilliant app (Settings → Advanced Settings → Root SSH Login), then try again";
  if (err.code === 'ETIMEDOUT' || err.code === 'EHOSTUNREACH' || /timed out/i.test(err.message)) return "the panel didn't answer: check its address, and that it's on";
  if (err.level === 'client-authentication') return "the panel refused the password: use the panel's root password (the one Brilliant emailed when Root SSH was turned on, or the one you set)";
  return `couldn't connect to the panel (${err.code ?? err.message})`;
}

export function connectPanel(
  host: string,
  password: string,
  options: { port?: number; readyTimeoutMs?: number; /** The fingerprint the panel must have, if known. */ hostKey?: string } = {},
): Promise<PanelShell> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let seen = '';
    conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => password)));
    conn.once('ready', () => {
      const shell = new SshShell(conn);
      shell.hostKey = seen;
      resolve(shell);
    });
    // `on`, not `once`: a second error after the first (a socket error after a refused login) must
    // not become an uncaught exception. Only the first one counts.
    let failed = false;
    conn.on('error', (err) => {
      if (failed) return;
      failed = true;
      conn.end();
      if (options.hostKey && seen && seen !== options.hostKey) return reject(new HostKeyChangedError(seen));
      reject(new PanelLoginError(loginMessage(err as Error & { code?: string; level?: string })));
    });
    conn.once('close', () => {
      if (failed) return;
      failed = true;
      reject(new PanelLoginError("the panel closed the connection before the login finished"));
    });
    conn.connect({
      host,
      port: options.port ?? 22,
      username: 'root',
      password,
      tryKeyboard: true,
      // IPv4: the agent listens on IPv4 and only lets in the address this login comes from.
      forceIPv4: true,
      readyTimeout: options.readyTimeoutMs ?? 15_000,
      // The key is remembered from the first login (by the settings page) and checked from then on,
      // before the password is sent. A panel update may change it: the page then asks to accept it.
      hostVerifier: (key: Buffer) => {
        seen = fingerprint(key);
        return !options.hostKey || seen === options.hostKey;
      },
    });
  });
}

class SshShell implements PanelShell {
  hostKey?: string;

  constructor(private readonly conn: Client) {
    conn.on('error', () => {}); // later errors end the running command instead
  }

  run(command: string, stdin?: Buffer | string, timeoutMs = 60_000): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      this.conn.exec(command, (err, stream: ClientChannel) => {
        if (err) return reject(err);
        const out: Buffer[] = [];
        let errText = '';
        const timer = setTimeout(() => {
          try {
            stream.signal('KILL');
            stream.close();
          } catch {
            // already closed
          }
          reject(new Error(`the panel didn't finish within ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
        stream.on('error', () => {}); // the close below ends the command
        stream.on('data', (d: Buffer) => out.push(d));
        stream.stderr.on('data', (d: Buffer) => {
          if (errText.length < 64 * 1024) errText += d.toString();
        });
        stream.on('close', (code: number | null) => {
          clearTimeout(timer);
          resolve({ code: code ?? null, stdout: Buffer.concat(out), stderr: errText });
        });
        stream.end(stdin ?? '');
      });
    });
  }

  close(): void {
    this.conn.end();
  }
}
