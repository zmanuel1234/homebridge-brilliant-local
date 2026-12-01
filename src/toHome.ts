// What the plugin tells Home about a light's state: only real changes, and while a light is being
// dimmed (from the wall or a panel, many reports a second) at most one update per interval, always
// ending on the final value. A flood of updates makes Home itself lag behind the light.

export class ToHome<T extends boolean | number> {
  private told: T | undefined;
  private latest: T | undefined;
  private lastAt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly push: (value: T) => void,
    /** The shortest time between two updates to Home (0: each change at once). */
    private readonly gapMs = 250,
    private readonly now: () => number = Date.now,
  ) {}

  /** A value the light reports. */
  set(value: T): void {
    this.latest = value;
    if (this.timer) return; // already due: it sends the latest value
    if (value === this.told) return;
    const wait = this.gapMs - (this.now() - this.lastAt);
    if (wait <= 0) this.flush();
    else {
      this.timer = setTimeout(() => this.flush(), wait);
      this.timer.unref?.();
    }
  }

  /**
   * Home's value is no longer the last one sent (a command failed, or Home was shown No
   * Response): the next report goes to Home whatever its value.
   */
  forget(): void {
    this.told = undefined;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private flush(): void {
    this.timer = null;
    if (this.latest === undefined || this.latest === this.told) return;
    this.told = this.latest;
    this.lastAt = this.now();
    try {
      this.push(this.latest);
    } catch {
      this.told = undefined; // Home wasn't told: the next report goes out whatever its value
    }
  }
}
