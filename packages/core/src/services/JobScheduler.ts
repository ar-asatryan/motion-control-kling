import { AppError } from '../common/errors.js';
import type { Logger } from '../common/Logger.js';
import type { Job } from '../domain/job/Job.js';
import { JobWorkspace } from '../domain/job/JobWorkspace.js';
import type { MotionControlPipeline } from '../pipeline/MotionControlPipeline.js';
import type { JobRepository } from '../repositories/repositories.js';
import { ShutdownSignal, type AppEventBus } from './events.js';

const THROTTLE_MS = 750;

/**
 * FIFO job queue with a bounded number of concurrent pipeline runs.
 * Owns the AbortController of every running job, so it is the single place
 * where cancellation and graceful shutdown are coordinated.
 */
export class JobScheduler {
  private readonly pending: string[] = [];
  private readonly running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private accepting = true;

  constructor(
    private readonly repo: JobRepository,
    private readonly pipeline: MotionControlPipeline,
    private readonly events: AppEventBus,
    private readonly concurrency: () => number,
    private readonly logger: Logger,
  ) {}

  get stats(): { running: number; queued: number } {
    return { running: this.running.size, queued: this.pending.length };
  }

  isRunning(jobId: string): boolean {
    return this.running.has(jobId);
  }

  enqueue(jobId: string): void {
    if (!this.accepting || this.running.has(jobId) || this.pending.includes(jobId)) return;
    this.pending.push(jobId);
    this.pump();
  }

  /** Removes a job from the queue. Returns true if it was waiting (not yet running). */
  dequeue(jobId: string): boolean {
    const index = this.pending.indexOf(jobId);
    if (index === -1) return false;
    this.pending.splice(index, 1);
    return true;
  }

  /** Signals a running job to stop; resolves once its pipeline has unwound. */
  async abort(jobId: string, reason?: unknown): Promise<void> {
    const entry = this.running.get(jobId);
    if (!entry) return;
    entry.controller.abort(reason);
    await entry.done;
  }

  /** Stops accepting work and interrupts running jobs so they resume on next start. */
  async shutdown(): Promise<void> {
    this.accepting = false;
    this.pending.length = 0;
    await Promise.all([...this.running.keys()].map((id) => this.abort(id, new ShutdownSignal())));
  }

  /** Re-evaluates capacity, e.g. after the concurrency setting changed. */
  pump(): void {
    while (this.accepting && this.running.size < this.concurrency() && this.pending.length) {
      const jobId = this.pending.shift()!;
      const controller = new AbortController();
      const done = this.execute(jobId, controller).finally(() => {
        this.running.delete(jobId);
        this.pump();
      });
      this.running.set(jobId, { controller, done });
    }
  }

  private async execute(jobId: string, controller: AbortController): Promise<void> {
    const job = this.repo.find(jobId);
    if (!job || job.isTerminal) return;
    const log = this.logger.child({ scope: 'job', jobId });
    const workspace = await new JobWorkspace(this.repo.dirFor(jobId)).prepare();
    let lastFlush = 0;

    const checkpoint = async (options?: { throttle?: boolean }): Promise<void> => {
      const now = Date.now();
      if (options?.throttle && now - lastFlush < THROTTLE_MS) return;
      lastFlush = now;
      await this.persist(job);
    };

    try {
      await this.pipeline.run({ job, workspace, signal: controller.signal, logger: log, checkpoint });
      log.info('Job completed');
    } catch (raw) {
      const reason: unknown = controller.signal.reason;
      if (controller.signal.aborted && reason instanceof ShutdownSignal) {
        log.info('Job interrupted by shutdown; will resume on next start');
        await this.persist(job);
        return;
      }
      if (job.isTerminal) return; // already finalised (e.g. cancelled externally)
      if (controller.signal.aborted) {
        job.cancel(reason instanceof Error ? reason.message : 'Cancelled by user');
        log.info('Job cancelled');
      } else {
        const error = AppError.from(raw);
        job.fail(error);
        log.error('Job failed', { code: error.code, error: error.message });
      }
      await this.pipeline.release(job).catch((e: Error) => log.warn('Could not release temporary assets', { error: e.message }));
      await this.persist(job);
    }
  }

  private async persist(job: Job): Promise<void> {
    const snapshot = await this.repo.save(job);
    this.events.emit('job.updated', snapshot);
  }
}
