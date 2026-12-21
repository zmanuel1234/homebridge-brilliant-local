// The motion rules: when a sensor sees someone, switch a light on (at the brightness of the time
// profile that fits), and switch it off again once nobody has been seen for a while. It knows
// nothing about Bluetooth or Home: it is told what happened (motion, a light's state) and asks
// for what it wants done through `RulesEnv`, so it can be tested with a fake clock and fake lights.
//
// The rules it follows:
//  - Each light has a quiet time. Any motion from any of the light's sensors restarts it; it runs
//    from the last motion heard, because a missed "motion started" or "cleared" message is normal.
//  - A light the rules switched on is switched off after the quiet time. A light switched on by
//    anything else (the wall switch, Home, the panel, a scene) counts as "by hand" and is left
//    alone, unless the light's rule says otherwise or it is in vacancy mode.
//  - After a light is switched off by anything but the rules, they don't switch it on again until
//    the area has been quiet for the quiet time, so a light you just turned off doesn't come back.
//  - A command that fails is tried again a few times; a light that keeps failing is flagged.

import { DEFAULT_SMOOTHING, capStep, curveLevel, type Smoothing } from './curve.js';
import { blockOver, dueStep, firstFit, mayTurnOff as mayOff, offStep, onStep } from './decide.js';
import { clockActive, lineDay, parseClock } from './windows.js';

export { parseClock };

/** However the settings were edited, a quiet time is kept between these: shorter would make lights flap, longer would leave them on all day. */
export const MIN_HOLD_SECONDS = 30;
/** The rules ask a light for its state at most this often (ms), when they act on a light they think is on. */
export const READ_EVERY_MS = 30_000;
/** A step of a gradual change asks the light whether it is on at most this often. */
const RAMP_ASK_EVERY_MS = 60_000;
export const MAX_HOLD_SECONDS = 12 * 3600;

export type TimeWindow =
  | { kind: 'always' }
  /** From sunset to sunrise. */
  | { kind: 'sun' }
  /** From sunrise to sunset (the daylight hours: the opposite of 'sun'). */
  | { kind: 'day' }
  /** "HH:MM" to "HH:MM" on the clock; it may pass midnight (19:00 to 06:00). */
  | { kind: 'clock'; from: string; to: string };

/** What to do when one of `sensors` sees motion during `when`. The first profile that fits wins. */
export interface Profile {
  name: string;
  /** Mesh addresses of the sensors (switches, or panels) this profile listens to. */
  sensors: number[];
  when: TimeWindow;
  /** 1 to 100. */
  brightness: number;
  /** Days it applies on (0 Sunday to 6 Saturday); none: every day. A window past midnight (a clock window, or sunset to sunrise) counts for the day it started. */
  days?: number[];
  /** The quiet time to use while this profile is the one motion matched, in seconds; the rule's when not set. */
  holdSeconds?: number;
}

/**
 * auto: switches on and off by itself. vacancy: never switches on, switches off after the hold
 * time (also a light turned on by hand). onOnly: switches on, never off.
 */
export type LightMode = 'auto' | 'vacancy' | 'onOnly';

export interface LightRule {
  /** The light's mesh address. */
  light: number;
  name: string;
  mode: LightMode;
  /** How long without motion before the light goes off, in seconds. */
  holdSeconds: number;
  /** In auto mode: also switch off a light that was turned on by hand. */
  offAfterManual: boolean;
  /**
   * After the light is switched off by hand, seconds before motion may switch it on again, counted from that
   * switch-off whatever the motion does. Unset: it waits until the area has been quiet for the quiet time
   * (every motion restarts that wait).
   */
  stayOffSeconds?: number;
  /**
   * When someone switches the light on by hand (the wall switch, the panel, Home's on/off) and it comes on at some
   * level, set it to this instead: with `follow`, the brightness of the profile whose time and days fit now (a hand
   * switch-on has no sensor, so only the time counts); otherwise, or when no profile fits, `percent`. Neither: nothing
   * is changed. Never for a level chosen with Home's brightness slider, and never in vacancy mode or in a preview.
   */
  handOn?: { follow: boolean; percent?: number };
  /** Preview only: decides and says what it would do, but switches nothing. */
  preview?: boolean;
  /**
   * Gradual change: when the time line that fits a light's sensor changes (to a line with another brightness), a light the
   * rules switched on moves to the new brightness over this many minutes (1 to 60) instead of keeping the old one. The ramp
   * never outlasts the new line (it ends where that line ends or another takes over). Unset: no ramp, the brightness is
   * chosen only when the light switches on.
   */
  rampMinutes?: number;
  /** With `rampMinutes`: a light follows each change of the time line from wherever it is (a level set by hand included), over the same minutes. */
  rampHand?: boolean;
  /** How the change moves (scale, easing, step interval, largest step); undefined: the defaults of `DEFAULT_SMOOTHING`. */
  smoothing?: Smoothing;
  /** Dim before off: when the quiet time is up, go to `percent` for `seconds` first (motion then brings the light back). Only for a light the rules switched on. */
  dim?: { percent: number; seconds: number };
  profiles: Profile[];
}

export interface RulesEnv {
  now(): number;
  /** Minutes since midnight on the clock at the Pi. */
  localMinutes(ms: number): number;
  /** Day of the week on the clock at the Pi, 0 Sunday to 6 Saturday (the clock's own when not given). */
  localDay?(ms: number): number;
  /** True from sunset to sunrise; null when the place isn't known. */
  isDark(ms: number): boolean | null;
  turnOn(light: number, brightness: number): Promise<void>;
  turnOff(light: number): Promise<void>;
  /** Asks the light for its state; the answer arrives as an ordinary report (`onLightState`). Optional: without it nothing is re-read. */
  readLight?(light: number): Promise<void>;
  /** The light's brightness in percent, as it reports it. Optional: without it a hand switch-on's level can't be corrected. */
  readLevel?(light: number): Promise<number>;
  /** Sets the brightness of a light that is on (percent). Optional, as above. */
  setLevel?(light: number, percent: number): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** A sensor's name for the log and the status, when known. */
  sensorName?(address: number): string | null;
  log: { debug(m: string): void; info(m: string): void; warn(m: string): void };
}

export interface RulesOptions {
  /** Pauses between the tries of a command (so 3 tries with these 2 pauses). */
  retryPausesMs?: number[];
  /** How long after a command the matching report from the light is still taken as its own echo. */
  echoMs?: number;
  /** This many failed commands on one light within `failureWindowMs` raise a warning. */
  failuresForWarning?: number;
  failureWindowMs?: number;
  /** After a command has failed, how long before the next one (the nth failure in a row waits the nth value, the last one from then on). */
  backoffMs?: number[];
}

