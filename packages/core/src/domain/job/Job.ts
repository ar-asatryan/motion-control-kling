import { randomUUID } from 'node:crypto';
import { AppError, ConflictError } from '../../common/errors.js';
import {
  STAGE_LABELS,
  STAGE_PROGRESS,
  canTransition,
  isActiveStage,
  isTerminal,
  type ActiveStage,
  type JobStatus,
} from './JobStatus.js';
import type { JobArtifacts, JobInput, JobLogEntry, JobSnapshot } from './types.js';

const MAX_LOG_ENTRIES = 200;

/**
 * Aggregate root for a motion-control job.
 *
 * All state changes go through intention-revealing methods that enforce the
 * transition table, so the persisted state is always consistent no matter
 * which layer (scheduler, API, recovery) drives the job.
 */
export class Job {
  private constructor(private state: JobSnapshot) {}

  static create(input: JobInput, id: string = randomUUID()): Job {
    const now = Date.now();
    return new Job({
      id,
      status: 'queued',
      input: structuredClone(input),
      artifacts: {},
      progress: 0,
      stageMessage: STAGE_LABELS.queued,
      attempt: 1,
      history: [{ status: 'queued', at: now }],
      logs: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  static restore(snapshot: JobSnapshot): Job {
    return new Job(structuredClone(snapshot));
  }

  get id(): string {
    return this.state.id;
  }

  get status(): JobStatus {
    return this.state.status;
  }

  get input(): Readonly<JobInput> {
    return this.state.input;
  }

  get artifacts(): Readonly<JobArtifacts> {
    return this.state.artifacts;
  }

  get attempt(): number {
    return this.state.attempt;
  }

  get isTerminal(): boolean {
    return isTerminal(this.state.status);
  }

  get isRunning(): boolean {
    return isActiveStage(this.state.status);
  }

  /** Idempotency key sent to Kling — unique per attempt so retries never collide. */
  get externalTaskId(): string {
    return `vmc-${this.state.id}-a${this.state.attempt}`;
  }

  transitionTo(next: JobStatus, note?: string): void {
    const from = this.state.status;
    if (!canTransition(from, next)) {
      throw new ConflictError(`Job cannot move from "${from}" to "${next}"`, { jobId: this.id, from, to: next });
    }
    const now = Date.now();
    this.state.status = next;
    this.state.history.push({ status: next, at: now, ...(note ? { note } : {}) });
    this.state.stageMessage = STAGE_LABELS[next];
    if (isActiveStage(next)) {
      this.state.startedAt ??= now;
      this.state.progress = Math.max(this.state.progress, STAGE_PROGRESS[next][0]);
    }
    this.touch();
  }

  /** Reports progress within the current stage (fraction 0–1). */
  reportProgress(fraction: number, message?: string): void {
    const status = this.state.status;
    if (!isActiveStage(status)) return;
    const [start, end] = STAGE_PROGRESS[status];
    const clamped = Math.min(1, Math.max(0, fraction));
    this.state.progress = Math.max(this.state.progress, Math.round((start + (end - start) * clamped) * 10) / 10);
    if (message) this.state.stageMessage = message;
    this.touch();
  }

  setArtifacts(patch: Partial<JobArtifacts>): void {
    this.state.artifacts = { ...this.state.artifacts, ...patch };
    this.touch();
  }

  log(level: JobLogEntry['level'], message: string): void {
    this.state.logs.push({ at: Date.now(), level, message });
    if (this.state.logs.length > MAX_LOG_ENTRIES) this.state.logs.splice(0, this.state.logs.length - MAX_LOG_ENTRIES);
    this.touch();
  }

  succeed(): void {
    this.transitionTo('succeeded');
    this.state.progress = 100;
    this.state.completedAt = Date.now();
    this.state.error = undefined;
    this.touch();
  }

  fail(error: AppError): void {
    const stage = isActiveStage(this.state.status) ? (this.state.status as ActiveStage) : 'queued';
    this.state.error = { ...error.toJSON(), stage, retryable: error.retryable || error.code !== 'VALIDATION' };
    this.log('error', error.message);
    this.transitionTo('failed', error.message);
    this.state.completedAt = Date.now();
  }

  cancel(reason = 'Cancelled by user'): void {
    this.log('warn', reason);
    this.transitionTo('cancelled', reason);
    this.state.completedAt = Date.now();
  }

  /**
   * Re-queues a failed/cancelled job. Local artifacts (normalised media) are
   * kept; remote state is discarded so the job resubmits cleanly.
   */
  retry(): void {
    if (this.state.status !== 'failed' && this.state.status !== 'cancelled') {
      throw new ConflictError('Only failed or cancelled jobs can be retried', { jobId: this.id, status: this.state.status });
    }
    // Keep local, already-paid-for work (including the composed scene); drop remote/provider state.
    const { characterImagePath, sourceVideoInfo, motionVideoPath, motionVideoInfo, firstFramePath, sceneImagePath, targetImagePath, attachmentImagePaths, locationImagePaths, segments, remoteKeys } = this.state.artifacts;
    this.state.artifacts = {
      characterImagePath, sourceVideoInfo, motionVideoPath, motionVideoInfo, firstFramePath, sceneImagePath, targetImagePath, attachmentImagePaths, locationImagePaths, remoteKeys,
      // Parts Kling already accepted are paid for: keep following them. Only failed parts (no task id) are resubmitted.
      segments: segments?.map(({ url: _url, urlExpiresAt: _expires, ...kept }) => kept),
    };
    this.state.attempt += 1;
    this.state.error = undefined;
    this.state.progress = 0;
    this.state.completedAt = undefined;
    this.log('info', `Retry requested (attempt ${this.state.attempt})`);
    this.transitionTo('queued', `Retry #${this.state.attempt - 1}`);
  }

  /** Puts a job interrupted by a shutdown back into the queue, keeping every checkpoint. */
  recover(): void {
    if (!isActiveStage(this.state.status)) return;
    this.log('warn', `Resuming after interruption during "${STAGE_LABELS[this.state.status]}"`);
    this.transitionTo('queued', 'Recovered after restart');
  }

  toSnapshot(): JobSnapshot {
    return structuredClone(this.state);
  }

  private touch(): void {
    this.state.updatedAt = Date.now();
  }
}
