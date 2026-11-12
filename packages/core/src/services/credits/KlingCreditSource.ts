import { sleep } from '../../common/async.js';
import type { Logger } from '../../common/Logger.js';
import type { KlingClient } from '../../providers/kling/KlingClient.js';
import { KlingPricing, type KlingDeduction, type KlingResourcePack } from '../../providers/kling/types.js';
import { roundCredits, type SpendTracker } from './SpendTracker.js';
import type { CreditLimit, CreditLine, CreditSource, ProviderCredits } from './types.js';

type ProductType = 'video' | 'image' | 'try-on';

/** Kling asks callers of its account endpoints to stay under 1 request per second. */
const ACCOUNT_API_SPACING_MS = 1_100;
const HISTORY_WINDOW_MS = 30 * 24 * 3600_000;

interface Pack {
  raw: KlingResourcePack;
  type: ProductType;
  /** Motion Control 3.0 / Kling image models can draw from it (Kling 4.0-only packs cannot). */
  usable: boolean;
  remaining: number;
  /** Corrected from the real-time charge history (pack balances lag by up to 12 h). */
  corrected: boolean;
}

/**
 * Kling balance: resource packs from `/account/costs`, corrected and
 * enriched with the real-time charge history from `/account/billing/package`.
 */
export class KlingCreditSource implements CreditSource {
  readonly provider = 'kling' as const;
  readonly unit = 'units' as const;
  readonly lowThreshold = 50;
  readonly missingKeyMessage = 'Add a Kling API key in Settings';
  private readonly startedAt = Date.now();
  private lastCallAt = 0;

  constructor(
    private readonly kling: KlingClient,
    private readonly spend: SpendTracker,
    /** Jobs this app runs at once (Settings → pipeline). */
    private readonly appConcurrency: () => number,
    private readonly logger: Logger,
  ) {}

  get isConfigured(): boolean {
    return this.kling.isConfigured;
  }

  async read(signal: AbortSignal): Promise<Omit<ProviderCredits, 'provider' | 'state' | 'unit' | 'lowThreshold' | 'message'>> {
    const now = Date.now();
    const packs = (await this.call(signal, () => this.kling.getResourcePacks(signal)))
      .filter((p) => p.status === 'online' && p.invalid_time > now)
      .map(KlingCreditSource.toPack);
    const history = await this.call(signal, () => this.kling.getDeductions(now - HISTORY_WINDOW_MS, signal)).catch((error: unknown) => {
      // The balance is still useful without history; only the spend figures and the 12 h correction are lost.
      this.logger.warn('Could not read Kling charge history', { error: (error as Error).message });
      return undefined;
    });
    if (history) KlingCreditSource.reconcile(packs, history);

    const video = packs.filter((p) => p.type === 'video' && p.usable);
    const remaining = roundCredits(sum(video.map((p) => p.remaining)));
    const total = video.length ? roundCredits(sum(video.map((p) => p.raw.total_quantity))) : null;

    return {
      remaining,
      total,
      spent: history ? this.spendFrom(history) : { session: this.spend.observe('kling', remaining) },
      lines: packs.sort(byUsefulness).map(KlingCreditSource.toLine),
      limits: this.limits(packs, remaining),
    };
  }

  private limits(packs: Pack[], videoRemaining: number): CreditLimit[] {
    const limits: CreditLimit[] = [];
    const usableVideo = packs.filter((p) => p.type === 'video' && p.usable);

    const { '720p': per720, '1080p': per1080 } = KlingPricing.motionControl;
    limits.push({
      label: 'Video left',
      value: `≈ ${duration(videoRemaining / per1080)} at 1080p`,
      hint: `≈ ${duration(videoRemaining / per720)} at 720p · Motion Control costs ${per1080} units/s at 1080p, ${per720} at 720p`,
      blocking: videoRemaining <= 0,
    });

    const kling = Math.max(0, ...usableVideo.map((p) => concurrencyOf(p.raw)).filter((n): n is number => n !== undefined));
    const app = this.appConcurrency();
    limits.push({
      label: 'Parallel jobs',
      value: `${kling ? Math.min(app, kling) : app} at a time`,
      hint: kling ? `This app runs ${app}; your Kling packs allow ${kling}` : `This app runs ${app} (Settings)`,
    });

    const images = packs.filter((p) => p.type === 'image' && p.usable);
    const imageUnits = roundCredits(sum(images.map((p) => p.remaining)));
    limits.push(
      images.length
        ? { label: 'Character design', value: `${formatUnits(imageUnits)} image units`, blocking: imageUnits <= 0 }
        : {
            label: 'Character design',
            value: 'No image pack',
            hint: 'Designing characters with Kling needs an image resource pack (Kling console). Meshy still works.',
            blocking: true,
          },
    );
    return limits;
  }

