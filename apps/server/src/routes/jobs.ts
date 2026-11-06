import type { FastifyInstance } from 'fastify';
import { ValidationError, discardUpload, type MotionControlApp } from '@vmc/core';
import { sendMedia } from '../http/sendMedia.js';
import { blankToUndefined, readMultipart } from '../http/uploads.js';

const JOB_ASSETS = ['source', 'motion', 'output', 'poster', 'character', 'scene'] as const;
type JobAsset = (typeof JOB_ASSETS)[number];

export function registerJobRoutes(api: FastifyInstance, app: MotionControlApp): void {
  api.get('/jobs', async () => ({ jobs: app.jobs.list() }));

  api.get<{ Params: { id: string } }>('/jobs/:id', async (req) => ({ job: app.jobs.get(req.params.id) }));

  /**
   * Create a job. Accepts multipart (field `video` = file) or JSON (`videoUrl`).
   * Other fields: characterId, prompt, orientation, resolution, audio, title.
   */
  api.post('/jobs', async (req, reply) => {
    if (req.isMultipart()) {
      const { fields, file } = await readMultipart(req, app.uploadsDir);
      try {
        if (file && file.fieldName !== 'video') throw new ValidationError('The video file must be sent in the "video" field');
        const job = await app.jobs.create(
          {
            title: blankToUndefined(fields.title),
            characterId: fields.characterId ?? '',
            prompt: blankToUndefined(fields.prompt),
            orientation: blankToUndefined(fields.orientation) as 'image' | 'video' | undefined,
            resolution: blankToUndefined(fields.resolution) as '720p' | '1080p' | undefined,
            audio: blankToUndefined(fields.audio) as 'original' | 'off' | undefined,
            background: blankToUndefined(fields.background) as 'video' | 'character' | undefined,
            videoUrl: blankToUndefined(fields.videoUrl),
          },
          file,
        );
        return reply.status(201).send({ job });
      } catch (error) {
        await discardUpload(file);
        throw error;
      }
    }
    const job = await app.jobs.create((req.body ?? {}) as Parameters<typeof app.jobs.create>[0]);
    return reply.status(201).send({ job });
  });

  api.post<{ Params: { id: string } }>('/jobs/:id/cancel', async (req) => ({ job: await app.jobs.cancel(req.params.id) }));

  api.post<{ Params: { id: string } }>('/jobs/:id/retry', async (req) => ({ job: await app.jobs.retry(req.params.id) }));

  api.delete<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    await app.jobs.delete(req.params.id);
    return reply.status(204).send();
  });

  api.get<{ Params: { id: string; asset: string }; Querystring: { download?: string } }>(
    '/jobs/:id/media/:asset',
    async (req, reply) => {
      const asset = req.params.asset as JobAsset;
      if (!JOB_ASSETS.includes(asset)) throw new ValidationError(`Unknown asset "${req.params.asset}"`);
      const file = app.jobFile(req.params.id, asset);
      const downloadName = req.query.download ? `${app.jobs.get(req.params.id).input.title}.mp4` : undefined;
      return sendMedia(reply, app.dataDir, file, downloadName);
    },
  );
}
