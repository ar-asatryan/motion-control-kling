import type { CreditProvider } from './types.js';

/**
 * Infers spending from successive balance readings for providers without a
 * charge history: decreases count as spend, increases (top-ups) are ignored.
 */
export class SpendTracker {
  private readonly state = new Map<CreditProvider, { last: number; total: number }>();

  observe(provider: CreditProvider, balance: number): number {
    const s = this.state.get(provider);
    if (!s) {
      this.state.set(provider, { last: balance, total: 0 });
      return 0;
    }
    if (balance < s.last) s.total = roundCredits(s.total + (s.last - balance));
    s.last = balance;
    return s.total;
  }

  total(provider: CreditProvider): number {
    return this.state.get(provider)?.total ?? 0;
  }
}

export function roundCredits(n: number): number {
  return Math.round(n * 100) / 100;
}
