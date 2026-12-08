import { AppError } from '../common/errors.js';
import type { Logger } from '../common/Logger.js';
import { KlingClient } from '../providers/kling/KlingClient.js';
import type { MeshyClient } from '../providers/meshy/MeshyClient.js';
import { KlingCreditSource } from './credits/KlingCreditSource.js';
import { MeshyCreditSource } from './credits/MeshyCreditSource.js';
import { OpenAiCreditSource } from './credits/OpenAiCreditSource.js';
import type { OpenAiUsageLedger } from './openai/OpenAiUsageLedger.js';
import { SpendTracker } from './credits/SpendTracker.js';
import type { CreditProvider, CreditSource, CreditsSnapshot, ProviderCredits } from './credits/types.js';
import type { AppEventBus } from './events.js';

export * from './credits/types.js';

export interface CreditsServiceOptions {
  /** Jobs the app runs at once; shown next to Kling's own parallel-task allowance. */
  appConcurrency: () => number;
  /** Meshy image model; decides the per-image cost shown. */
  meshyImageModel: () => string;
  /** OpenAI: whether a key is set and which model the prompt writer uses. */
  openai: { isConfigured: () => boolean; model: () => string; usage: OpenAiUsageLedger };
}

/** A cached snapshot is reused for this long unless a refresh is forced. */
const CACHE_TTL_MS = 30_000;
/** Each provider read is abandoned after this long so one slow provider can't stall the meter. */
const READ_TIMEOUT_MS = 20_000;
/** Debounce for refreshes triggered by job/character activity (lets several events settle into one read). */
const ACTIVITY_REFRESH_MS = 4_000;

/**
 * Provider balances for the credits meter. Each provider is read by its own
 * `CreditSource` (Kling: resource packs + live charge history; Meshy: API
 * credits). Reads are cached briefly, de-duplicated while in flight, isolated
 * per provider (one failing never hides the other), and refreshed after work
 * that spends credits. Every load is pushed as a `credits.updated` event.
 */
export class CreditsService {
  private readonly sources: Record<CreditProvider, CreditSource>;
  private snapshot?: CreditsSnapshot;
  private inflight?: Promise<CreditsSnapshot>;
  private activityTimer?: NodeJS.Timeout;
  private readonly controller = new AbortController();

  constructor(kling: KlingClient, meshy: MeshyClient, private readonly events: AppEventBus, private readonly logger: Logger, options: CreditsServiceOptions) {
    const spend = new SpendTracker();
    this.sources = {
      kling: new KlingCreditSource(kling, spend, options.appConcurrency, logger),
      meshy: new MeshyCreditSource(meshy, spend, options.meshyImageModel),
      openai: new OpenAiCreditSource(options.openai.usage, options.openai.isConfigured, options.openai.model),
    };

    // GPT spend is recorded locally, so the meter can update right after each request.
    options.openai.usage.on('recorded', () => void this.refreshOpenAi());

    events.on('job.updated', (job) => {
      // Meshy charges when it composes the scene (assets upload right after); Kling when a task ends.
      if (['uploading_assets', 'succeeded', 'failed', 'cancelled'].includes(job.status)) this.refreshSoon();
    });
    events.on('character.updated', (character) => {
      if (character.source !== 'upload' && (character.status === 'ready' || character.status === 'failed')) this.refreshSoon();
    });
    events.on('settings.updated', () => this.refreshSoon(0));
  }

  /** Cached balances; `force` bypasses the cache. Never throws: failures are reported per provider. */
  get(force = false): Promise<CreditsSnapshot> {
    if (!force && this.snapshot && Date.now() - this.snapshot.checkedAt < CACHE_TTL_MS) return Promise.resolve(this.snapshot);
    this.inflight ??= this.load().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  shutdown(): void {
    clearTimeout(this.activityTimer);
    this.controller.abort();
  }

  private refreshSoon(delayMs = ACTIVITY_REFRESH_MS): void {
    clearTimeout(this.activityTimer);
    this.activityTimer = setTimeout(() => void this.get(true), delayMs);
    this.activityTimer.unref();
  }

  private async load(): Promise<CreditsSnapshot> {
    const [kling, meshy, openai] = await Promise.all([this.read(this.sources.kling), this.read(this.sources.meshy), this.read(this.sources.openai)]);
    const snapshot: CreditsSnapshot = { kling, meshy, openai, checkedAt: Date.now() };
    this.snapshot = snapshot;
    this.events.emit('credits.updated', snapshot);
    return snapshot;
  }

  /** Re-reads only the local OpenAI ledger (no provider calls) and pushes the updated snapshot. */
  private async refreshOpenAi(): Promise<void> {
    if (!this.snapshot) {
      void this.get();
      return;
    }
    const openai = await this.read(this.sources.openai);
    // A full load may have replaced the snapshot meanwhile; patch whichever is current.
    const current = this.snapshot;
    if (!current) return;
    this.snapshot = { ...current, openai };
    this.events.emit('credits.updated', this.snapshot);
  }

  private async read(source: CreditSource): Promise<ProviderCredits> {
    const base = { provider: source.provider, unit: source.unit, lowThreshold: source.lowThreshold };
    if (!source.isConfigured) return { ...base, ...this.empty(source), state: 'unconfigured', message: source.missingKeyMessage };
    try {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
      return { ...base, state: 'ok', ...(await source.read(signal)) };
    } catch (error) {
      return { ...base, ...this.empty(source), state: 'error', message: this.describe(source.provider, error) };
    }
  }

  /** Keeps the last known spend so a transient failure doesn't reset it in the UI. */
  private empty(source: CreditSource): Pick<ProviderCredits, 'remaining' | 'total' | 'spent' | 'lines' | 'limits'> {
    const previous = this.snapshot?.[source.provider];
    return { remaining: null, total: null, spent: previous?.spent ?? { session: 0 }, lines: [], limits: [] };
  }

  private describe(provider: CreditProvider, error: unknown): string {
    const name = { kling: 'Kling', meshy: 'Meshy', openai: 'OpenAI' }[provider];
    const message =
      (provider === 'kling' ? KlingClient.explainAccountError(error, 'balance queries') : undefined) ??
      (error instanceof Error && error.name === 'TimeoutError' ? `${name} did not answer in time` : AppError.from(error).message);
    this.logger.warn(`Could not read ${name} balance`, { error: message });
    return message;
  }
}
