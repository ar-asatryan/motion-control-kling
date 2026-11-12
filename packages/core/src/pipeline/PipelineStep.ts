import type { Logger } from '../common/Logger.js';
import type { Job } from '../domain/job/Job.js';
import type { ActiveStage } from '../domain/job/JobStatus.js';
import type { JobWorkspace } from '../domain/job/JobWorkspace.js';

export interface StepContext {
  readonly job: Job;
  readonly workspace: JobWorkspace;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  /**
   * Persists the job and broadcasts the change. With `throttle`, frequent
   * progress updates are coalesced to protect disk and clients.
   */
  checkpoint(options?: { throttle?: boolean }): Promise<void>;
}

/**
 * One stage of the motion-control pipeline (Template Method / Command).
 *
 * Steps must be idempotent: `isComplete` inspects the job's checkpointed
 * artifacts so that a resumed job skips work it has already done — crucially,
 * it never submits (and pays for) the same Kling generation twice.
 */
export abstract class PipelineStep {
  abstract readonly stage: ActiveStage;

  /**
   * True for stages that run ffmpeg encodes. Those share a pool sized to the
   * machine's cores; every other stage (uploads, Kling) runs without a limit.
   */
  readonly usesEncoder: boolean = false;

  abstract isComplete(job: Job): Promise<boolean>;

  abstract execute(context: StepContext): Promise<void>;
}
