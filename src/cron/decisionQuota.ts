// Bailian meters all keys/workspaces of an account together, separately per model.
const LIMITS = {
  stable: { requestsPerMinute: 5_000, tokensPerMinute: 5_000_000 },
  preview: { requestsPerMinute: 1_200, tokensPerMinute: 2_000_000 },
};
const QUOTA_FRACTION = 0.95;
const TOKEN_PACING_FRACTION = 0.9;

export class DeadlineReachedError extends Error { }

interface QuotaOptions {
  concurrency: number;
  requestsPerSecond?: number;
  tokensPerMinute?: number;
}

interface TokenCharge {
  tokens: number;
  expiresAt: number;
}

class TokenWindow {
  private charges: TokenCharge[] = [];
  private first = 0;
  private used = 0;

  constructor(private readonly durationMs: number, readonly limit: number) { }

  readyAt(now: number, tokens: number): number {
    while (this.first < this.charges.length && this.charges[this.first].expiresAt <= now) {
      this.used -= this.charges[this.first++].tokens;
    }
    if (this.first > 0 && this.first >= this.charges.length / 2) {
      this.charges = this.charges.slice(this.first);
      this.first = 0;
    }
    // One long request can use the whole short window. Its full cost is still charged.
    let excess = this.used + Math.min(tokens, this.limit) - this.limit;
    if (excess <= 0) return now;
    for (let index = this.first; index < this.charges.length; index++) {
      const charge = this.charges[index];
      excess -= charge.tokens;
      if (excess <= 0) return charge.expiresAt;
    }
    return now;
  }

  reserve(now: number, tokens: number): (actualTokens: number) => void {
    const charge = { tokens, expiresAt: now + this.durationMs };
    this.charges.push(charge);
    this.used += tokens;
    return actualTokens => {
      if (charge.expiresAt <= Date.now()) return;
      this.used += actualTokens - charge.tokens;
      charge.tokens = actualTokens;
    };
  }
}

interface ModelBudget {
  requestsPerSecond: number;
  nextRequestAt: number;
  nextTokenAt: number;
  pausedUntil: number;
  delayMs: number;
  throttleUntil: number;
  tokenScale: number;
  second: TokenWindow;
  minute: TokenWindow;
}

interface PendingRequest {
  budget: ModelBudget;
  estimateTokens: () => number;
  deadline: number;
  resolve: (release: (actualTokens?: number) => void) => void;
  reject: (error: Error) => void;
}

