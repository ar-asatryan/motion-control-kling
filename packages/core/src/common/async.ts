import { AppError, CancelledError } from './errors.js';

/** Throws a `CancelledError` when the signal has been aborted. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason: unknown = signal.reason;
    if (reason instanceof AppError) throw reason;
    throw new CancelledError(
      reason instanceof Error ? reason.message : 'Operation was cancelled',
      { cause: reason },
    );
  }
}

/** Promise-based sleep that rejects immediately when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface RetryOptions {
  retries: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  /** Decides whether a failure should be retried. Defaults to `AppError.retryable`. */
  shouldRetry?: (error: AppError, attempt: number) => boolean;
  /** Overrides the computed delay, e.g. from a `Retry-After` header. */
  delayFor?: (error: AppError, attempt: number) => number | undefined;
  onRetry?: (error: AppError, attempt: number, delayMs: number) => void;
}

/** Runs `fn` with exponential backoff and full jitter. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const base = options.baseDelayMs ?? 1_000;
  const max = options.maxDelayMs ?? 30_000;
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(options.signal);
    try {
      return await fn(attempt);
    } catch (raw) {
      const error = AppError.from(raw);
      const canRetry =
        attempt < options.retries &&
        error.code !== 'CANCELLED' &&
        (options.shouldRetry ? options.shouldRetry(error, attempt) : error.retryable);
      if (!canRetry) throw error;
      const computed = Math.min(max, base * 2 ** attempt);
      const delay = options.delayFor?.(error, attempt) ?? Math.round(computed / 2 + Math.random() * (computed / 2));
      options.onRetry?.(error, attempt + 1, delay);
      await sleep(delay, options.signal);
    }
  }
}

/** Combines several optional signals into one. */
export function anySignal(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 1) return present[0]!;
  return AbortSignal.any(present);
}
