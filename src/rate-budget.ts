const RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_PRINCIPALS = 10_000;

export class RateBudget {
  private recentSpendTimes: number[] = [];

  constructor(readonly maxPerMinute: number) {}

  retryInSeconds(): number | undefined {
    const now = this.forgetOldSpends();
    if (this.recentSpendTimes.length < this.maxPerMinute) return undefined;
    return Math.ceil((this.recentSpendTimes[0] + RATE_WINDOW_MS - now) / 1_000);
  }

  spend(): void {
    this.recentSpendTimes.push(Date.now());
  }

  isIdle(): boolean {
    this.forgetOldSpends();
    return this.recentSpendTimes.length === 0;
  }

  private forgetOldSpends(): number {
    const now = Date.now();
    this.recentSpendTimes = this.recentSpendTimes.filter((spentAt) => now - spentAt < RATE_WINDOW_MS);
    return now;
  }
}

export class PrincipalBudgets {
  private readonly budgets = new Map<string, RateBudget>();

  constructor(readonly maxPerMinute: number) {}

  budgetFor(principal: string): RateBudget {
    const existing = this.budgets.get(principal);
    if (existing) return existing;
    if (this.budgets.size >= MAX_TRACKED_PRINCIPALS) this.forgetIdle();
    const budget = new RateBudget(this.maxPerMinute);
    this.budgets.set(principal, budget);
    return budget;
  }

  private forgetIdle(): void {
    for (const [principal, budget] of this.budgets) {
      if (budget.isIdle()) this.budgets.delete(principal);
    }
  }
}