export interface LightStatus {
  light: number;
  name: string;
  on: boolean | null;
  /** Who switched it on: the rules, or someone by hand (null when off or unknown). */
  origin: 'rule' | 'manual' | null;
  /** Switched off by hand: the rules wait for the area to be quiet. */
  waitingForQuiet: boolean;
  lastMotionAt: number | null;
  /** What the rules last did to this light, and why, in plain words (null before they did anything). */
  lastDecision: string | null;
  /** The last few of those, newest first. */
  activity: string[];
  /** A preview rule: nothing is switched; `on` is then what the light would be if the rules were running it. */
  preview: boolean;
  /** Failed commands recently, and whether that is enough to warn about. */
  recentFailures: number;
  warning: boolean;
}

/** One motion event, for the page's "Recent motion" list. */
export interface MotionEvent {
  /** When it was last seen (repeats of the same thing within a minute are one entry with a count). */
  at: number;
  /** The sensor or input, by the name the plugin gives it. */
  source: string;
  /** The light of the rule that listens to it. */
  light: string;
  /** What the rules did about it, in words. */
  outcome: string;
  /** How many times in a row (within a minute of each other). */
  count: number;
}

const MOTION_EVENTS_KEPT = 40;
const MOTION_REPEAT_MS = 60_000;

interface LightState {
  on: boolean | null;
  origin: 'rule' | 'manual' | null;
  /** When the light was last seen to come on (or first seen on). */
  onSince: number;
  lastMotion: number;
  /** The quiet time (ms) set by the profile the latest matching motion fell in; null: the rule's own. */
  hold: number | null;
  blocked: boolean;
  /** When the rules last asked the light for its state, and whether that read is still out (a "found off" then means a missed message). */
  lastRead: number;
  reading: boolean;
  /** An "off" answer to the rules' own question is being checked by asking once more (see `onLightState`). */
  confirming: boolean;
  /** Numbers the rules' questions, so a late settle of an old one cannot clear the flags of a newer one. */
  readId: number;
  /** The wait (ms) of a rule with a fixed stay-off time, taken when the light was switched off; null: wait for quiet. */
  blockFixed: number | null;
  busy: boolean;
  expected: { on: boolean; until: number; fromOff?: boolean } | null;
  failures: number[];
  warned: boolean;
  lastDecision: string | null;
  /** The last few decisions, newest first. */
  activity: string[];
  /** Commands failed in a row, and when the next one may be tried. */
  streak: number;
  retryAt: number;
  /** When the light was switched off by something else (the quiet time counts from then, or from the last motion if later). */
  blockedAt: number;
  /** Counts the reports that weren't the rules' own: a command that finishes after one of them doesn't overwrite it. */
  gen: number;
  /** The sensor behind the last motion. */
  lastSensor: number | null;
  /** The brightness the rules last switched the light on at (null: not switched on by them). */
  level: number | null;
  /** Set while the light is dimmed before going off: when that began. */
  dimmedAt: number | null;
  /** The "Test this rule" button switched a light of a preview rule for real: what follows (the switch off) is real too, until it is off. */
  testReal: boolean;
  /** When Home's brightness slider last asked for a level on this light: a level chosen on purpose, not to be corrected. */
  homeLevelAt: number;
  /** The switch-on (its gen) whose level is being read or set. */
  fixingLevel: number | null;
  /** Gradual change: when a step was last tried, and until when it is left alone (someone else moved the level). */
  rampAt: number;
  rampDueAt: number;
  /** What an outside switch-off changed, kept for a moment so a false "off" (followed at once by "on") can be undone. */
  flicker: { at: number; origin: 'rule' | 'manual' | null; level: number | null; rampLevel: number | null; blocked: boolean; blockedAt: number; blockFixed: number | null; dimmedAt: number | null; onSince: number; lastDecision: string | null; activity: string[] } | null;
  /** The level the gradual change last knew a light not switched on by the rules to have (null: not read yet). */
  rampLevel: number | null;
  rampOffUntil: number;
  rampBusy: boolean;
  /** When the change last worked out for this light ends (ms), until its last step has been sent: that step isn't held back by the pause between steps. */
  rampEndAt: number;
  /** With `rampHand`: the change (its start time in ms; 0 for none) this light's own starting level was taken for, and that level. */
  handChange: number;
  handFrom: number;
  /** How far along the change the light's own level was taken (0 to 1): the curve runs from there to the new level. */
  handAt: number;
}

/** How many decisions a light remembers for the page. */
const ACTIVITY_MAX = 8;

/** A level Home's slider asked for this recently (ms) is the person's choice: a hand switch-on's level is then left alone. */
const HOME_LEVEL_MS = 15_000;
/** The longest gradual change a rule may ask for, in minutes, and how often a step is sent at most (ms). */
export const MAX_RAMP_MINUTES = 60;
const FLICKER_MS = 3_000; // an outside "off" followed by "on" this quickly is a false report, not someone at the switch
const RAMP_EVERY_MS = 10_000; // a step about every 10 seconds, each about 2 % of the level: too small to see
const RAMP_GRACE_MS = 120_000; // the last step still lands this long after the change ends (retried every 10 s if it fails)
/** A light within this many percent of the wanted level is left as it is. */
const LEVEL_CLOSE = 2;

const DEFAULTS: Required<RulesOptions> = {
  retryPausesMs: [3000, 6000],
  echoMs: 15_000,
  failuresForWarning: 3,
  failureWindowMs: 60 * 60_000,
  backoffMs: [30_000, 60_000, 120_000, 300_000, 600_000],
};

export function holdMs(rule: LightRule): number {
  const seconds = Number.isFinite(rule.holdSeconds) ? rule.holdSeconds : 300;
  return Math.min(MAX_HOLD_SECONDS, Math.max(MIN_HOLD_SECONDS, seconds)) * 1000;
}

/** A profile's own quiet time in ms, kept within the same limits as a rule's; null when the profile sets none. */
function profileHoldMs(profile: Profile | undefined): number | null {
  const seconds = profile?.holdSeconds;
  if (seconds === undefined || !Number.isFinite(seconds)) return null;
  return Math.min(MAX_HOLD_SECONDS, Math.max(MIN_HOLD_SECONDS, seconds)) * 1000;
}

export class MotionRules {
  private rules = new Map<number, LightRule>();
  private readonly states = new Map<number, LightState>();
  private readonly opts: Required<RulesOptions>;
  private warnedNoPlace = false;
  private readonly warnedClocks = new Set<string>();
  private stopped = false;
  private motionEvents: MotionEvent[] = [];
  private motionStamp = 0;

  constructor(
    private readonly host: RulesEnv,
    rules: LightRule[],
    options: RulesOptions = {},
  ) {
    // An option that is present but undefined must not wipe out its default.
    this.opts = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
    this.setRules(rules);
  }

