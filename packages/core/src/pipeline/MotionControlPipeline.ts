import { throwIfAborted } from '../common/async.js';
import { ACTIVE_STAGES } from '../domain/job/JobStatus.js';
import type { PipelineStep, StepContext } from './PipelineStep.js';

/**
 * Runs the ordered stages for a job. Stages whose checkpoint is already
 * satisfied are skipped, which makes the pipeline naturally resumable.
 */
export class MotionControlPipeline {
  constructor(private readonly steps: readonly PipelineStep[]) {
    const order = steps.map((s) => s.stage).join(',');
    if (order !== ACTIVE_STAGES.join(',')) {
      throw new Error(`Pipeline steps must cover every stage in order. Got: ${order}`);
    }
  }

  async run(context: StepContext): Promise<void> {
    const { job, logger } = context;
    for (const step of this.steps) {
      throwIfAborted(context.signal);
      if (await step.isComplete(job)) {
        logger.debug(`Skipping completed stage ${step.stage}`);
        continue;
      }
      job.transitionTo(step.stage);
      await context.checkpoint();
      logger.info(`Stage ${step.stage} started`);
      await step.execute(context);
    }
    if (job.status !== 'finalizing') job.transitionTo('finalizing');
    job.succeed();
    await context.checkpoint();
  }
}
