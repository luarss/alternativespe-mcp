const RATE_WINDOW_MS = 60_000;
const CONCURRENCY_RETRY_SECONDS = 1;

export class IntrospectionGate {
  private recentStartTimes: number[] = [];
  private inFlight = 0;

  constructor(
    private readonly maxPerMinute: number,
    private readonly maxConcurrent: number,
  ) {}

  tryEnter(): boolean {
    const now = Date.now();
    this.recentStartTimes = this.recentStartTimes.filter((startedAt) => now - startedAt < RATE_WINDOW_MS);
    if (this.inFlight >= this.maxConcurrent) return false;
    if (this.recentStartTimes.length >= this.maxPerMinute) return false;
    this.recentStartTimes.push(now);
    this.inFlight += 1;
    return true;
  }

  retryInSeconds(): number {
    if (this.recentStartTimes.length < this.maxPerMinute) return CONCURRENCY_RETRY_SECONDS;
    const windowFreesAtMs = this.recentStartTimes[0] + RATE_WINDOW_MS;
    return Math.max(CONCURRENCY_RETRY_SECONDS, Math.ceil((windowFreesAtMs - Date.now()) / 1000));
  }

  leave(): void {
    this.inFlight -= 1;
  }
}