  /** New rules take effect at once; the state of each light it already knew is kept (a light that changes between preview and live starts again). */
  setRules(rules: LightRule[]): void {
    const before = this.rules;
    this.rules = new Map(rules.map((r) => [r.light, r]));
    // A light without a rule is forgotten: if a rule is added again later, it starts from what the light then reports, not from an hours-old "on by the rules".
    for (const light of [...this.states.keys()]) if (!this.rules.has(light)) this.states.delete(light);
    for (const rule of rules) {
      let carried: string[] = [];
      const old = before.get(rule.light);
      const wasPreview = old?.preview === true;
      const isPreview = rule.preview === true;
      if (old && wasPreview !== isPreview) {
        // A pretend state means nothing for a live rule, and a real one nothing for a preview: start again, keeping the list of what it did.
        carried = this.states.get(rule.light)?.activity ?? [];
        this.states.delete(rule.light);
      }
      if (!this.states.has(rule.light)) {
        const state: LightState = {
          // A preview rule's light is taken to be off to begin with: what the real light does isn't looked at.
          on: isPreview ? false : null,
          origin: null,
          onSince: 0,
          lastMotion: 0,
          hold: null,
          blocked: false,
          lastRead: 0,
          reading: false,
          confirming: false,
          readId: 0,
          blockFixed: null,
          busy: false,
          expected: null,
          failures: [],
          warned: false,
          lastDecision: null,
          activity: carried,
          streak: 0,
          retryAt: 0,
          blockedAt: 0,
          gen: 0,
          lastSensor: null,
          level: null,
          dimmedAt: null,
          testReal: false,
          homeLevelAt: 0,
          fixingLevel: null,
          rampAt: 0,
          handChange: 0,
          handFrom: 0,
          handAt: 0,
          rampDueAt: 0,
          flicker: null,
          rampLevel: null,
          rampOffUntil: 0,
          rampBusy: false,
          rampEndAt: 0,
        };
        this.states.set(rule.light, state);
        if (old && wasPreview !== isPreview) this.note(state, `${this.clock(this.host.now())} ${isPreview ? 'now in test mode: nothing is switched' : 'now live: it switches the light'}`);
      }
    }
  }

  /** Records a decision: the light's last one, and the short list the page shows. */
  private note(state: LightState, text: string): void {
    state.lastDecision = text;
    state.activity.unshift(text);
    if (state.activity.length > ACTIVITY_MAX) state.activity.length = ACTIVITY_MAX;
  }

  /** Home's brightness slider asked for a level on this light: whoever moves it chose that level. */
  noteHomeLevel(light: number): void {
    const state = this.states.get(light);
    if (state) state.homeLevelAt = this.host.now();
  }

  /** A sensor saw motion (a "motion started" message, or any other sign of it). */
  onMotion(sensor: number): void {
    if (this.stopped) return;
    const now = this.host.now();
    for (const rule of this.rules.values()) {
      if (!rule.profiles.some((p) => p.sensors.includes(sensor))) continue;
      const state = this.states.get(rule.light);
      if (!state) continue;
      state.lastMotion = now;
      state.lastSensor = sensor;
      // The profile this motion falls in sets the quiet time; motion that fits no profile now only restarts the count.
      const matched = firstFit(rule.profiles, (p) => p.sensors.includes(sensor) && this.profileActive(p, now));
      if (matched) state.hold = profileHoldMs(matched);
      this.recheck(rule, state, now);
      const outcome = this.maybeSwitchOn(rule, state, sensor, now);
      this.noteMotion(this.sensorLabel(sensor), rule.name, outcome, now);
    }
  }

  /** The last motion events, newest first, for the page. */
  recentMotion(): MotionEvent[] {
    return this.motionEvents.map((e) => ({ ...e }));
  }

  /** When the list last changed (for deciding when it is worth writing again). */
  motionChangedAt(): number {
    return this.motionStamp;
  }

  private noteMotion(source: string, light: string, outcome: string, now: number): void {
    this.motionStamp = now;
    const same = this.motionEvents.findIndex((e) => e.source === source && e.light === light && e.outcome === outcome && now - e.at <= MOTION_REPEAT_MS);
    if (same >= 0) {
      const [event] = this.motionEvents.splice(same, 1);
      this.motionEvents.unshift({ ...event, at: now, count: event.count + 1 });
    } else {
      this.motionEvents.unshift({ at: now, source, light, outcome, count: 1 });
      if (this.motionEvents.length > MOTION_EVENTS_KEPT) this.motionEvents.length = MOTION_EVENTS_KEPT;
    }
  }

  /**
   * A light the rules think is on may have been switched off without them hearing it (a message lost on the mesh):
   * ask it, at most every 30 seconds. The answer arrives through `onLightState` like any report, so a light found off
   * is treated as switched off by hand.
   */
  private recheck(rule: LightRule, state: LightState, now: number): boolean {
    const read = this.host.readLight;
    if (!read || rule.preview === true || state.on !== true || state.busy || state.reading || this.awaitingOn(state, now) || now - state.lastRead < READ_EVERY_MS) return false;
    state.lastRead = now;
    state.reading = true;
    const id = ++state.readId;
    const done = (): void => {
      if (!state.confirming && state.readId === id) state.reading = false; // no answer: what the rules believe stays
    };
    Promise.resolve().then(() => read.call(this.host, rule.light)).then(done, done);
    return true;
  }

  /**
   * The first "off" answer to the rules' own question is not believed at once (the mesh sometimes answers "off" for a
   * light that is on): the light is asked once more, and only a second "off" counts. No answer to the second question
   * leaves the light believed on.
   */
  private confirmOff(light: number, state: LightState): void {
    const read = this.host.readLight;
    if (!read) return;
    state.confirming = true;
    const id = ++state.readId;
    const done = (): void => {
      if (state.readId !== id) return;
      state.confirming = false;
      state.reading = false;
    };
    Promise.resolve().then(() => read.call(this.host, light)).then(done, done);
  }

  /**
   * The rules switched the light on and its own "on" report hasn't come yet. A Brilliant switch fades in and reports
   * "on" only when the fade ends, a second or two later: until then a read of its on/off state still answers "off".
   * Such an answer says nothing, so the light isn't asked meanwhile, and an "off" answer that arrives anyway is not
   * believed. An "off" the light reports by itself (the wall switch, a panel) is still believed at once.
   */
  private awaitingOn(state: LightState, now: number): boolean {
    // Only a switch-on from off fades in: a dim or a new level on a light already on doesn't.
    return state.expected !== null && state.expected.on && state.expected.fromOff === true && now <= state.expected.until;
  }

