import path from 'node:path';
import type { Logger } from '../../common/Logger.js';
import { TypedEventEmitter } from '../../common/TypedEventEmitter.js';
import { pathExists, readJson, writeJsonAtomic } from '../../common/fs.js';

/** USD per 1M tokens. Only models with published prices are listed; others count tokens without a cost. */
export const OPENAI_PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
  'gpt-5.5': { input: 5, cachedInput: 0.5, output: 30 },
  'gpt-5.4': { input: 2.5, cachedInput: 0.25, output: 15 },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.075, output: 4.5 },
  'gpt-5': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2 },
};

/** Entries kept on disk; older ones are dropped. */
export const USAGE_HISTORY_LIMIT = 5000;
const DAY_MS = 24 * 3600_000;

export interface OpenAiTokenUsage {
  promptTokens: number;
  /** Part of `promptTokens` served from OpenAI's prompt cache (billed at the cached rate). */
  cachedTokens: number;
  completionTokens: number;
}

export interface OpenAiUsageEntry extends OpenAiTokenUsage {
  at: number;
  model: string;
  /** What the request was for (e.g. the prompt kind). */
  kind: string;
  /** Estimated USD; null when the model's price is unknown. */
  costUsd: number | null;
}

export interface OpenAiUsageTotals {
  requests: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  costUsd: number;
  /** Requests whose model has no known price (their tokens are counted, their cost is not). */
  unpricedRequests: number;
}

export interface OpenAiUsageSummary {
  session: OpenAiUsageTotals;
  today: OpenAiUsageTotals;
  last30Days: OpenAiUsageTotals;
}

/** Price for a model id, accepting dated snapshots such as `gpt-5.5-2026-03-05`. */
export function priceFor(model: string): (typeof OPENAI_PRICES)[string] | undefined {
  const id = model.trim().toLowerCase();
  return OPENAI_PRICES[id] ?? OPENAI_PRICES[id.replace(/-\d{4}-\d{2}-\d{2}$/, '')];
}

/** Estimated USD for one request; null when the model's price is unknown. */
export function estimateCost(model: string, usage: OpenAiTokenUsage): number | null {
  const price = priceFor(model);
  if (!price) return null;
  const cached = Math.min(usage.cachedTokens, usage.promptTokens);
  const fresh = usage.promptTokens - cached;
  return (fresh * price.input + cached * price.cachedInput + usage.completionTokens * price.output) / 1_000_000;
}

/** Reads OpenAI's `usage` object (Chat Completions) into token counts. */
export function tokenUsageFrom(usage: unknown): OpenAiTokenUsage {
  const u = (usage ?? {}) as { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } };
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  return { promptTokens: n(u.prompt_tokens), cachedTokens: n(u.prompt_tokens_details?.cached_tokens), completionTokens: n(u.completion_tokens) };
}

function emptyTotals(): OpenAiUsageTotals {
  return { requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, costUsd: 0, unpricedRequests: 0 };
}

function add(totals: OpenAiUsageTotals, e: OpenAiUsageEntry): void {
  totals.requests += 1;
  totals.promptTokens += e.promptTokens;
  totals.cachedTokens += e.cachedTokens;
  totals.completionTokens += e.completionTokens;
  if (e.costUsd === null) totals.unpricedRequests += 1;
  else totals.costUsd += e.costUsd;
}

function startOfLocalDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Every GPT request's token usage and estimated cost, persisted in
 * `<data dir>/openai-usage.json`. OpenAI does not report the balance to a
 * normal API key, so this ledger is how the app shows what GPT has cost.
 */
export class OpenAiUsageLedger extends TypedEventEmitter<{ recorded: OpenAiUsageEntry }> {
  private entries: OpenAiUsageEntry[] = [];
  private writing: Promise<void> = Promise.resolve();
  private readonly startedAt: number;

  constructor(
    private readonly file: string,
    private readonly logger?: Logger,
    now = Date.now(),
  ) {
    super();
    this.startedAt = now;
  }

  static fileIn(dataDir: string): string {
    return path.join(dataDir, 'openai-usage.json');
  }

  async load(): Promise<void> {
    try {
      if (!(await pathExists(this.file))) return;
      const raw = await readJson<{ entries?: unknown }>(this.file);
      const list = Array.isArray(raw?.entries) ? raw.entries : [];
      this.entries = list.map(toEntry).filter((e): e is OpenAiUsageEntry => e !== undefined).slice(-USAGE_HISTORY_LIMIT);
    } catch (error) {
      this.logger?.warn('Could not read the OpenAI usage file; starting a new one', { error: (error as Error).message });
      this.entries = [];
    }
  }

  /** Adds one request and saves the ledger; resolves once it is on disk. */
  record(input: { model: string; kind: string; usage: OpenAiTokenUsage; at?: number }): Promise<OpenAiUsageEntry> {
    const entry: OpenAiUsageEntry = {
      at: input.at ?? Date.now(),
      model: input.model,
      kind: input.kind,
      ...input.usage,
      costUsd: estimateCost(input.model, input.usage),
    };
    this.entries.push(entry);
    if (this.entries.length > USAGE_HISTORY_LIMIT) this.entries.splice(0, this.entries.length - USAGE_HISTORY_LIMIT);
    this.emit('recorded', entry);
    const snapshot = this.entries.slice();
    this.writing = this.writing
      .then(() => writeJsonAtomic(this.file, { version: 1, entries: snapshot }))
      .catch((error: Error) => this.logger?.warn('Could not save OpenAI usage', { error: error.message }));
    return this.writing.then(() => entry);
  }

  get size(): number {
    return this.entries.length;
  }

  summary(now = Date.now()): OpenAiUsageSummary {
    const today = startOfLocalDay(now);
    const monthAgo = now - 30 * DAY_MS;
    const out: OpenAiUsageSummary = { session: emptyTotals(), today: emptyTotals(), last30Days: emptyTotals() };
    for (const e of this.entries) {
      if (e.at >= this.startedAt) add(out.session, e);
      if (e.at >= today) add(out.today, e);
      if (e.at >= monthAgo) add(out.last30Days, e);
    }
    return out;
  }
}

/** Accepts a stored entry (older files may lack `cachedTokens` or `kind`); drops anything malformed. */
function toEntry(value: unknown): OpenAiUsageEntry | undefined {
  const e = value as Partial<OpenAiUsageEntry> | null;
  if (typeof e !== 'object' || e === null) return undefined;
  if (typeof e.at !== 'number' || typeof e.model !== 'string' || typeof e.promptTokens !== 'number' || typeof e.completionTokens !== 'number') return undefined;
  return {
    at: e.at,
    model: e.model,
    kind: typeof e.kind === 'string' ? e.kind : 'unknown',
    promptTokens: e.promptTokens,
    cachedTokens: typeof e.cachedTokens === 'number' ? e.cachedTokens : 0,
    completionTokens: e.completionTokens,
    costUsd: typeof e.costUsd === 'number' ? e.costUsd : null,
  };
}
