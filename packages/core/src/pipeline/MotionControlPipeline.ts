import { throwIfAborted } from '../common/async.js';
import { ACTIVE_STAGES } from '../domain/job/JobStatus.js';
import type { Job } from '../domain/job/Job.js';
import { jobMode, type JobMode } from '../domain/job/types.js';
import type { AssetStorage } from '../storage/AssetStorage.js';
import type { ResourcePool } from '../services/ResourcePool.js';
import type { PipelineStep, StepContext } from './PipelineStep.js';
import { releaseRemoteAssets } from './steps.js';

/**
 * Runs the ordered stages for a job, using the step set for the job's mode
 * (Motion Control, or replacing one person in place). Stages whose checkpoint
 * is already satisfied are skipped, which makes the pipeline naturally resumable.
 */
export class MotionControlPipeline {
  constructor(
    private readonly stepsByMode: Record<JobMode, readonly PipelineStep[]>,
    private readonly storage: AssetStorage,
    /** Shared by every job's ffmpeg stages, so many jobs never overload the CPU at once. */
    private readonly encoders?: ResourcePool,
  ) {
    for (const [mode, steps] of Object.entries(stepsByMode)) {
      const order = steps.map((s) => s.stage).join(',');
      if (order !== ACTIVE_STAGES.join(',')) {
        throw new Error(`Pipeline steps for "${mode}" must cover every stage in order. Got: ${order}`);
      }
    }
  }

  async run(context: StepContext): Promise<void> {
    const { job, logger } = context;
    for (const step of this.stepsByMode[jobMode(job.input)]) {
      throwIfAborted(context.signal);
      if (await step.isComplete(job)) {
        logger.debug(`Skipping completed stage ${step.stage}`);
        continue;
      }
      job.transitionTo(step.stage);
      await context.checkpoint();
      logger.info(`Stage ${step.stage} started`);
      if (step.usesEncoder && this.encoders) {
        await this.encoders.use(() => step.execute(context), {
          signal: context.signal,
          onWait: async (ahead) => {
            job.reportProgress(0, `Waiting for a free encoder · ${ahead} job${ahead === 1 ? '' : 's'} encoding`);
            await context.checkpoint();
          },
        });
      } else {
        await step.execute(context);
      }
    }
    if (job.status !== 'finalizing') job.transitionTo('finalizing');
    job.succeed();
    await context.checkpoint();
  }

  /** A failed or cancelled job no longer needs its media online; retries re-publish. */
  async release(job: Job): Promise<void> {
    await releaseRemoteAssets(job, this.storage);
  }
}
