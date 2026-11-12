import type { FastifyInstance } from 'fastify';
import {
  LOCATION_COSTS,
  RETEXTURE_COST,
  ValidationError,
  type RebuildRequest,
  discardUpload,
  type CreateLocationRequest,
  type MotionControlApp,
  type UpdateLocationRequest,
  type ViewMeta,
} from '@vmc/core';
import { sendMedia } from '../http/sendMedia.js';
import { blankToUndefined, readMultipart, type MultipartForm } from '../http/uploads.js';

/** Most photos Meshy's Multi-Image to 3D takes. */
const MAX_PHOTOS = 4;

/** 3D locations: Meshy generation, .glb import, lighting/consistency notes and rendered views. */
export function registerLocationRoutes(api: FastifyInstance, app: MotionControlApp): void {
  const withUploads = async <T>(form: MultipartForm, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      await Promise.all(form.files.map((f) => discardUpload(f)));
      throw error;
    }
  };

  api.get('/locations', async () => ({ locations: app.locations.list(), costs: LOCATION_COSTS, retextureCost: RETEXTURE_COST }));

  api.get<{ Params: { id: string } }>('/locations/:id', async (req) => ({
    location: app.locations.get(req.params.id),
    usedByJobs: app.locations.usage(req.params.id),
  }));

  /** Describe a place; Meshy Text to 3D builds it (geometry, then textures). */
  api.post<{ Body: CreateLocationRequest }>('/locations/generate', async (req, reply) =>
    reply.status(202).send({ location: await app.locations.createFromPrompt(req.body ?? ({} as CreateLocationRequest)) }),
  );

  /** Multipart: 1–4 photos of the same place in `images`, plus name, description?, model?. */
  api.post('/locations/from-images', async (req, reply) => {
    const form = await readMultipart(req, app.uploadsDir, { maxFiles: MAX_PHOTOS });
    return withUploads(form, async () => {
      if (form.files.some((f) => f.fieldName !== 'images')) throw new ValidationError('Send the photos in the "images" field');
      const location = await app.locations.createFromImages(
        {
          name: form.fields.name ?? '',
          description: blankToUndefined(form.fields.description),
          model: blankToUndefined(form.fields.model) as CreateLocationRequest['model'],
        },
        form.files,
      );
      return reply.status(202).send({ location });
    });
  });

  /** Multipart: a .glb in `model`, plus name? and description?. */
  api.post('/locations/import', async (req, reply) => {
    const form = await readMultipart(req, app.uploadsDir);
    return withUploads(form, async () => {
      if (!form.file || form.file.fieldName !== 'model') throw new ValidationError('Attach the .glb file in the "model" field');
      const location = await app.locations.importModel(form.fields.name ?? '', form.fields.description ?? '', form.file);
      return reply.status(201).send({ location });
    });
  });

  api.patch<{ Params: { id: string }; Body: UpdateLocationRequest }>('/locations/:id', async (req) => ({
    location: await app.locations.update(req.params.id, req.body ?? {}),
  }));

  api.delete<{ Params: { id: string } }>('/locations/:id', async (req, reply) => {
    await app.locations.delete(req.params.id);
    return reply.status(204).send();
  });

  api.get<{ Params: { id: string } }>('/locations/:id/model', async (req, reply) => {
    void reply.type('model/gltf-binary');
    return sendMedia(reply, app.dataDir, app.locations.modelPath(req.params.id));
  });

  // ── Editing the model ──────────────────────────────────────────────

  /** Multipart: the edited .glb in `model`, plus `label` (what changed). Saved as a new version. */
  api.put<{ Params: { id: string } }>('/locations/:id/model', async (req) => {
    const form = await readMultipart(req, app.uploadsDir);
    return withUploads(form, async () => {
      if (!form.file || form.file.fieldName !== 'model') throw new ValidationError('Attach the edited .glb in the "model" field');
      return { location: await app.locations.saveEditedModel(req.params.id, form.file, form.fields.label ?? '') };
    });
  });

  /** Multipart: `prompt` (the new look) and/or a style picture in `image`. Meshy Retexture, 10 credits. */
  api.post<{ Params: { id: string } }>('/locations/:id/retexture', async (req, reply) => {
    const form = await readMultipart(req, app.uploadsDir);
    return withUploads(form, async () => {
      if (form.file && form.file.fieldName !== 'image') throw new ValidationError('Send the style picture in the "image" field');
      return reply.status(202).send({ location: await app.locations.retexture(req.params.id, { prompt: form.fields.prompt ?? '' }, form.file) });
    });
  });

  /** Builds the place again from a new description (Meshy Text to 3D) as a new version. */
  api.post<{ Params: { id: string }; Body: RebuildRequest }>('/locations/:id/rebuild', async (req, reply) =>
    reply.status(202).send({ location: await app.locations.rebuild(req.params.id, req.body ?? ({} as RebuildRequest)) }),
  );

  /** Cancels a running Meshy edit or dismisses a failed one. */
  api.delete<{ Params: { id: string } }>('/locations/:id/edit', async (req) => ({ location: await app.locations.cancelEdit(req.params.id) }));

  const version = (raw: string): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new ValidationError('Unknown model version');
    return n;
  };

  api.post<{ Params: { id: string; version: string } }>('/locations/:id/versions/:version/use', async (req) => ({
    location: await app.locations.useVersion(req.params.id, version(req.params.version)),
  }));

  api.delete<{ Params: { id: string; version: string } }>('/locations/:id/versions/:version', async (req) => ({
    location: await app.locations.deleteVersion(req.params.id, version(req.params.version)),
  }));

  api.get<{ Params: { id: string; version: string } }>('/locations/:id/versions/:version/thumbnail', async (req, reply) => {
    const v = app.locations.get(req.params.id).versions.find((x) => x.version === version(req.params.version));
    return sendMedia(reply, app.dataDir, v?.thumbnailPath);
  });

  api.get<{ Params: { id: string } }>('/locations/:id/cover', async (req, reply) =>
    sendMedia(reply, app.dataDir, app.locations.coverPath(req.params.id)),
  );

  const viewMeta = (form: MultipartForm): ViewMeta => {
    let camera: unknown;
    try {
      camera = JSON.parse(form.fields.camera ?? '');
    } catch {
      throw new ValidationError('Send the camera as JSON in the "camera" field');
    }
    const modelVersion = blankToUndefined(form.fields.modelVersion);
    return {
      name: blankToUndefined(form.fields.name),
      camera: camera as ViewMeta['camera'],
      lightingKey: form.fields.lightingKey ?? '',
      modelVersion: modelVersion ? Number(modelVersion) : undefined,
    };
  };

  /** Multipart: the rendered `image`, plus camera (JSON), lightingKey and name?. */
  api.post<{ Params: { id: string } }>('/locations/:id/views', async (req, reply) => {
    const form = await readMultipart(req, app.uploadsDir);
    return withUploads(form, async () => {
      if (!form.file || form.file.fieldName !== 'image') throw new ValidationError('Attach the rendered view in the "image" field');
      return reply.status(201).send({ location: await app.locations.addView(req.params.id, form.file, viewMeta(form)) });
    });
  });

  /** Re-render of an existing view (same fields as adding one). */
  api.put<{ Params: { id: string; viewId: string } }>('/locations/:id/views/:viewId', async (req) => {
    const form = await readMultipart(req, app.uploadsDir);
    return withUploads(form, async () => {
      if (!form.file || form.file.fieldName !== 'image') throw new ValidationError('Attach the rendered view in the "image" field');
      return { location: await app.locations.replaceView(req.params.id, req.params.viewId, form.file, viewMeta(form)) };
    });
  });

  api.patch<{ Params: { id: string; viewId: string }; Body: { name?: string; primary?: boolean } }>('/locations/:id/views/:viewId', async (req) => ({
    location: await app.locations.updateView(req.params.id, req.params.viewId, req.body ?? {}),
  }));

  api.delete<{ Params: { id: string; viewId: string } }>('/locations/:id/views/:viewId', async (req) => ({
    location: await app.locations.deleteView(req.params.id, req.params.viewId),
  }));

  api.get<{ Params: { id: string; viewId: string } }>('/locations/:id/views/:viewId/image', async (req, reply) =>
    sendMedia(reply, app.dataDir, app.locations.viewPath(req.params.id, req.params.viewId)),
  );
}
