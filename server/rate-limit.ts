const WAIT_FLOOR_MS = [5, 15, 30, 60].map((minutes) => minutes * 60_000);
const MAX_WAIT_MS = 60 * 60_000;
const JITTER_RATIO = 0.2;
const MAX_JITTER_MS = 2 * 60_000;

interface AccountWait {
  until: number;
  strikes: number;
}

export class RateLimiter {
  private readonly waits = new Map<string, AccountWait>();

  activeUntil(key: string, now: number = Date.now()): number | null {
    const wait = this.waits.get(key);
    if (!wait || wait.until <= now) return null;
    return wait.until;
  }

  recordRateLimit(
    key: string,
    now: number = Date.now(),
    random: () => number = Math.random,
  ): number {
    const strikes = Math.min(WAIT_FLOOR_MS.length, (this.waits.get(key)?.strikes ?? 0) + 1);
    const baseWait = WAIT_FLOOR_MS[strikes - 1]!;
    const sample = Math.min(1, Math.max(0, random()));
    const jitter = Math.round(Math.min(baseWait * JITTER_RATIO, MAX_JITTER_MS) * sample);
    const until = now + Math.min(MAX_WAIT_MS, baseWait + jitter);
    this.waits.set(key, { until, strikes });
    return until;
  }

  recordSuccess(key: string): void {
    const wait = this.waits.get(key);
    if (!wait) return;
    const strikes = wait.strikes - 1;
    if (strikes <= 0) this.waits.delete(key);
    else this.waits.set(key, { until: 0, strikes });
  }
}

export function isRateLimitMessage(message: string): boolean {
  return /\b429\b|rate[ _-]?limit|resource[ _-]?exhausted|too many requests/i.test(message);
}