  /** Switches the light on if motion at this sensor should; returns what happened, in words (for the Recent motion list). */
  private maybeSwitchOn(rule: LightRule, state: LightState, sensor: number, now: number): string {
    switch (onStep({ mode: rule.mode, on: state.on, blocked: state.blocked, busy: state.busy, now, retryAt: state.retryAt })) {
      case 'vacancy':
        return state.on === true ? 'counted: the quiet time starts again' : 'a vacancy rule never switches the light on';
      case 'alreadyOn':
        return rule.preview === true ? 'test mode: the rule counts the light as on, the quiet time starts again' : 'the light is already on: the quiet time starts again';
      case 'unknown':
        return "the light's state isn't known yet: nothing done";
      case 'blocked':
        return 'waiting for quiet after the light was switched off by someone else';
      case 'busy':
        return 'the light is being switched right now';
      case 'retry':
        return "waiting to try again after the light didn't answer";
      case 'go':
        break;
    }
    const profile = this.lineFor(rule, sensor, now);
    if (!profile) return 'no line of the rule fits this sensor at this time and day';
    // Inside a gradual change, a light switched on now starts where the change has got to.
    const ramp = this.rampAt(rule, sensor, now);
    const level = ramp ? ramp.level : profile.brightness;
    this.fire(this.command(rule, state, true, level, `motion at ${this.sensorLabel(sensor)}, profile "${profile.name}"${ramp ? ', part-way through its gradual change' : ''}`));
    return rule.preview === true ? `test mode: would switch on at ${level} % (line "${profile.name}")` : `switching on at ${level} % (line "${profile.name}")`;
  }

  /**
   * "Test this rule", as in Home's "Test this automation": acts as if motion was seen now, from whichever sensor.
   * The first line that fits the time and day decides the brightness, whatever sensors it lists. The light is
   * really switched on, even for a rule that is only a preview, and the rule's own quiet time then switches it
   * off again. Returns what it did, in words (the same words go to the light's status on the page).
   */
  test(light: number): string {
    if (this.stopped) return 'the plugin is stopping';
    const rule = this.rules.get(light);
    const state = this.states.get(light);
    if (!rule || !state) return 'no rule for this light is running: save the settings first';
    const now = this.host.now();
    const say = (text: string): string => {
      this.note(state, `${this.clock(now)} test: ${text}`);
      return text;
    };
    if (rule.mode === 'vacancy') {
      if (state.on === true) {
        state.lastMotion = now;
        return say('motion counted: the quiet time starts again');
      }
      return say("a vacancy rule never switches the light on, so there is nothing to test: turn it on yourself, then walk past");
    }
    const profile = firstFit(rule.profiles, (p) => this.profileActive(p, now));
    if (!profile) return say('no line fits the time and day right now, so motion would do nothing');
    state.lastMotion = now;
    state.lastSensor = null;
    state.hold = profileHoldMs(profile);
    state.blocked = false;
    if (state.busy) return say('the light is being switched: try again in a moment');
    if (state.on === true && rule.preview !== true) return say(`it is already on: motion counted, the quiet time starts again`);
    if (rule.preview === true) state.testReal = true;
    this.fire(this.command(rule, state, true, profile.brightness, `test, as if motion was seen, line "${profile.name}"`));
    return `switching on at ${profile.brightness} %, line "${profile.name}"`;
  }

  /** What a light reports (on or off), whoever caused it, including the echo of the rules' own commands. */
  onLightState(light: number, on: boolean): void {
    if (this.stopped) return;
    const state = this.states.get(light);
    if (!state || this.rules.get(light)?.preview === true) return; // a preview rule doesn't look at the real light
    const now = this.host.now();
    const before = state.on;
    if (!on && before === true && state.reading && this.awaitingOn(state, now)) {
      // An answer to a read sent before the switch-on, or while the light was still fading in: not believed.
      this.host.log.debug(`Motion rules: "${this.rules.get(light)?.name ?? light}" answered "off" while still switching on: not believed.`);
      return;
    }
    if (!on && before === true && state.reading && !state.confirming && this.host.readLight) {
      this.confirmOff(light, state); // an "off" answer to our own question: ask once more before believing it
      return;
    }
    state.on = on;
    // An "off" after the rules sent "on" means the light changed since: the wait for that echo is over, so a later
    // "on" is not mistaken for it. (Only this way round: a late "on" echo must not end the wait for a later "off" echo.)
    if (before !== on && !on && state.expected && state.expected.on) state.expected = null;
    if (state.expected && state.expected.on === on && now <= state.expected.until) {
      state.expected = null;
      if (on && before !== true) state.onSince = now;
      return;
    }
    if (before === on) return; // the same state again (a repeat, or a poll): nothing happened
    state.gen++;
    if (on && before !== true && state.flicker && now - state.flicker.at <= FLICKER_MS) {
      // "Off" and then "on" within seconds, with nobody at the switch: a false report. Everything goes back as it was.
      const f = state.flicker;
      state.flicker = null;
      state.origin = f.origin;
      state.level = f.level;
      state.rampLevel = f.rampLevel;
      state.blocked = f.blocked;
      state.blockedAt = f.blockedAt;
      state.blockFixed = f.blockFixed;
      state.dimmedAt = f.dimmedAt;
      state.onSince = f.onSince;
      state.activity = f.activity;
      state.lastDecision = f.lastDecision;
      this.host.log.info(`Motion rules: "${this.rules.get(light)?.name ?? light}" reported off and on again within ${Math.round((now - f.at) / 100) / 10} s: counted as a false report, nothing changed.`);
      return;
    }
    if (on && before !== true) {
      // Turned on by something else, or found on: by hand, so the rules leave it alone.
      state.origin = 'manual';
      state.level = null;
      state.rampLevel = null;
      state.handChange = 0; // a light that comes on again takes its own start in the same change
      state.rampOffUntil = 0;
      state.dimmedAt = null;
      state.onSince = now;
      state.blocked = false;
      const r = this.rules.get(light);
      const timesOut = r !== undefined && (r.offAfterManual || r.mode === 'vacancy');
      this.note(state, `${this.clock(now)} on, not switched on by the rules: ${timesOut ? 'goes off after the quiet time' : 'left alone'}`);
      if (before === false) this.host.log.info(`Motion rules: "${r?.name ?? light}" was switched on by something other than the rules.`);
      // Only a light known to be off that came on: a light first found on (a restart, a poll) keeps the level it has.
      if (before === false && r !== undefined) this.fire(this.fixHandOnLevel(r, state, now, state.gen));
    } else if (!on) {
      if (before === true) {
        if (state.reading) {
          this.note(state, `${this.clock(now)} thought to be on, found off when its state was asked for: a message was missed`);
          this.host.log.info(`Motion rules: "${this.rules.get(light)?.name ?? light}" was thought to be on but is off: its switch-off was not heard.`);
        }
        state.flicker = state.origin !== 'rule' ? null : { at: now, origin: state.origin, level: state.level, rampLevel: state.rampLevel, blocked: state.blocked, blockedAt: state.blockedAt, blockFixed: state.blockFixed, dimmedAt: state.dimmedAt, onSince: state.onSince, lastDecision: state.lastDecision, activity: state.activity.slice() };
        state.blocked = true; // switched off by hand: wait for the area to be quiet (or for the fixed stay-off time)
        state.blockedAt = now;
        const stay = this.rules.get(light)?.stayOffSeconds;
        state.blockFixed = stay !== undefined ? stay * 1000 : null;
        state.dimmedAt = null;
        state.level = null;
        state.rampLevel = null;
        state.handChange = 0; // a light that comes on again takes its own start in the same change
        this.host.log.info(`Motion rules: "${this.rules.get(light)?.name ?? light}" was switched off by something other than the rules.`);
        this.note(
          state,
          state.blockFixed !== null
            ? `${this.clock(now)} switched off, not by the rules: motion can switch it on again after ${Math.round(state.blockFixed / 6000) / 10} minutes, whatever the motion does`
            : `${this.clock(now)} switched off, not by the rules: waiting for ${Math.round(this.holdFor(light) / 6000) / 10} quiet minutes before motion switches it on again`,
        );
      }
      state.origin = null;
    }
  }

