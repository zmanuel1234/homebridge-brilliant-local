// Commands on a Brilliant panel over SSH as root, with the password Brilliant emails for Root SSH.
// The password is only used to log in: never stored or logged.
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
}

/** A login problem, worded for the settings page. */
export class PanelLoginError extends Error {}

export function loginMessage(err: Error & { code?: string; level?: string }): string {
  if (err.code === 'ECONNREFUSED') return "Root SSH is off on this panel: turn it on in the Brilliant app (Settings → Advanced Settings → Root SSH Login), then try again";
  if (err.code === 'ETIMEDOUT' || err.code === 'EHOSTUNREACH' || /timed out/i.test(err.message)) return "the panel didn't answer: check its address, and that it's on";
  if (err.level === 'client-authentication') return "the panel refused the password: use the panel's root password (the one Brilliant emailed when Root SSH was turned on, or the one you set)";
  return `couldn't connect to the panel (${err.code ?? err.message})`;
}

export function connectPanel(host: string, password: string, options: { port?: number; readyTimeoutMs?: number } = {}): Promise<PanelShell> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => password)));
    conn.once('ready', () => resolve(new SshShell(conn)));
    conn.once('error', (err) => reject(new PanelLoginError(loginMessage(err as Error & { code?: string; level?: string }))));
    conn.connect({
      host,
      port: options.port ?? 22,
      username: 'root',
      password,
      tryKeyboard: true,
      // IPv4: the agent listens on IPv4 and only lets in the address this login comes from.
      forceIPv4: true,
      readyTimeout: options.readyTimeoutMs ?? 15_000,
      // A panel on the home network, whose key changes with each panel update: nothing to pin it to.
      hostVerifier: () => true,
    });
  });
}

class SshShell implements PanelShell {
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
          stream.signal('KILL');
          stream.close();
          reject(new Error(`the panel didn't finish within ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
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
