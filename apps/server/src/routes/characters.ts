import type { FastifyInstance } from 'fastify';
import { ValidationError, discardUpload, type GenerateCharacterRequest, type ModifyCharacterRequest, type MotionControlApp } from '@vmc/core';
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

  /** Design characters with Meshy or Kling (text-to-image, or image-to-image with a reference); one per variant. */
  api.post<{ Body: GenerateCharacterRequest }>('/characters/generate', async (req, reply) => {
    const characters = await app.characters.generate(req.body);
    return reply.status(202).send({ characters, character: characters[0] });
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

  /** Multipart: `image` (file), optional `kind` (`upload` | `adjusted`) and `label`. Becomes the character's new picture. */
  api.put<{ Params: { id: string } }>('/characters/:id/image', async (req) => {
    const { fields, file } = await readMultipart(req, app.uploadsDir);
    if (!file) throw new ValidationError('Attach an image in the "image" field');
    try {
      const kind = fields.kind === 'adjusted' ? 'adjusted' : 'upload';
      return { character: await app.characters.replaceImage(req.params.id, file, { kind, label: fields.label }) };
    } catch (error) {
      await discardUpload(file);
      throw error;
    }
  });

  /** Change the picture as the prompt says (Kling or Meshy image-to-image); the result is a new version. */
  api.post<{ Params: { id: string }; Body: ModifyCharacterRequest }>('/characters/:id/modify', async (req, reply) =>
    reply.status(202).send({ character: await app.characters.modify(req.params.id, req.body) }),
  );

  api.delete<{ Params: { id: string } }>('/characters/:id/edit', async (req) => ({ character: await app.characters.cancelEdit(req.params.id) }));

  api.post<{ Params: { id: string; version: string } }>('/characters/:id/versions/:version/use', async (req) => ({
    character: await app.characters.useVersion(req.params.id, Number(req.params.version)),
  }));

  api.delete<{ Params: { id: string; version: string } }>('/characters/:id/versions/:version', async (req) => ({
    character: await app.characters.deleteVersion(req.params.id, Number(req.params.version)),
  }));

  api.get<{ Params: { id: string; version: string } }>('/characters/:id/versions/:version/image', async (req, reply) =>
    sendMedia(reply, app.dataDir, app.characters.imageVersionPath(req.params.id, Number(req.params.version))),
  );
}
