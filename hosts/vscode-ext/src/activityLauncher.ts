export interface ActivityBarLauncherOptions {
  openVisualizer: () => PromiseLike<unknown> | void;
  now?: () => number;
  coalesceMs?: number;
}

export const DEFAULT_LAUNCHER_COALESCE_MS = 250;

export class ActivityBarLauncher {
  private readonly openVisualizer: () => PromiseLike<unknown> | void;
  private readonly now: () => number;
  private readonly coalesceMs: number;
  private launchInFlight = false;
  private lastCompletedAt = -Infinity;

  constructor(options: ActivityBarLauncherOptions) {
    this.openVisualizer = options.openVisualizer;
    this.now = options.now ?? (() => Date.now());
    this.coalesceMs = options.coalesceMs ?? DEFAULT_LAUNCHER_COALESCE_MS;
  }

  async handleVisibilityChange(visible: boolean): Promise<boolean> {
    if (!visible || this.launchInFlight) {
      return false;
    }
    if (this.now() - this.lastCompletedAt < this.coalesceMs) {
      return false;
    }

    this.launchInFlight = true;
    try {
      await this.openVisualizer();
      return true;
    } finally {
      this.launchInFlight = false;
      this.lastCompletedAt = this.now();
    }
  }
}
