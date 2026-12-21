// Keeps each panel's own "motion level reporting" on while the motion level log is on (mesh.logSensorLevels and
// mesh.keepPanelLevels), so the log has the panels' levels all day, not only for five minutes.
//
// The panel turns reporting off by itself 5 minutes after it was turned on (a fixed timer in Brilliant's faceplate
// code, measured on a panel). This only turns it on again, through the agent's one allowed write for it (own_config
// motionScore 1), the same as the settings page's Turn on:
//   - when the panel stops reporting its level (it turned reporting off), at once;
//   - about a minute before the 5 minutes are up (every 4 minutes, counted from when the last write was sent), if setting
//     it on again restarts the panel's timer (then there's no gap). Measured: 4½ minutes plus the 15-second check left
//     too little room when the agent was busy, and the panel turned it off just before the refresh landed.
//     If it doesn't (the panel still turns it off shortly after), that's noted and it only does the first.
// It never turns reporting off: when the log is turned off or the plugin stops, nothing re-arms it and the panel's own
// timer turns it off within 5 minutes. Turning it off on the settings page pauses this for that panel (until it is
// turned on there again, or the plugin restarts). An agent too old for the setting, or a panel that doesn't let it be
// changed, is left alone after one warning.
import type { Logging } from 'homebridge';

export interface KeeperClient {
  readonly isUp: boolean;
  readonly state: { motionLevel: number | null } | null;
  ownConfig(key: string, value: number): Promise<{ before: number | null; now: number }>;
}

export interface PanelLevelKeeperOptions {
  log: Pick<Logging, 'info' | 'warn' | 'debug'>;
  now?: () => number;
  /** Set it on again this long after it was last set, while it is still on (the panel's timer is 5 minutes). */
  refreshMs?: number;
  /** An "off" this soon after a refresh means the refresh didn't restart the panel's timer. */
  refreshProofMs?: number;
  /** The panel's own timer (it turns reporting off this long after it was turned on). */
  panelTimerMs?: number;
  /** After turning it on, how long to wait for the panel's level before taking it as not working. */
  levelWaitMs?: number;
  /** How often each panel is looked at. */
  checkMs?: number;
  /** After a failed write, the first wait before trying again (doubled each time, up to `maxBackoffMs`). */
  backoffMs?: number;
  maxBackoffMs?: number;
}

const REFRESH_MS = 240_000;
const REFRESH_PROOF_MS = 120_000;
const PANEL_TIMER_MS = 300_000;
/** How close to the panel's 5 minutes an "off" must come to be its timer (and not a disconnect or the Brilliant app). */
const TIMER_SLACK_MS = 30_000;
const LEVEL_WAIT_MS = 30_000;
const CHECK_MS = 15_000;
const BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 15 * 60_000;
/** A write failing again and again is warned about at most this often. */
const WARN_EVERY_MS = 60 * 60_000;

interface Panel {
  name: string;
  client: KeeperClient;
  paused: boolean;
  unsupported: boolean;
  busy: boolean;
  /** When it was last set on by this (null: not yet). */
  armedAt: number | null;
  /** When it was last set on again while still on (a refresh), or null. */
  refreshedAt: number | null;
  /** null: not known yet; false: a refresh doesn't restart the panel's timer, so only re-arm after it turns off. */
  refreshWorks: boolean | null;
  /** Turned on at this time and no level has come yet (null: not waiting). */
  awaitingSince: number | null;
  failures: number;
  nextTryAt: number;
  warnedAt: number;
}