// One instance services both cron tasks in the same runner. Request retries enter the same queue.
export class DecisionQuota {
  private readonly models = new Map<string, ModelBudget>();
  private pending: PendingRequest[] = [];
  private active = 0;
  private nextRequestAt = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly options: QuotaOptions) { }

  get concurrency(): number {
    return this.options.concurrency;
  }

  private budgetFor(model: string): ModelBudget {
    const existing = this.models.get(model);
    if (existing) return existing;
    const limit = model === 'decision-model' ? LIMITS.stable : LIMITS.preview;
    const tokensPerMinute = Math.min(
      Math.floor(limit.tokensPerMinute * QUOTA_FRACTION),
      this.options.tokensPerMinute ?? Infinity,
    );
    const budget = {
      requestsPerSecond: limit.requestsPerMinute * QUOTA_FRACTION / 60,
      nextRequestAt: 0,
      nextTokenAt: 0,
      pausedUntil: 0,
      delayMs: 0,
      throttleUntil: 0,
      tokenScale: 1,
      second: new TokenWindow(1_000, Math.max(1, Math.floor(tokensPerMinute / 60))),
      minute: new TokenWindow(60_000, tokensPerMinute),
    };
    this.models.set(model, budget);
    return budget;
  }

  acquire(model: string, tokens: number | (() => number), deadline: number): Promise<(actualTokens?: number) => void> {
    const budget = this.budgetFor(model);
    return new Promise((resolve, reject) => {
      this.pending.push({ budget, estimateTokens: typeof tokens === 'number' ? () => tokens : tokens, deadline, resolve, reject });
      this.dispatch();
    });
  }

  rateLimited(model: string, retryAfterMs?: number): void {
    const budget = this.budgetFor(model);
    const now = Date.now();
    if (now >= budget.pausedUntil) {
      const recentlyThrottled = now < budget.throttleUntil;
      budget.delayMs = recentlyThrottled ? Math.min(60_000, budget.delayMs * 2) : 5_000;
      budget.tokenScale = recentlyThrottled ? Math.max(0.5, budget.tokenScale * 0.8) : 0.8;
      budget.pausedUntil = now + (retryAfterMs === undefined ? budget.delayMs : Math.max(1_000, retryAfterMs));
    } else if (retryAfterMs !== undefined) {
      budget.pausedUntil = Math.max(budget.pausedUntil, now + retryAfterMs);
    }
    budget.throttleUntil = budget.pausedUntil + 60_000;
    this.dispatch();
  }

  private dispatch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const now = Date.now();
    this.pending = this.pending.filter(request => {
      if (request.deadline > now) return true;
      request.reject(new DeadlineReachedError('Task deadline reached while waiting for decision quota.'));
      return false;
    });
    if (this.pending.length === 0) return;

    let wakeAt = Infinity;
    const seen = new Set<ModelBudget>();
    for (let index = 0; index < this.pending.length; index++) {
      const request = this.pending[index];
      const { budget } = request;
      wakeAt = Math.min(wakeAt, request.deadline);
      if (this.active >= this.concurrency || seen.has(budget)) continue;
      const estimatedTokens = request.estimateTokens();
      if (estimatedTokens > budget.minute.limit) {
        this.pending.splice(index, 1);
        index--;
        request.reject(new Error('Decision request estimate exceeds the configured token budget.'));
        continue;
      }
      seen.add(budget);
      const readyAt = Math.max(
        this.nextRequestAt, budget.nextRequestAt, budget.nextTokenAt, budget.pausedUntil,
        budget.second.readyAt(now, estimatedTokens), budget.minute.readyAt(now, estimatedTokens),
      );
      if (readyAt > now) {
        wakeAt = Math.min(wakeAt, readyAt);
        continue;
      }

      this.pending.splice(index, 1);
      index--;
      this.active++;
      budget.nextRequestAt = now + 1_000 / budget.requestsPerSecond;
      if (this.options.requestsPerSecond) this.nextRequestAt = now + 1_000 / this.options.requestsPerSecond;
      const tokensPerSecond = budget.second.limit * TOKEN_PACING_FRACTION * (now < budget.throttleUntil ? budget.tokenScale : 1);
      const tokenSlotEnd = now + 1_000 * estimatedTokens / tokensPerSecond;
      budget.nextTokenAt = tokenSlotEnd;
      const settleSecond = budget.second.reserve(now, estimatedTokens);
      const settleMinute = budget.minute.reserve(now, estimatedTokens);
      let released = false;
      request.resolve(actualTokens => {
        if (released) return;
        released = true;
        if (typeof actualTokens === 'number' && Number.isFinite(actualTokens) && actualTokens >= 0) {
          settleSecond(actualTokens);
          settleMinute(actualTokens);
          const adjustment = 1_000 * (actualTokens - estimatedTokens) / tokensPerSecond;
          // Refund the current slot immediately. An older response can add debt to a newer slot.
          if (budget.nextTokenAt === tokenSlotEnd || adjustment > 0) budget.nextTokenAt += adjustment;
        }
        this.active--;
        this.dispatch();
      });
      // Recheck queued work at the next rate slot, even if no active request has completed.
      wakeAt = Math.min(wakeAt, Math.max(this.nextRequestAt, budget.nextRequestAt, budget.nextTokenAt));
    }

    if (this.pending.length > 0) this.timer = setTimeout(() => this.dispatch(), Math.ceil(wakeAt - now));
  }
}
