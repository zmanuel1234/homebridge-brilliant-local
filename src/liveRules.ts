// Picks up changes to the motion rules while the plugin runs: when Homebridge's config.json changes (the settings page's
// Save), the plugin's own block is read again and, if its "motionRules" part is different, the rules change at once, with
// no restart of the child bridge. Only the rules: any other setting still needs a restart, and the log says so.
import { readFileSync, unwatchFile, watchFile } from 'node:fs';
import type { Logging } from 'homebridge';

import { parseMotionRules, type MotionRulesSettings } from './rules/settings.js';

export interface LiveRulesOptions {
  /** Homebridge's config.json. */
  path: string;
  /** The platform's name in it ("BrilliantLocal"). */
  platform: string;
  /** The settings this plugin started with, to tell its block apart when config.json has more than one for the platform. */
  startedWith: Record<string, unknown>;
  apply: (settings: MotionRulesSettings) => void;
  log: Logging;
  /** How often the file is looked at, in ms (it is cheap: a look at its modification time). */
  intervalMs?: number;
  /** For tests. */
  read?: (path: string) => string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** JSON with the keys in order, so a file saved with its keys in another order reads as the same. */
const canon = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
};

/** The block without its rules and without Homebridge's own bookkeeping (_bridge): what a restart would be needed for. */
const rest = (block: Record<string, unknown>): string => {
  const { motionRules: _rules, _bridge: _bridgeSettings, ...others } = block;
  return canon(others);
};

export class LiveRules {
  private applied: string;
  private restSeen: string;
  private warnedMany = false;
  private warnedBroken = false;
  private watching = false;
  private retry: NodeJS.Timeout | null = null;
  private readonly listener = (): void => this.check();

  constructor(private readonly o: LiveRulesOptions) {
    this.applied = canon(o.startedWith.motionRules ?? null);
    this.restSeen = rest(o.startedWith);
  }

  start(): void {
    if (this.watching) return;
    this.watching = true;
    // Polling is slower than a file watcher but doesn't miss a file that is replaced (how Homebridge's UI saves it).
    watchFile(this.o.path, { interval: this.o.intervalMs ?? 2000, persistent: false }, this.listener);
    this.check(true); // the file may already differ from what the plugin was started with
  }

  stop(): void {
    if (!this.watching) return;
    this.watching = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    unwatchFile(this.o.path, this.listener);
  }

  /** Reads config.json now and applies the rules if they changed. Never throws. */
  check(first = false): void {
    try {
      this.look(first);
    } catch (err) {
      this.o.log.warn(`Motion rules: couldn't check the settings for changes (${(err as Error).message}).`);
    }
  }

  private look(first: boolean): void {
    let config: unknown;
    try {
      config = JSON.parse((this.o.read ?? ((p) => readFileSync(p, 'utf8')))(this.o.path));
    } catch {
      // Being written, or not valid JSON for the moment: the next change looks again. Said once, since it may be a real mistake.
      if (!this.warnedBroken) {
        this.warnedBroken = true;
        this.o.log.warn("Motion rules: config.json can't be read as it is now, so changes to the rules aren't picked up until it is valid again.");
      }
      // A save that was still being written when it was read: look once more shortly, without waiting for another change.
      if (this.watching && !this.retry) {
        this.retry = setTimeout(() => {
          this.retry = null;
          this.check();
        }, 1000);
        this.retry.unref?.();
      }
      return;
    }
    this.warnedBroken = false;
    const platforms = isObject(config) && Array.isArray(config.platforms) ? config.platforms.filter((p): p is Record<string, unknown> => isObject(p) && p.platform === this.o.platform) : [];
    let block: Record<string, unknown> | undefined = platforms.length === 1 ? platforms[0] : undefined;
    if (!block && platforms.length > 1) {
      // Several blocks for this platform: the one that is the same as this one, apart from the rules.
      const same = platforms.filter((p) => rest(p) === this.restSeen);
      if (same.length === 1) block = same[0];
      else if (!this.warnedMany) {
        this.warnedMany = true;
        this.o.log.warn(`Motion rules: config.json has ${platforms.length} "${this.o.platform}" blocks and this one can't be told apart, so changes to the rules need a restart.`);
      }
    }
    if (!block) return;

    const others = rest(block);
    if (first) this.restSeen = others; // the file's own form of the block is the baseline
    if (others !== this.restSeen) {
      this.restSeen = others;
      this.o.log.info('Settings other than the motion rules changed: restart the plugin (its child bridge) for those to take effect.');
    }
    const json = canon(block.motionRules ?? null);
    if (json === this.applied) return;
    const errors: string[] = [];
    const settings = parseMotionRules(block.motionRules, errors);
    this.o.log.info('Motion rules: the settings changed, applying the rules now.');
    for (const error of errors) this.o.log.warn(`Settings: ${error}`);
    this.o.apply(settings); // if this throws, the same rules are tried again at the next change
    this.applied = json;
  }
}
