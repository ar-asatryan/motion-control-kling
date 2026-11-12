import { throwIfAborted } from '../common/async.js';

interface Waiter {
  resolve: () => void;
  reject: (reason: unknown) => void;
}

/**
 * A FIFO counting semaphore. Jobs run side by side; only the work that really
 * competes for something (CPU-heavy ffmpeg encodes) takes a slot, and only
 * for as long as that work lasts.
 */
export class ResourcePool {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(
    readonly name: string,
    private readonly size: () => number,
  ) {}

  get stats(): { active: number; waiting: number; size: number } {
    return { active: this.active, waiting: this.waiters.length, size: this.size() };
  }

  /**
   * Runs `fn` once a slot is free. `onWait` is told how many are ahead while
   * the caller waits, so the job can say why it is not moving yet.
   */
  async use<T>(fn: () => Promise<T>, options: { signal?: AbortSignal; onWait?: (ahead: number) => void | Promise<void> } = {}): Promise<T> {
    await this.acquire(options.signal, options.onWait);
    try {
      return await fn();
    } finally {
      this.active--;
      this.pump();
    }
  }

  /** Re-checks capacity, e.g. after the pool size setting changed. */
  pump(): void {
    while (this.waiters.length && this.active < Math.max(1, this.size())) {
      this.active++;
      this.waiters.shift()!.resolve();
    }
  }

  private async acquire(signal?: AbortSignal, onWait?: (ahead: number) => void | Promise<void>): Promise<void> {
    throwIfAborted(signal);
    if (!this.waiters.length && this.active < Math.max(1, this.size())) {
      this.active++;
      return;
    }
    await onWait?.(this.waiters.length + this.active);
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject,
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(signal!.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }
}