  /** The level a hand switch-on should get now: the fitting profile's brightness (when asked for), else the fallback; null: leave it. */
  private handOnTarget(rule: LightRule, now: number): { percent: number; why: string } | null {
    const h = rule.handOn;
    if (!h) return null;
    if (h.follow) {
      const profile = firstFit(rule.profiles, (p) => this.profileActive(p, now));
      if (profile) return { percent: profile.brightness, why: `the brightness of profile "${profile.name}"` };
    }
    if (h.percent !== undefined) return { percent: h.percent, why: h.follow ? 'the level for when no profile fits' : 'the level set for this' };
    return null;
  }

  /**
   * A light that was off came on and the rules didn't do it: if the rule says what level that should be, read the
   * level it came on at (a hand switch-on reports only "on") and set the wanted one when it differs. Nothing is done
   * when Home's slider chose a level, when the light changes again meanwhile, or when it can't be read.
   */
  private async fixHandOnLevel(rule: LightRule, state: LightState, now: number, gen: number): Promise<void> {
    if (rule.preview === true || rule.mode === 'vacancy' || !rule.handOn) return;
    const read = this.host.readLevel;
    const set = this.host.setLevel;
    if (!read || !set) return;
    const target = this.handOnTarget(rule, now);
    if (!target) return;
    const chosen = () => this.host.now() - state.homeLevelAt < HOME_LEVEL_MS;
    if (chosen()) return;
    state.fixingLevel = gen; // the newest switch-on is the one that counts: an older, slower read gives way to it
    const current = () => state.fixingLevel === gen && state.gen === gen;
    try {
      const came = await read.call(this.host, rule.light);
      // Changed again meanwhile (switched off, a level chosen in Home, the rules acted): not this switch-on any more.
      if (this.stopped || !current() || state.on !== true || chosen() || state.busy || this.states.get(rule.light) !== state) return;
      if (Math.abs(came - target.percent) <= LEVEL_CLOSE) return;
      await set.call(this.host, rule.light, target.percent);
      if (!current()) return;
      const at = this.host.now();
      this.note(state, `${this.clock(at)} switched on by hand at ${came} %: set to ${target.percent} % (${target.why})`);
      this.host.log.debug(`Motion rules: "${rule.name}" came on by hand at ${came} %; set to ${target.percent} % (${target.why}).`);
    } catch (err) {
      this.host.log.debug(`Motion rules: "${rule.name}" came on by hand, but its level could not be corrected: ${err instanceof Error ? err.message : 'no answer'}.`);
    } finally {
      if (state.fixingLevel === gen) state.fixingLevel = null;
    }
  }

  /** Looks at every light: ends a wait for quiet, and switches off what has been quiet long enough. */
  tick(): void {
    if (this.stopped) return;
    const now = this.host.now();
    for (const rule of this.rules.values()) {
      const state = this.states.get(rule.light);
      if (!state) continue;
      const hold = state.hold ?? holdMs(rule);
      if (state.blocked && blockOver(state.blockFixed, state.blockedAt, state.lastMotion, hold, now)) state.blocked = false;
      if (state.on === true && state.origin === null && !state.busy) {
        // On, yet nothing says who switched it on (its report was missed, or came while the rules were waiting): that is
        // a switch-on by something else, and it is written down as one.
        state.origin = 'manual';
        state.level = null;
        state.rampLevel = null;
        state.handChange = 0; // a light that comes on again takes its own start in the same change
        state.blocked = false;
        state.onSince = now;
        state.gen++;
        this.note(state, `${this.clock(now)} found on, not switched on by the rules: ${rule.offAfterManual || rule.mode === 'vacancy' ? 'goes off after the quiet time' : 'left alone'}`);
        this.host.log.info(`Motion rules: "${rule.name}" was found on, switched on by something other than the rules.`);
      }
      const mayTurnOff = mayOff(rule.mode, state.origin, rule.offAfterManual);
      const quiet = now - Math.max(state.lastMotion, state.onSince);
      // A gradual change follows a light that is on, whoever switched it on (a light that can't be switched off by the rules has no quiet time to wait for).
      if (state.on === true && state.dimmedAt === null && (quiet < hold || !mayTurnOff || rule.mode === 'onOnly')) this.rampStep(rule, state, now);
      const step = offStep({
        on: state.on,
        busy: state.busy,
        now,
        retryAt: state.retryAt,
        mode: rule.mode,
        origin: state.origin,
        offAfterManual: rule.offAfterManual,
        lastMotion: state.lastMotion,
        onSince: state.onSince,
        hold,
        dimmedAt: state.dimmedAt,
        dimMs: (rule.dim?.seconds ?? 30) * 1000,
      });
      // Someone moved while it was dimmed: back to the brightness it had.
      if (step === 'undim') this.fire(this.command(rule, state, true, state.level ?? 100, 'motion while dimmed, back to full brightness'));
      else if (step === 'offAfterDim') this.fire(this.command(rule, state, false, 100, `no motion for ${Math.round((hold / 60000) * 10) / 10} min, after dimming`));
      else if (step === 'due') {
        if (this.recheck(rule, state, now)) continue; // asked first: if it is already off, nothing is sent
        const dim = rule.dim;
        if (dim && dueStep(dim.percent, state.level) === 'dim') {
          this.fire(this.command(rule, state, true, dim.percent, `no motion for ${Math.round((hold / 60000) * 10) / 10} min, dimming before it goes off`, true));
        } else this.fire(this.command(rule, state, false, 100, `no motion for ${Math.round((hold / 60000) * 10) / 10} min`));
      }
    }
  }

