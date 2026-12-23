const RATE_WINDOW_MS = 60_000;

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

  leave(): void {
    this.inFlight -= 1;
  }
}
