import type { FastifyInstance } from 'fastify';
import type { MotionControlApp, PromptWriteResult } from '@vmc/core';

export function registerGptRoutes(api: FastifyInstance, app: MotionControlApp): void {
  /** Turns a rough idea into a prompt for one of the app's prompt boxes: { kind, idea, maxLength?, context? }. */
  api.post('/gpt/write', async (req, reply): Promise<PromptWriteResult> => {
    const controller = new AbortController();
    // The client went away before the answer: stop waiting on OpenAI.
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    return app.prompts.write(req.body ?? {}, controller.signal);
  });
}