  /** The first moment in (lo, hi] where `test` is true, given that it is false at `lo` and true at `hi`, to within about a second. */
  private edge(lo: number, hi: number, test: (t: number) => boolean): number {
    for (let i = 0; i < 7 && hi - lo > 500; i++) {
      const mid = Math.floor((lo + hi) / 2);
      if (test(mid)) hi = mid;
      else lo = mid;
    }
    return hi;
  }

  /** The first line of the rule that listens to this sensor and fits the time and day at `at`. */
  private lineFor(rule: LightRule, sensor: number, at: number): Profile | undefined {
    return firstFit(rule.profiles, (p) => p.sensors.includes(sensor) && this.profileActive(p, at));
  }

  /**
   * Where a gradual change stands now for a light whose motion came from `sensor`: the level it should have, or null
   * when there is none (no ramp set, the line fitting the sensor hasn't just changed, or the change is over). It works
   * from the clock alone: it looks back (at most the ramp time) for the moment the line that fits changed, and ahead for
   * where the new line ends, so the change never outlasts it. Its resolution is a minute, refined to about a second.
   */
  private rampAt(rule: LightRule, sensor: number | null, now: number): { level: number; from: number; to: number; start: number; end: number; fraction: number } | null {
    const minutes = rule.rampMinutes;
    if (sensor === null || minutes === undefined || !Number.isFinite(minutes) || minutes < 1) return null;
    const n = Math.min(MAX_RAMP_MINUTES, Math.floor(minutes));
    const cur = this.lineFor(rule, sensor, now);
    if (!cur) return null;
    let k = 1;
    let prev: Profile | undefined;
    for (; k <= n + 1; k++) {
      prev = this.lineFor(rule, sensor, now - k * 60_000);
      if (prev !== cur) break;
    }
    if (k > n + 1 || !prev || prev.brightness === cur.brightness) return null; // no recent change, or nothing to change
    // The change lies between k minutes ago and k-1 minutes ago: find it to within a second (one change in that minute).
    const start = this.edge(now - k * 60_000, now - (k - 1) * 60_000, (t) => this.lineFor(rule, sensor, t) === cur);
    let end = start + n * 60_000;
    for (let j = 1; j <= n; j++) {
      if (this.lineFor(rule, sensor, start + j * 60_000) !== cur) {
        end = this.edge(start + (j - 1) * 60_000, start + j * 60_000, (t) => this.lineFor(rule, sensor, t) !== cur);
        break;
      }
    }
    if (now >= end + RAMP_GRACE_MS) return null; // the last step still lands on the new level
    const fraction = end > start ? Math.min(1, Math.max(0, (now - start) / (end - start))) : 1;
    // The eye sees brightness by ratio, not by difference: each step changes the level by the same percentage, so the
    // change looks even (a straight line in % looks fast at the dim end and slow at the bright end).
    return { level: curveLevel(rule.smoothing ?? DEFAULT_SMOOTHING, prev.brightness, cur.brightness, fraction), from: prev.brightness, to: cur.brightness, start, end, fraction };
  }