export class PanelLevelKeeper {
  private readonly panels = new Map<string, Panel>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly o: PanelLevelKeeperOptions) {
    this.now = o.now ?? Date.now;
  }

  add(name: string, client: KeeperClient): void {
    this.panels.set(name, { name, client, paused: false, unsupported: false, busy: false, armedAt: null, refreshedAt: null, refreshWorks: null, awaitingSince: null, failures: 0, nextTryAt: 0, warnedAt: -Infinity });
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.o.log.info(`Panels: keeping motion level reporting on while the level log is on (${[...this.panels.keys()].join(', ') || 'no panels'}).`);
    this.timer = setInterval(() => {
      for (const p of this.panels.values()) this.check(p);
    }, this.o.checkMs ?? CHECK_MS);
    this.timer.unref();
    for (const p of this.panels.values()) this.check(p);
  }

  /** Nothing is set any more; the panels' own timers turn reporting off within 5 minutes. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The panel's level changed (null: it stopped reporting it, or the panel went away). */
  onLevel(name: string, level: number | null): void {
    const p = this.panels.get(name);
    if (!p || this.stopped) return;
    if (level !== null) {
      // Its level came: it works (a write that succeeds but brings no level doesn't count).
      p.awaitingSince = null;
      p.failures = 0;
      return;
    }
    const t = this.now();
    // Turned off by the panel's timer (connected, about 5 minutes after it was last turned on) soon after a refresh: the
    // refresh didn't restart the timer. A disconnect, or the Brilliant app's Motion screen closing, doesn't count.
    const timer = this.o.panelTimerMs ?? PANEL_TIMER_MS;
    const atTimer = p.armedAt !== null && Math.abs(t - p.armedAt - timer) <= TIMER_SLACK_MS;
    if (p.client.isUp && atTimer && p.refreshedAt !== null && p.refreshWorks !== false && t - p.refreshedAt < (this.o.refreshProofMs ?? REFRESH_PROOF_MS)) {
      // Turned off soon after it was set on again: setting it again doesn't restart the panel's timer.
      p.refreshWorks = false;
      this.o.log.info(`[${name}] The panel doesn't restart its 5-minute motion level timer when it is set on again, so it is turned on again each time the panel turns it off (a gap of a few seconds every 5 minutes).`);
    }
    this.check(p);
  }

  /** The panel's connection came up: look at it soon (its first state says whether reporting is on). */
  onUp(name: string): void {
    const p = this.panels.get(name);
    if (!p) return;
    if (p.failures === 0) p.nextTryAt = 0; // after failures the back-off stands, connection or not
    setTimeout(() => this.check(p), 3000).unref();
  }

  /** The settings page changed the panel's reporting: off pauses keeping it on for that panel, on resumes it. */
  onUserSet(name: string, on: boolean): void {
    const p = this.panels.get(name);
    if (!p || p.paused === !on) return;
    p.paused = !on;
    if (on) {
      p.armedAt = this.now();
      p.refreshedAt = null;
    }
    this.o.log.info(on ? `[${name}] Motion level reporting turned on on the settings page: kept on again while the level log is on.` : `[${name}] Motion level reporting turned off on the settings page: not kept on for this panel until it is turned on there again (or the plugin restarts).`);
  }

  private check(p: Panel): void {
    if (this.stopped || p.paused || p.unsupported || p.busy || !p.client.isUp || !p.client.state) return;
    const t = this.now();
    if (t < p.nextTryAt) return;
    const level = p.client.state.motionLevel;
    if (level === null) {
      if (p.awaitingSince !== null) {
        // Turned on, but no level came: a panel that takes the setting but doesn't report (or a level the agent can't
        // read). Not a reason to write again every check: a failure, with the back-off.
        if (t - p.awaitingSince < (this.o.levelWaitMs ?? LEVEL_WAIT_MS)) return;
        p.awaitingSince = null;
        this.failed(p, 'the panel took the setting but reported no level');
        return;
      }
      void this.arm(p, false);
      return;
    }
    p.awaitingSince = null;
    p.failures = 0;
    // On: set it again a little before the panel's 5 minutes are up, unless that has been seen not to help.
    const last = p.refreshedAt ?? p.armedAt;
    if (p.refreshWorks !== false && last !== null && t - last >= (this.o.refreshMs ?? REFRESH_MS)) void this.arm(p, true);
    // Already on when first seen (turned on elsewhere): count from now.
    if (last === null) p.armedAt = t;
  }

  private async arm(p: Panel, refresh: boolean): Promise<void> {
    p.busy = true;
    // Counted from when the write was sent: the panel may set it (and start its timer) before the answer comes back.
    const t = this.now();
    try {
      await p.client.ownConfig('motionScore', 1);
      if (refresh) p.refreshedAt = t;
      else {
        p.armedAt = t;
        p.refreshedAt = null;
        // Its level should come within seconds; until then (or until it is taken as a failure) no more writes.
        // (from the answer: a slow write mustn't use up the wait before the level can come)
        p.awaitingSince = p.client.state?.motionLevel === null ? this.now() : null;
      }
      p.nextTryAt = 0;
      this.o.log.debug(`[${p.name}] Motion level reporting ${refresh ? 'set on again before the panel\'s 5 minutes were up' : 'turned on again'} (the level log is on).`);
    } catch (err) {
      const message = (err as Error).message;
      if (/not a setting this agent changes|does not let|did not show/.test(message)) {
        p.unsupported = true;
        this.o.log.warn(`[${p.name}] Motion level reporting can't be kept on (${message}). Install the agent again on the Setup tab; until then this panel's levels are logged only when you turn reporting on yourself.`);
        return;
      }
      this.failed(p, message);
    } finally {
      p.busy = false;
    }
  }

  /** A try that didn't work: wait longer each time; warned about at most once an hour. */
  private failed(p: Panel, message: string): void {
    p.failures++;
    const wait = Math.min((this.o.backoffMs ?? BACKOFF_MS) * 2 ** (p.failures - 1), this.o.maxBackoffMs ?? MAX_BACKOFF_MS);
    const t = this.now();
    p.nextTryAt = t + wait;
    const line = `[${p.name}] Couldn't turn motion level reporting on again (${message}); trying again in ${Math.round(wait / 1000)} s.`;
    if (t - p.warnedAt >= WARN_EVERY_MS) {
      p.warnedAt = t;
      this.o.log.warn(line);
    } else {
      this.o.log.debug(line);
    }
  }
}