  private spendFrom(history: KlingDeduction[]) {
    const midnight = new Date().setHours(0, 0, 0, 0);
    const since = (t: number) => roundCredits(sum(history.filter((d) => Number(d.deduction_time) >= t).map((d) => d.deduction_amount)));
    return { session: since(this.startedAt), today: since(midnight), last30Days: since(0) };
  }

  /** Serialises account calls with the spacing Kling asks for. */
  private async call<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    const wait = this.lastCallAt + ACCOUNT_API_SPACING_MS - Date.now();
    if (wait > 0) await sleep(wait, signal);
    try {
      return await fn();
    } finally {
      this.lastCallAt = Date.now();
    }
  }

  private static toPack(raw: KlingResourcePack): Pack {
    const usable = raw.resource_pack_tier !== 'flagship' && !/only for kling 4/i.test(raw.resource_pack_applicable_models ?? '');
    return { raw, type: productTypeOf(raw), usable, remaining: raw.remaining_quantity, corrected: false };
  }

  /**
   * Pack balances can lag by up to 12 h, the charge history does not. Each
   * history package's newest `unit_after_deduction` is its live balance; it is
   * matched to the pack whose (stale) balance it is the closest step down from.
   * History package ids differ from pack ids, hence the matching.
   */
  static reconcile(packs: Pack[], history: KlingDeduction[]): void {
    const latest = new Map<string, { after: number; maxBefore: number; type: string }>();
    for (const d of history) {
      const entry = latest.get(d.package_id);
      // History is newest first: the first charge seen per package holds the live balance.
      if (!entry) latest.set(d.package_id, { after: d.unit_after_deduction, maxBefore: d.unit_before_deduction, type: d.product_type });
      else entry.maxBefore = Math.max(entry.maxBefore, d.unit_before_deduction);
    }
    for (const live of latest.values()) {
      const candidates = packs
        .filter((p) => !p.corrected && p.type === live.type && p.raw.total_quantity + 0.01 >= live.maxBefore && p.remaining + 0.01 >= live.after)
        .sort((a, b) => a.remaining - b.remaining);
      const pack = candidates[0];
      if (!pack) continue;
      pack.corrected = pack.remaining !== live.after;
      pack.remaining = live.after;
    }
  }

  private static toLine(p: Pack): CreditLine {
    const kind = p.type === 'video' ? '' : ` (${p.type})`;
    return {
      label: `${prettyPackName(p.raw.resource_pack_name)}${kind}`,
      remaining: p.remaining,
      total: p.raw.total_quantity,
      until: p.raw.invalid_time,
      untilKind: 'expires',
      counted: p.usable && p.type === 'video',
      note: !p.usable
        ? 'Kling 4.0 only, not used by Motion Control 3.0'
        : p.type === 'image'
          ? 'Used for character design'
          : p.type === 'try-on'
            ? 'Virtual try-on only'
            : p.corrected
              ? 'Includes charges from the last 12 h'
              : undefined,
    };
  }
}

function productTypeOf(p: KlingResourcePack): ProductType {
  const name = `${p.resource_pack_name} ${p.resource_pack_type}`.toLowerCase();
  if (name.includes('image')) return 'image';
  if (name.includes('try')) return 'try-on';
  return 'video';
}

/** Pack names encode the parallel-task allowance, e.g. `Official-Video-General-5000Units-20Con-6Months`. */
function concurrencyOf(p: KlingResourcePack): number | undefined {
  const match = /(\d+)\s*Con\b/i.exec(p.resource_pack_name);
  return match ? Number(match[1]) : undefined;
}

/** `Official-Video-General-5000Units-20Con-6Months` → `Official Video General · 5000 units · 6 months`. */
function prettyPackName(name: string): string {
  const parts = name.split(/[-_\s]+/).filter(Boolean);
  const words = parts.filter((w) => !/^\d+(Units?|Con|Months?)$/i.test(w));
  const units = parts.find((w) => /^\d+Units?$/i.test(w))?.replace(/units?/i, ' units');
  const months = parts.find((w) => /^\d+Months?$/i.test(w))?.replace(/months?/i, (m) => ` ${m.toLowerCase()}`);
  return [words.join(' '), units, months].filter(Boolean).join(' · ');
}

function byUsefulness(a: Pack, b: Pack): number {
  const rank = (p: Pack) => (p.usable ? 0 : 2) + (p.type === 'video' ? 0 : 1);
  return rank(a) - rank(b) || a.raw.invalid_time - b.raw.invalid_time;
}

function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 90) return `${s} s`;
  const minutes = Math.floor(s / 60);
  if (minutes < 90) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function formatUnits(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