  /**
   * One step of a gradual change for a light that is on (about every 10 seconds): reads the level, and when it is still
   * the one the rules last set, moves it to where the change has got to. Someone else's change (the wall dimmer, a
   * level chosen in Home) leaves the light alone for the rest of that change.
   */
  private rampStep(rule: LightRule, state: LightState, now: number): void {
    if (rule.rampMinutes === undefined || rule.preview === true || rule.mode === 'vacancy' || state.origin === null || (state.origin === 'rule' && state.level === null)) return;
    if (state.busy || state.rampBusy || now < state.rampOffUntil) return;
    const every = (rule.smoothing ?? DEFAULT_SMOOTHING).stepSeconds * 1000;
    if (now - state.rampAt < every && !(state.rampEndAt > 0 && now >= state.rampEndAt)) return;
    const read = this.host.readLevel;
    const set = this.host.setLevel;
    if (!read || !set) return;
    const ramp = this.rampAt(rule, state.lastSensor, now);
    if (!ramp) {
      state.rampEndAt = 0;
      return;
    }
    state.rampEndAt = ramp.end;
    // Lights that change at the same moment don't all send their step in the same second: a step that has become due
    // waits a little (under 5 s, the same for the same light), so the mesh isn't hit by a burst. The last step of a
    // change is never held back.
    const known = state.origin === 'rule' ? state.level : state.rampLevel;
    if (ramp.level !== ramp.to && (known === null || Math.abs(ramp.level - known) >= 1)) {
      if (state.rampDueAt === 0) state.rampDueAt = now;
      if (now < state.rampDueAt + ((rule.light * 1237) % 5000)) return;
    }
    if (known === ramp.level && (rule.rampHand !== true || ramp.level === ramp.to)) {
      if (ramp.level === ramp.to) state.rampEndAt = 0;
      return;
    }
    state.rampAt = now;
    state.rampBusy = true;
    const gen = state.gen;
    // The step being set, while its set is out: a set whose answer is lost may still have reached the light (read back below).
    let sent: { level: number; from: number; to: number; before: number } | null = null;
    const landed = (level: number, from: number, to: number, how: string) => {
      if (state.origin === 'rule') state.level = level;
      state.rampLevel = level;
      state.rampDueAt = 0;
      if (level === to) state.rampEndAt = 0;
      this.note(state, `${this.clock(this.host.now())} gradual change: now ${level} % on the way from ${from} % to ${to} %${how}`);
      this.host.log.debug(`Motion rules: "${rule.name}" gradual change, now ${level} % (from ${from} % to ${to} %)${how}.`);
    };
    void (async () => {
      try {
        if (state.homeLevelAt >= ramp.start) {
          state.rampOffUntil = ramp.end + RAMP_GRACE_MS;
          state.rampEndAt = 0;
          this.note(state, `${this.clock(now)} gradual change left alone: a level was chosen in Home`);
          return;
        }
        const have = await read.call(this.host, rule.light); // read before every step: someone else's change is noticed, never overwritten
        // A light the rules believe is on may really be off (its "off" message was lost), and a level set switches an off
        // light on: about once a minute the light is asked whether it is on, and the step waits for a first "off" answer to be checked.
        const ask = this.host.readLight;
        if (ask && this.host.now() - state.lastRead >= RAMP_ASK_EVERY_MS && !state.reading && !this.awaitingOn(state, this.host.now())) {
          state.lastRead = this.host.now();
          state.reading = true;
          const id = ++state.readId;
          try {
            await ask.call(this.host, rule.light);
          } catch {
            // no answer: what the rules believe stays
          } finally {
            if (state.readId === id && !state.confirming) state.reading = false;
          }
          if (state.confirming) return; // an "off" answer is being checked: this step is skipped, the next one tries again
        }
        // Switched off, dimmed, or commanded by the rules while the read was out: this step is no longer wanted (and a set
        // would switch an off light back on).
        if (this.stopped || state.gen !== gen || state.on !== true || state.busy || state.confirming || state.dimmedAt !== null || this.states.get(rule.light) !== state) return;
        // "Follow the line even if I set the level myself": at the first step of each change the light's own level is
        // taken as where it starts, and it then moves from there to the new line's level over the same minutes.
        // The change is told by its start time, which for sun and day lines is found to within a second or so: starts less than
        // 20 s apart are the same change.
        const sameChange = Math.abs(state.handChange - ramp.start) < 20_000;
        if (rule.rampHand === true && !sameChange && Math.abs(have - ramp.to) > LEVEL_CLOSE) {
          state.handChange = ramp.start;
          state.handAt = Math.min(1, ramp.fraction);
          state.handFrom = Math.max(1, have);
          if (state.origin === 'rule') state.level = have;
          else state.rampLevel = have;
        }
        let expectedNow = state.origin === 'rule' ? state.level : state.rampLevel;
        if (expectedNow === null) {
          // A light the rules didn't switch on: it follows the change only when it is at the brightness of the line that
          // is ending (or already part-way along the change); another level was chosen by someone, and stays.
          if (Math.abs(have - ramp.to) <= LEVEL_CLOSE) {
            state.rampOffUntil = ramp.end + RAMP_GRACE_MS;
            state.rampEndAt = 0;
            return;
          }
          if (Math.abs(have - ramp.from) > LEVEL_CLOSE && Math.abs(have - ramp.level) > LEVEL_CLOSE) {
            state.rampOffUntil = ramp.end + RAMP_GRACE_MS;
            state.rampEndAt = 0;
            this.note(state, `${this.clock(this.host.now())} gradual change left alone: it is at ${have} %, not at the old line's ${ramp.from} %`);
            return;
          }
          expectedNow = have;
        }
        if (Math.abs(have - expectedNow) > LEVEL_CLOSE) {
          state.rampOffUntil = ramp.end + RAMP_GRACE_MS;
          state.rampEndAt = 0;
          this.note(state, `${this.clock(this.host.now())} gradual change left alone: the level was changed by someone else (now ${have} %)`);
          return;
        }
        const wantRamp = this.rampAt(rule, state.lastSensor, this.host.now());
        // From the light's own starting level, on the same curve (the same percentage each step), ending on the new line's level.
        const progress = wantRamp ? (state.handAt >= 1 ? 1 : Math.min(1, Math.max(0, (wantRamp.fraction - state.handAt) / (1 - state.handAt)))) : 0;
        const want = wantRamp && rule.rampHand === true && Math.abs(state.handChange - wantRamp.start) < 20_000
          ? { ...wantRamp, from: Math.round(state.handFrom), level: curveLevel(rule.smoothing ?? DEFAULT_SMOOTHING, state.handFrom, wantRamp.to, progress) }
          : wantRamp;
        const cap = (rule.smoothing ?? DEFAULT_SMOOTHING).maxStep;
        if (want && want.fraction < 1) want.level = capStep(expectedNow, want.level, cap); // the last step (at the end) always lands on the new level
        if (!want || want.level === expectedNow) {
          if (state.origin !== 'rule') state.rampLevel = expectedNow;
          return;
        }
        if (state.homeLevelAt >= ramp.start) {
          // A level chosen in Home while the reads were out: never overwritten.
          state.rampOffUntil = ramp.end + RAMP_GRACE_MS;
          state.rampEndAt = 0;
          this.note(state, `${this.clock(this.host.now())} gradual change left alone: a level was chosen in Home`);
          return;
        }
        sent = { level: want.level, from: want.from, to: want.to, before: expectedNow };
        await set.call(this.host, rule.light, want.level);
        sent = null;
        if (state.gen !== gen || state.on !== true) return;
        landed(want.level, want.from, want.to, '');
      } catch (err) {
        // The set's answer may have been lost on the mesh while the light took the level: read it back once before calling the
        // step failed. Otherwise the next step finds the light at a level the rules didn't expect and stops the change as
        // "changed by someone else".
        if (sent !== null) {
          const step = sent;
          try {
            const got = await read.call(this.host, rule.light);
            // It counts only if the light moved to the step: a small step that failed leaves the light close to it too.
            if (Math.abs(got - step.level) <= LEVEL_CLOSE && Math.abs(got - step.level) < Math.abs(got - step.before)) {
              if (state.gen === gen && state.on === true) landed(step.level, step.from, step.to, ' (its answer was lost; read back)');
              return;
            }
          } catch {
            // no answer to the read either: the step failed
          }
        }
        state.rampOffUntil = Math.max(state.rampOffUntil, this.host.now() + RAMP_EVERY_MS); // no retry every second
        this.host.log.debug(`Motion rules: "${rule.name}" gradual change step failed: ${err instanceof Error ? err.message : 'no answer'}.`);
      } finally {
        state.rampBusy = false;
      }
    })();
  }

  /** A command runs on its own; if it ever fails in a way nobody planned for, that is logged, never thrown into the process. */
  private fire(work: Promise<void>): void {
    work.catch((err: unknown) => this.host.log.warn(`Motion rules: ${err instanceof Error ? err.message : 'something went wrong'}.`));
  }

  private sensorLabel(address: number): string {
    return this.host.sensorName?.(address) ?? `sensor ${address}`;
  }

  private holdFor(light: number): number {
    const r = this.rules.get(light);
    return r ? (this.states.get(light)?.hold ?? holdMs(r)) : MIN_HOLD_SECONDS * 1000;
  }

  private clock(ms: number): string {
    const m = this.host.localMinutes(ms);
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }

  /** Ends everything: no more decisions, and a command that is retrying gives up. */
  stop(): void {
    this.stopped = true;
  }

  status(): LightStatus[] {
    const now = this.host.now();
    return [...this.rules.values()].map((rule) => {
      const s = this.states.get(rule.light) as LightState;
      const recent = s.failures.filter((t) => now - t <= this.opts.failureWindowMs).length;
      return {
        light: rule.light,
        name: rule.name,
        on: s.on,
        origin: s.on ? s.origin : null,
        waitingForQuiet: s.blocked,
        lastMotionAt: s.lastMotion || null,
        lastDecision: s.lastDecision,
        activity: [...s.activity],
        preview: rule.preview === true,
        recentFailures: recent,
        warning: recent >= this.opts.failuresForWarning,
      };
    });
  }

