import type { FastifyInstance } from 'fastify';
import { ValidationError, discardUpload, type GenerateCharacterRequest, type MotionControlApp } from '@vmc/core';
import { sendMedia } from '../http/sendMedia.js';
import { readMultipart } from '../http/uploads.js';

export function registerCharacterRoutes(api: FastifyInstance, app: MotionControlApp): void {
  api.get('/characters', async () => ({ characters: app.characters.list() }));

  api.get<{ Params: { id: string } }>('/characters/:id', async (req) => ({ character: app.characters.get(req.params.id) }));

  /** Multipart upload: field `image` (file) + optional `name`. */
  api.post('/characters/upload', async (req, reply) => {
    const { fields, file } = await readMultipart(req, app.uploadsDir);
    if (!file) throw new ValidationError('Attach an image in the "image" field');
    try {
      const character = await app.characters.createFromUpload(fields.name ?? '', file);
      return reply.status(201).send({ character });
    } catch (error) {
      await discardUpload(file);
      throw error;
    }
  });

  /** Design a character with Meshy (text-to-image, or image-to-image with a reference). */
  api.post<{ Body: GenerateCharacterRequest }>('/characters/generate', async (req, reply) => {
    const character = await app.characters.generate(req.body);
    return reply.status(202).send({ character });
  });

  api.patch<{ Params: { id: string }; Body: { name?: string } }>('/characters/:id', async (req) => ({
    character: await app.characters.rename(req.params.id, req.body?.name ?? ''),
  }));

  api.delete<{ Params: { id: string } }>('/characters/:id', async (req, reply) => {
    await app.characters.delete(req.params.id);
    return reply.status(204).send();
  });

  api.get<{ Params: { id: string } }>('/characters/:id/image', async (req, reply) =>
    sendMedia(reply, app.dataDir, app.characters.imagePath(req.params.id)),
  );
}
