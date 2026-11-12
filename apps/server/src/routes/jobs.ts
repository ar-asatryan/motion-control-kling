import type { FastifyInstance } from 'fastify';
import { ValidationError, discardUpload, type EditJobRequest, type EditModel, type MotionControlApp, type PromptPreviewRequest } from '@vmc/core';
import { sendMedia } from '../http/sendMedia.js';
import { blankToUndefined, readMultipart } from '../http/uploads.js';

const JOB_ASSETS = ['source', 'motion', 'output', 'poster', 'character', 'scene', 'target', 'attachment', 'location', 'cutfile'] as const;
type JobAsset = (typeof JOB_ASSETS)[number];

/** Most images any edit model accepts (Kling 4.0); the service checks the chosen model. */
const MAX_EDIT_ATTACHMENTS = 10;

export function registerJobRoutes(api: FastifyInstance, app: MotionControlApp): void {
  api.get('/jobs', async () => ({ jobs: app.jobs.list() }));

  api.get<{ Params: { id: string } }>('/jobs/:id', async (req) => ({ job: app.jobs.get(req.params.id) }));

  /**
   * Create a job. Accepts multipart (field `video` = file) or JSON (`videoUrl`).
   * Other fields: characterId, prompt, orientation, resolution, audio, background, title,
   * and `target` (JSON `{time, box:{x,y,width,height}, description?}`) to replace only that person.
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
            background: blankToUndefined(fields.background) as 'video' | 'character' | 'location' | undefined,
            locationId: blankToUndefined(fields.locationId),
            locationViewId: blankToUndefined(fields.locationViewId),
            videoUrl: blankToUndefined(fields.videoUrl),
            // Sent as JSON text in multipart forms; validated by the service.
            target: blankToUndefined(fields.target),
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

  /**
   * Edit a finished result with a prompt; starts a new job. JSON or multipart:
   * { prompt, model?, resolution?, audio?, title?, locationId?, locationViewIds? } plus image files in `attachments`.
   */
  api.post<{ Params: { id: string } }>('/jobs/:id/edit', async (req, reply) => {
    if (!req.isMultipart()) {
      const job = await app.jobs.createEdit(req.params.id, (req.body ?? {}) as Parameters<typeof app.jobs.createEdit>[1]);
      return reply.status(201).send({ job });
    }
    const { fields, files } = await readMultipart(req, app.uploadsDir, { maxFiles: MAX_EDIT_ATTACHMENTS });
    try {
      if (files.some((f) => f.fieldName !== 'attachments')) throw new ValidationError('Attach images in the "attachments" field');
      const job = await app.jobs.createEdit(
        req.params.id,
        {
          prompt: fields.prompt ?? '',
          model: blankToUndefined(fields.model) as EditModel | undefined,
          title: blankToUndefined(fields.title),
          resolution: blankToUndefined(fields.resolution) as '720p' | '1080p' | undefined,
          audio: blankToUndefined(fields.audio) as 'original' | 'off' | undefined,
          locationId: blankToUndefined(fields.locationId),
          locationViewIds: blankToUndefined(fields.locationViewIds),
          scope: blankToUndefined(fields.scope) as EditJobRequest['scope'],
          keep: blankToUndefined(fields.keep) as EditJobRequest['keep'],
          avoid: blankToUndefined(fields.avoid),
          rangeStart: blankToUndefined(fields.rangeStart) as EditJobRequest['rangeStart'],
          rangeEnd: blankToUndefined(fields.rangeEnd) as EditJobRequest['rangeEnd'],
          keepCharacter: blankToUndefined(fields.keepCharacter) as EditJobRequest['keepCharacter'],
        },
        files,
      );
      return reply.status(201).send({ job });
    } catch (error) {
      await Promise.all(files.map((f) => discardUpload(f)));
      throw error;
    }
  });

  /**
   * Save a video-editor timeline as a new job that renders it. Multipart:
   * `project` (JSON timeline), files added from the computer in `upload:<key>`,
   * and each text layer drawn as a PNG in `text:<id>`.
   */
  api.post<{ Params: { id: string } }>('/jobs/:id/cut', async (req, reply) => {
    const { fields, files } = await readMultipart(req, app.uploadsDir, { maxFiles: 120 });
    try {
      const uploads: Record<string, (typeof files)[number]> = {};
      const texts: Record<string, (typeof files)[number]> = {};
      for (const file of files) {
        const [kind, key] = [file.fieldName.slice(0, file.fieldName.indexOf(':')), file.fieldName.slice(file.fieldName.indexOf(':') + 1)];
        if (kind === 'upload' && key) uploads[key] = file;
        else if (kind === 'text' && key) texts[key] = file;
        else throw new ValidationError(`Unexpected file field "${file.fieldName}"`);
      }
      let project: unknown;
      try {
        project = JSON.parse(fields.project ?? '');
      } catch {
        throw new ValidationError('The timeline was not sent');
      }
      const job = await app.jobs.createCut(req.params.id, project, uploads, texts);
      return reply.status(201).send({ job });
    } finally {
      // Files the job took were moved into it; anything left over (unused or after an error) is removed.
      await Promise.all(files.map((f) => discardUpload(f)));
    }
  });

  /** The prompts a new job with these settings would send (Studio shows them under the prompt). */
  api.post<{ Body: PromptPreviewRequest }>('/jobs/prompt-preview', async (req) => ({ steps: app.jobs.previewPrompts(req.body ?? {}) }));

  api.post<{ Params: { id: string } }>('/jobs/:id/cancel', async (req) => ({ job: await app.jobs.cancel(req.params.id) }));

  api.post<{ Params: { id: string } }>('/jobs/:id/retry', async (req) => ({ job: await app.jobs.retry(req.params.id) }));

  api.delete<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    await app.jobs.delete(req.params.id);
    return reply.status(204).send();
  });

  api.get<{ Params: { id: string; asset: string }; Querystring: { download?: string; n?: string } }>(
    '/jobs/:id/media/:asset',
    async (req, reply) => {
      const asset = req.params.asset as JobAsset;
      if (!JOB_ASSETS.includes(asset)) throw new ValidationError(`Unknown asset "${req.params.asset}"`);
      const file = app.jobFile(req.params.id, asset, Number(req.query.n) || 0);
      const downloadName = req.query.download ? `${app.jobs.get(req.params.id).input.title}.mp4` : undefined;
      return sendMedia(reply, app.dataDir, file, downloadName);
    },
  );
}