  private profileActive(p: Profile, now: number): boolean {
    if (!this.windowActive(p.when, now)) return false;
    if (!p.days || p.days.length === 0 || p.days.length >= 7) return true;
    const day = this.host.localDay ? this.host.localDay(now) : new Date(now).getDay();
    const minutes = this.host.localMinutes(now);
    // The small hours of a window that started the evening before belong to that evening's day.
    let when: Parameters<typeof lineDay>[0] = p.when.kind === 'clock' ? { kind: 'always' } : p.when;
    if (p.when.kind === 'clock') {
      const from = parseClock(p.when.from);
      const to = parseClock(p.when.to);
      if (from !== null && to !== null) when = { kind: 'clock', from, to };
    }
    return p.days.includes(lineDay(when, day, minutes, p.when.kind === 'sun' ? this.host.isDark(now) : null));
  }

  private windowActive(window: TimeWindow, now: number): boolean {
    if (window.kind === 'always') return true;
    if (window.kind === 'sun' || window.kind === 'day') {
      const dark = this.host.isDark(now);
      if (dark === null) {
        if (!this.warnedNoPlace) {
          this.warnedNoPlace = true;
          this.host.log.warn("Motion rules: where the Pi is isn't known, so \"sunset to sunrise\" and \"sunrise to sunset\" count as always. Set the latitude and longitude on the Rules tab.");
        }
        return true;
      }
      return window.kind === 'sun' ? dark : !dark;
    }
    const from = parseClock(window.from);
    const to = parseClock(window.to);
    if (from === null || to === null || from === to) {
      const text = `${window.from}-${window.to}`;
      if (!this.warnedClocks.has(text)) {
        this.warnedClocks.add(text);
        this.host.log.warn(`Motion rules: the clock window "${window.from}" to "${window.to}" isn't two different times as HH:MM, so it counts as always.`);
      }
      return true;
    }
    return clockActive(from, to, this.host.localMinutes(now));
  }

  /** What a command that worked means for the light: the brightness the rules gave it, and whether it is dimmed. */
  private track(state: LightState, on: boolean, brightness: number, dimming: boolean, at: number): void {
    if (!on) {
      state.level = null;
      state.handChange = 0;
      state.dimmedAt = null;
    } else if (dimming) state.dimmedAt = at;
    else {
      state.level = brightness;
      state.dimmedAt = null;
    }
  }

  private async command(rule: LightRule, state: LightState, on: boolean, brightness: number, why: string, dimming = false): Promise<void> {
    brightness = Number.isFinite(brightness) ? Math.min(100, Math.max(1, Math.round(brightness))) : 100;
    if (rule.preview === true && !state.testReal) {
      // Decided as for a live rule, but nothing is sent: the light keeps its own state, and the rule keeps its own pretend one.
      const at = this.host.now();
      state.on = on;
      state.origin = on ? 'rule' : null;
      if (on && !dimming) state.onSince = at;
      this.track(state, on, brightness, dimming, at);
      this.note(state, `${this.clock(at)} would have ${dimming ? 'dimmed to' : 'switched ' + (on ? 'on at' : 'off')}${on ? ` ${brightness} %` : ''}: ${why}`);
      this.host.log.info(`Motion rules (test mode): "${rule.name}" would switch ${on ? `on at ${brightness} %` : 'off'} (${why}); nothing was switched.`);
      return;
    }
    const startedAt = this.host.now();
    const gen = state.gen;
    state.busy = true;
    state.expected = { on, until: startedAt + this.opts.echoMs, fromOff: on && state.on !== true };
    const pauses = [0, ...this.opts.retryPausesMs];
    let error: unknown = null;
    try {
      for (let attempt = 0; attempt < pauses.length; attempt++) {
        if (pauses[attempt] > 0) await this.host.sleep(pauses[attempt]);
        if (state.expected) state.expected.until = this.host.now() + this.opts.echoMs; // each try gets its own window
        if (this.stopped) {
          error = new Error('the plugin is stopping');
          break;
        }
        if (this.states.get(rule.light) !== state || (this.rules.get(rule.light)?.preview === true && !state.testReal)) {
          // The rules changed while this waited (the rule was removed or became a preview): nothing more is sent.
          state.expected = null;
          return;
        }
        try {
          if (on) await this.host.turnOn(rule.light, brightness);
          else await this.host.turnOff(rule.light);
          error = null;
          break;
        } catch (err) {
          error = err;
        }
      }
    } finally {
      state.busy = false;
    }
    const now = this.host.now();
    // The light's own report said it got there, so the command worked whatever the radio said about it.
    if (error !== null && !this.stopped && state.on === on && state.gen === gen) error = null;
    if (error === null) {
      state.streak = 0;
      state.retryAt = 0;
      state.warned = false;
      if (state.gen !== gen) {
        // Something else changed the light while the command was running: that report is the newer truth.
        this.host.log.debug(`Motion rules: "${rule.name}" was changed by something else while the rules were switching it ${on ? 'on' : 'off'}; that stands.`);
        state.expected = null;
        return;
      }
      state.on = on;
      state.origin = on ? 'rule' : null;
      if (!on) state.testReal = false; // a test's light is off again: the preview goes back to switching nothing
      if (on && !dimming) {
        state.onSince = now;
        state.rampOffUntil = 0; // a new switch-on by the rules starts afresh inside a change
        state.rampEndAt = 0;
        state.rampLevel = null;
        state.handChange = 0; // a light that comes on again takes its own start in the same change
      }
      this.track(state, on, brightness, dimming, now);
      this.note(state, `${this.clock(now)} ${dimming ? `dimmed to ${brightness} %` : `switched ${on ? `on at ${brightness} %` : 'off'}`}: ${why}`);
      this.host.log.debug(`Motion rules: "${rule.name}" ${on ? `on at ${brightness} %` : 'off'} (${why}).`);
      // Someone walked in while it was being switched off: switch it back on, don't leave them in the dark.
      if (!on && state.lastSensor !== null && state.lastMotion >= startedAt && this.states.get(rule.light) === state) this.maybeSwitchOn(rule, state, state.lastSensor, now);
      return;
    }
    state.expected = null;
    if (on && !dimming) state.testReal = false; // the test's switch-on failed: nothing is left for the preview to switch off
    if (this.stopped) return;
    state.streak++;
    state.retryAt = now + this.opts.backoffMs[Math.min(state.streak, this.opts.backoffMs.length) - 1];
    state.failures = state.failures.filter((t) => now - t <= this.opts.failureWindowMs);
    state.failures.push(now);
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error';
    this.note(state, `${this.clock(now)} tried to switch ${on ? 'on' : 'off'} (${why}) but the light didn't answer`);
    this.host.log.debug(`Motion rules: "${rule.name}" couldn't be switched ${on ? 'on' : 'off'} after ${pauses.length} tries: ${message}.`);
    if (state.failures.length >= this.opts.failuresForWarning && !state.warned) {
      state.warned = true;
      this.host.log.warn(`Motion rules: "${rule.name}" has failed to switch ${state.failures.length} times in the last hour (${message}).`);
    }
  }
}
