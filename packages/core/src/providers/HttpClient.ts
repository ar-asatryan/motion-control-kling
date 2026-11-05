import { anySignal, withRetry } from '../common/async.js';
import { AppError, ConfigurationError, ProviderError, type ProviderName } from '../common/errors.js';
import type { Logger } from '../common/Logger.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  /** Number of retries for transient failures. Defaults to 3 for GET, 0 for writes. */
  retries?: number;
}

/**
 * Base class for JSON REST providers. Handles auth headers, timeouts,
 * cancellation, transient-failure retries (honouring `Retry-After`) and
 * conversion of every failure into a `ProviderError`.
 */
export abstract class HttpClient {
  protected abstract readonly provider: ProviderName;

  protected constructor(protected readonly logger: Logger) {}

  protected abstract baseUrl(): string;
  protected abstract apiKey(): string | undefined;
  protected abstract timeoutMs(): number;

  /** Hook for providers that wrap payloads in an envelope; may throw. */
  protected unwrap(payload: unknown, _status: number): unknown {
    return payload;
  }

  get isConfigured(): boolean {
    return Boolean(this.apiKey());
  }

  protected requireApiKey(): string {
    const key = this.apiKey();
    if (!key) {
      throw new ConfigurationError(`${this.provider} API key is not configured. Add it in Settings or your .env file.`, {
        provider: this.provider,
      });
    }
    return key;
  }

  protected async request<T>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
    const apiKey = this.requireApiKey();
    const url = this.buildUrl(path, options.query);
    const retries = options.retries ?? (method === 'GET' ? 3 : 0);

    return withRetry(
      async (attempt) => {
        const signal = anySignal(options.signal, AbortSignal.timeout(this.timeoutMs()));
        const started = Date.now();
        let response: Response;
        try {
          response = await fetch(url, {
            method,
            signal,
            headers: {
              Authorization: `Bearer ${apiKey}`,
              Accept: 'application/json',
              ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          });
        } catch (error) {
          if (options.signal?.aborted) throw AppError.from(options.signal.reason ?? error);
          throw new ProviderError(this.provider, `Network error calling ${this.provider}: ${(error as Error).message}`, {
            cause: error,
            details: { url: this.redact(url) },
          });
        }

        const text = await response.text();
        const payload = parseJson(text);
        this.logger.debug(`${method} ${this.redact(url)} → ${response.status}`, {
          ms: Date.now() - started,
          attempt,
        });

        if (!response.ok) {
          throw new ProviderError(this.provider, this.describeHttpError(response.status, payload, text), {
            status: response.status,
            details: { retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) },
          });
        }
        return this.unwrap(payload, response.status) as T;
      },
      {
        retries,
        signal: options.signal,
        delayFor: (error) => {
          const ms = error.details?.retryAfterMs;
          return typeof ms === 'number' ? ms : undefined;
        },
        onRetry: (error, attempt, delayMs) =>
          this.logger.warn(`${this.provider} request failed, retrying`, { attempt, delayMs, error: error.message }),
      },
    );
  }

  /** Extracts the most helpful message from a provider error body. */
  protected describeHttpError(status: number, payload: unknown, raw: string): string {
    if (payload && typeof payload === 'object') {
      const p = payload as Record<string, unknown>;
      const message = p.message ?? p.error ?? p.detail;
      if (typeof message === 'string' && message) return `${this.provider} API error (${status}): ${message}`;
      if (message && typeof message === 'object' && 'message' in message) {
        return `${this.provider} API error (${status}): ${String((message as { message: unknown }).message)}`;
      }
    }
    return `${this.provider} API error (${status})${raw ? `: ${raw.slice(0, 300)}` : ''}`;
  }

  private buildUrl(path: string, query?: RequestOptions['query']): string {
    const url = new URL(path.replace(/^\//, ''), this.baseUrl().replace(/\/?$/, '/'));
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private redact(url: string): string {
    return url.split('?')[0] ?? url;
  }
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}
