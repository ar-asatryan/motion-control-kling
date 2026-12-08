import { priceFor, type OpenAiUsageLedger, type OpenAiUsageTotals } from '../openai/OpenAiUsageLedger.js';
import type { CreditLimit, CreditReading, CreditSource } from './types.js';

export const OPENAI_BALANCE_NOTE = 'OpenAI doesn’t share your balance with API keys — see platform.openai.com/usage';

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** "$0.04", or "$0.0031" under a cent. */
export function formatUsd(amount: number): string {
  return `$${amount.toFixed(amount > 0 && amount < 0.01 ? 4 : 2)}`;
}

/** Rounds to the precision the UI shows (4 decimals keeps sub-cent requests visible). */
function usd(amount: number): number {
  return Math.round(amount * 10_000) / 10_000;
}

/**
 * OpenAI spending from the app's own usage ledger. A normal secret key cannot
 * read the account balance (that needs a browser session or an admin key), so
 * `remaining` is always unknown and the meter shows what GPT has cost.
 */
export class OpenAiCreditSource implements CreditSource {
  readonly provider = 'openai' as const;
  readonly unit = 'USD' as const;
  readonly lowThreshold = 0;
  readonly missingKeyMessage = 'Add OPENAI_API_KEY (in .env or Settings) to write prompts with GPT';

  constructor(
    private readonly usage: OpenAiUsageLedger,
    private readonly configured: () => boolean,
    private readonly model: () => string,
  ) {}

  get isConfigured(): boolean {
    return this.configured();
  }

  async read(): Promise<CreditReading> {
    const { session, today, last30Days } = this.usage.summary();
    return {
      remaining: null,
      total: null,
      spent: { session: usd(session.costUsd), today: usd(today.costUsd), last30Days: usd(last30Days.costUsd) },
      lines: [],
      limits: [this.breakdown(last30Days), this.pricing()],
      message: OPENAI_BALANCE_NOTE,
    };
  }

  private breakdown(t: OpenAiUsageTotals): CreditLimit {
    const tokens = t.promptTokens + t.completionTokens;
    const unpriced = t.unpricedRequests ? ` · ${t.unpricedRequests} at an unknown price (not in the $ total)` : '';
    return {
      label: 'Last 30 days',
      value: `${t.requests.toLocaleString('en-US')} request${t.requests === 1 ? '' : 's'} · ${compact.format(tokens)} tokens`,
      hint: `${compact.format(t.promptTokens)} input (${compact.format(t.cachedTokens)} cached) · ${compact.format(t.completionTokens)} output${unpriced}`,
    };
  }

  private pricing(): CreditLimit {
    const model = this.model();
    const price = priceFor(model);
    return {
      label: 'Model',
      value: model,
      hint: price
        ? `$${price.input} input · $${price.cachedInput} cached · $${price.output} output per 1M tokens (estimate)`
        : 'Price unknown for this model: tokens are counted, cost is not',
    };
  }
}
