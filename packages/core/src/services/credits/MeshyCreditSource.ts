import type { MeshyClient } from '../../providers/meshy/MeshyClient.js';
import type { SpendTracker } from './SpendTracker.js';
import type { CreditLimit, CreditLine, CreditSource, ProviderCredits } from './types.js';

/** Credits per image task, as charged on this account. Only models we have seen billed are listed. */
const IMAGE_TASK_COST: Record<string, number> = { 'nano-banana-pro': 9 };

/** Meshy balance from `/v1/balance` (real time; purchased credits never expire, monthly ones reset). */
export class MeshyCreditSource implements CreditSource {
  readonly provider = 'meshy' as const;
  readonly unit = 'credits' as const;
  readonly lowThreshold = 30;
  readonly missingKeyMessage = 'Add a Meshy API key in Settings';

  constructor(
    private readonly meshy: MeshyClient,
    private readonly spend: SpendTracker,
    private readonly imageModel: () => string,
  ) {}

  get isConfigured(): boolean {
    return this.meshy.isConfigured;
  }

  async read(signal: AbortSignal): Promise<Omit<ProviderCredits, 'provider' | 'state' | 'unit' | 'lowThreshold' | 'message'>> {
    const b = await this.meshy.getBalance(signal);
    const lines: CreditLine[] = [];
    if (b.permanent_credits !== undefined) lines.push({ label: 'Purchased credits', remaining: b.permanent_credits, counted: true, note: 'Never expire' });
    if (b.monthly_credits !== undefined) {
      lines.push({ label: 'Monthly credits', remaining: b.monthly_credits, until: b.monthly_resets_at, untilKind: 'resets', counted: true });
    }
    return {
      remaining: b.balance,
      // Meshy is pay-as-you-go: there is no pack size to measure against.
      total: null,
      spent: { session: this.spend.observe('meshy', b.balance) },
      lines,
      limits: this.limits(b.balance),
    };
  }

  private limits(balance: number): CreditLimit[] {
    const model = this.imageModel();
    const cost = IMAGE_TASK_COST[model];
    if (!cost) return [{ label: 'Per image', value: model, hint: 'Cost per image depends on the model (Settings → MESHY_IMAGE_MODEL)' }];
    const left = Math.floor(balance / cost);
    return [
      {
        label: 'Images left',
        value: `≈ ${left.toLocaleString('en-US')}`,
        hint: `${cost} credits each with ${model}: one per “keep video background” job or Meshy character`,
        blocking: left <= 0,
      },
    ];
  }
}
