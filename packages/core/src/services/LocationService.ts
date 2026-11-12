import { randomUUID } from 'node:crypto';
import { copyFile, open, readFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AppError, ConfigurationError, ValidationError } from '../common/errors.js';
import { ensureDir, mimeTypeFor, pathExists, removePath, writeResponseToFile } from '../common/fs.js';
import type { Logger } from '../common/Logger.js';
import type { JobLocation } from '../domain/job/types.js';
import {
  describeLighting,
  Location,
  type LocationSnapshot,
  type LocationView,
  type Meshy3DModel,
} from '../domain/location/Location.js';
import type { MediaProcessor } from '../media/MediaProcessor.js';
import { MESHY_3D_PROMPT_MAX, MESHY_RETEXTURE_MAX_BYTES, type Meshy3DKind, type Meshy3DTask, type MeshyClient } from '../providers/meshy/MeshyClient.js';
import type { JobRepository, LocationRepository } from '../repositories/repositories.js';
import type { AppEventBus } from './events.js';
import type { UploadedFile } from './JobService.js';

const PHOTO_TYPES = ['.jpg', '.jpeg', '.png', '.webp'];
const VIEW_TYPES = ['.png', '.jpg', '.jpeg', '.webp'];
/** Meshy's input-image limit. */
const MESHY_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_VIEWS = 12;
/** Saved states of a model kept per location (the original is always kept). */
const MAX_VERSIONS = 10;
/** Largest edited model the app saves. */
const MAX_MODEL_BYTES = 300 * 1024 * 1024;
/** Meshy Retexture at 2K/4K (docs.meshy.ai/en/api/pricing). */
export const RETEXTURE_COST = 10;

/** Meshy credits per location (docs.meshy.ai/en/api/pricing): Text to 3D = preview + refine. */
export const LOCATION_COSTS: Record<Meshy3DModel, { text: number; image: number; label: string; note: string }> = {
  'meshy-7.1': { text: 30, image: 30, label: 'Meshy 7.1', note: 'Most detailed geometry, PBR materials' },
  'meshy-6': { text: 30, image: 30, label: 'Meshy 6', note: 'Detailed, PBR materials' },
  'meshy-6-lite': { text: 15, image: 15, label: 'Meshy 6 Lite', note: 'Cheapest, simpler shapes and textures' },
};

const MODEL = z.enum(['meshy-7.1', 'meshy-6', 'meshy-6-lite']);

/** Words added around the user's description so Meshy builds a whole place, not a single object. */
const SCENE_WRAPPER = {
  before: 'A complete, walkable 3D environment, built as a detailed diorama of a real place: ',
  after: '. Include the ground or floor, the surrounding walls, rocks or terrain, and every prop, piece of furniture and object of the place, arranged naturally at real-world scale. Realistic materials. The place is empty: no people, figures or characters.',
};

export const CreateLocationSchema = z.object({
  name: z.string().trim().min(1, 'Give the location a name').max(80),
  prompt: z.string().trim().min(3, 'Describe the location').max(MESHY_3D_PROMPT_MAX - SCENE_WRAPPER.before.length - SCENE_WRAPPER.after.length),
  model: MODEL.default('meshy-7.1'),
});
export type CreateLocationRequest = z.input<typeof CreateLocationSchema>;

export const LocationFromImagesSchema = z.object({
  name: z.string().trim().min(1, 'Give the location a name').max(80),
  description: z.string().trim().max(MESHY_3D_PROMPT_MAX).optional(),
  model: MODEL.default('meshy-7.1'),
});
export type LocationFromImagesRequest = z.input<typeof LocationFromImagesSchema>;

const angle = z.number().min(-360).max(360);
export const UpdateLocationSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(1000).optional(),
  keep: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  lighting: z
    .object({
      preset: z.enum(['daylight', 'golden', 'overcast', 'night', 'studio', 'interior']),
      azimuth: angle,
      elevation: z.number().min(0).max(90),
      intensity: z.number().min(0).max(3),
      warmth: z.number().min(-1).max(1),
      exposure: z.number().min(0.3).max(2),
    })
    .optional(),
});
export type UpdateLocationRequest = z.input<typeof UpdateLocationSchema>;

export const RetextureSchema = z.object({
  prompt: z.string().trim().max(MESHY_3D_PROMPT_MAX).default(''),
});
export type RetextureRequest = z.input<typeof RetextureSchema>;

export const RebuildSchema = CreateLocationSchema.pick({ prompt: true, model: true });
export type RebuildRequest = z.input<typeof RebuildSchema>;

const vec3 = z.tuple([z.number(), z.number(), z.number()]);
export const ViewMetaSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  camera: z.object({ position: vec3, target: vec3, fov: z.number().min(5).max(120) }),
  lightingKey: z.string().max(200),
  /** The model version the view was rendered from; defaults to the one in use. */
  modelVersion: z.number().int().positive().optional(),
});
export type ViewMeta = z.input<typeof ViewMetaSchema>;

/**
 * The 3D location library: places generated with Meshy (from words or photos)
 * or imported as .glb, their lighting and consistency notes, and the camera
 * views rendered from them that video jobs use as references.
 */
export class LocationService {
  private readonly generations = new Map<string, AbortController>();

  constructor(
    private readonly locations: LocationRepository,
    /** How many jobs used each location (shown in the library). */
    private readonly jobs: JobRepository,
    private readonly meshy: MeshyClient,
    private readonly media: MediaProcessor,
    private readonly events: AppEventBus,
    private readonly logger: Logger,
  ) {}

  list(): LocationSnapshot[] {
    return this.locations.list();
  }

  get(id: string): LocationSnapshot {
    return this.locations.get(id).toSnapshot();
  }

  /** Jobs that used the location. */
  usage(id: string): number {
    return this.jobs.referencesLocation(id).length;
  }

  modelPath(id: string): string | undefined {
    return this.locations.get(id).toSnapshot().modelPath;
  }

  /** Cover image: the primary view, else Meshy's preview render. */
  coverPath(id: string): string | undefined {
    const location = this.locations.get(id);
    return location.orderedViews()[0]?.imagePath ?? location.toSnapshot().thumbnailPath;
  }

  viewPath(id: string, viewId: string): string {
    return this.locations.get(id).view(viewId).imagePath;
  }

  /** Build a location from a description (Meshy Text to 3D: geometry, then textures). */
  async createFromPrompt(raw: CreateLocationRequest): Promise<LocationSnapshot> {
    const parsed = CreateLocationSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid location request', { issues: parsed.error.issues });
    this.requireMeshy();
    const { name, prompt, model } = parsed.data;
    const location = Location.forGeneration(name, 'text', prompt, { kind: 'text-to-3d', model, prompt });
    const snapshot = await this.persist(location);
    this.startGeneration(location);
    return snapshot;
  }

  /** Build a location from 1–4 photos of the same place (Meshy Image / Multi-Image to 3D). */
  async createFromImages(raw: LocationFromImagesRequest, files: UploadedFile[]): Promise<LocationSnapshot> {
    const parsed = LocationFromImagesSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid location request', { issues: parsed.error.issues });
    if (!files.length || files.length > 4) throw new ValidationError('Add 1 to 4 photos of the same place');
    for (const file of files) {
      if (!PHOTO_TYPES.includes(path.extname(file.originalName).toLowerCase())) throw new ValidationError(`“${file.originalName}” is not a JPG, PNG or WebP image`);
      if ((await stat(file.tempPath)).size > MESHY_IMAGE_MAX_BYTES) throw new ValidationError(`“${file.originalName}” is larger than Meshy’s 20 MB limit`);
    }
    this.requireMeshy();
    const { name, description, model } = parsed.data;
    const location = Location.forGeneration(name, 'image', description ?? '', {
      kind: files.length === 1 ? 'image-to-3d' : 'multi-image-to-3d',
      model,
      prompt: description || undefined,
    });
    const dir = await ensureDir(path.join(this.locations.dirFor(location.id), 'photos'));
    const stored: string[] = [];
    for (const [i, file] of files.entries()) {
      const to = path.join(dir, `photo-${i + 1}${path.extname(file.originalName).toLowerCase()}`);
      await rename(file.tempPath, to);
      stored.push(to);
    }
    location.setSourceImages(stored);
    const snapshot = await this.persist(location);
    this.startGeneration(location);
    return snapshot;
  }

  /** Bring your own 3D model (a self-contained .glb). Free; no AI involved. */
  async importModel(name: string, description: string, file: UploadedFile): Promise<LocationSnapshot> {
    if (path.extname(file.originalName).toLowerCase() !== '.glb') throw new ValidationError('Import a .glb file (binary glTF with its textures inside)');
    await this.checkGlb(file);
    const location = Location.forImport(name.trim() || path.parse(file.originalName).name, description.trim());
    const dir = await ensureDir(this.locations.dirFor(location.id));
    const modelPath = path.join(dir, 'model.glb');
    await rename(file.tempPath, modelPath);
    location.markReady({ modelPath });
    return this.persist(location);
  }

  async update(id: string, raw: UpdateLocationRequest): Promise<LocationSnapshot> {
    const parsed = UpdateLocationSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid change', { issues: parsed.error.issues });
    const location = this.locations.get(id);
    const patch = parsed.data;
    location.update({ ...patch, keep: patch.keep ? [...new Set(patch.keep)] : undefined });
    return this.persist(location);
  }

  /** Stores a view rendered in the app from the 3D model. */
  async addView(id: string, file: UploadedFile, rawMeta: ViewMeta): Promise<LocationSnapshot> {
    const meta = this.parseViewMeta(rawMeta);
    const location = this.locations.get(id);
    if (!location.isReady) throw new ValidationError('The location is not ready yet');
    if (location.views.length >= MAX_VIEWS) throw new ValidationError(`A location keeps at most ${MAX_VIEWS} views; delete one first`);
    const viewId = randomUUID();
    const image = await this.storeViewImage(location, viewId, file);
    const now = Date.now();
    const view: LocationView = {
      id: viewId,
      name: meta.name || `View ${location.views.length + 1}`,
      ...image,
      camera: meta.camera,
      lightingKey: meta.lightingKey,
      modelVersion: meta.modelVersion ?? location.modelVersion,
      createdAt: now,
      updatedAt: now,
    };
    location.addView(view);
    return this.persist(location);
  }

  /** Re-renders an existing view (e.g. after the lighting changed). */
  async replaceView(id: string, viewId: string, file: UploadedFile, rawMeta: ViewMeta): Promise<LocationSnapshot> {
    const meta = this.parseViewMeta(rawMeta);
    const location = this.locations.get(id);
    const old = location.view(viewId).imagePath;
    const image = await this.storeViewImage(location, viewId, file);
    location.replaceViewImage(viewId, { ...image, camera: meta.camera, lightingKey: meta.lightingKey, modelVersion: meta.modelVersion ?? location.modelVersion });
    if (meta.name) location.renameView(viewId, meta.name);
    if (old !== image.imagePath) await removePath(old);
    return this.persist(location);
  }

  async updateView(id: string, viewId: string, patch: { name?: string; primary?: boolean }): Promise<LocationSnapshot> {
    const location = this.locations.get(id);
    const name = patch.name?.trim();
    if (name) location.renameView(viewId, name.slice(0, 60));
    if (patch.primary) location.setPrimaryView(viewId);
    return this.persist(location);
  }

  async deleteView(id: string, viewId: string): Promise<LocationSnapshot> {
    const location = this.locations.get(id);
    const view = location.removeView(viewId);
    await removePath(view.imagePath);
    return this.persist(location);
  }

  // ── Editing the model ────────────────────────────────────────────────

  /** Path of a saved model version's file (to preview it). */
  versionModelPath(id: string, version: number): string {
    return this.locations.get(id).version(version).modelPath;
  }

  /** Saves a model edited in the app (pieces erased, turned) as a new version. Free. */
  async saveEditedModel(id: string, file: UploadedFile, label: string): Promise<LocationSnapshot> {
    const location = this.locations.get(id);
    if (!location.isReady) throw new ValidationError('The location is not ready yet');
    await this.checkGlb(file);
    if ((await stat(file.tempPath)).size > MAX_MODEL_BYTES) throw new ValidationError('The edited model is larger than 300 MB');
    const modelPath = await this.versionFile(location, 'glb');
    await rename(file.tempPath, modelPath);
    await this.addVersion(location, { kind: 'edited', label: label.trim().slice(0, 120) || 'Edited in the app', modelPath });
    this.logger.info('Location model edited', { locationId: id, version: location.modelVersion });
    return this.persist(location);
  }

  /** Goes back (or forward) to a saved model version. */
  async useVersion(id: string, version: number): Promise<LocationSnapshot> {
    const location = this.locations.get(id);
    location.useVersion(version);
    return this.persist(location);
  }

  async deleteVersion(id: string, version: number): Promise<LocationSnapshot> {
    const location = this.locations.get(id);
    const removed = location.removeVersion(version);
    const snapshot = await this.persist(location);
    await this.removeVersionFiles(location, [removed]);
    return snapshot;
  }

  /**
   * Meshy Retexture: new materials and colours for the whole place, same shape
   * ("red brick walls, oak floor"). A style picture can guide it too. 10 credits.
   */
  async retexture(id: string, raw: RetextureRequest, styleImage?: UploadedFile): Promise<LocationSnapshot> {
    const parsed = RetextureSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid request', { issues: parsed.error.issues });
    const prompt = parsed.data.prompt;
    if (prompt.length < 3 && !styleImage) throw new ValidationError('Describe the new look, or add a style picture');
    this.requireMeshy();
    const location = this.requireEditable(id);
    const size = (await stat(location.toSnapshot().modelPath!)).size;
    if (size > MESHY_RETEXTURE_MAX_BYTES) throw new ValidationError('This model is larger than the 100 MB Meshy can retexture');
    let styleImagePath: string | undefined;
    if (styleImage) {
      const ext = path.extname(styleImage.originalName).toLowerCase();
      if (!PHOTO_TYPES.includes(ext)) throw new ValidationError('The style picture must be a JPG, PNG or WebP image');
      if ((await stat(styleImage.tempPath)).size > MESHY_IMAGE_MAX_BYTES) throw new ValidationError('The style picture is larger than Meshy’s 20 MB limit');
      const dir = await ensureDir(path.join(this.locations.dirFor(id), 'edits'));
      styleImagePath = path.join(dir, `style-${Date.now()}${ext}`);
      await rename(styleImage.tempPath, styleImagePath);
    }
    location.startEdit({ kind: 'retexture', prompt, styleImagePath });
    const snapshot = await this.persist(location);
    this.startEdit(location);
    return snapshot;
  }

  /** Builds the place again from a new description (Meshy Text to 3D) as a new version; light, notes and camera views stay. */
  async rebuild(id: string, raw: RebuildRequest): Promise<LocationSnapshot> {
    const parsed = RebuildSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid request', { issues: parsed.error.issues });
    this.requireMeshy();
    const location = this.requireEditable(id);
    location.startEdit({ kind: 'rebuild', prompt: parsed.data.prompt, model: parsed.data.model });
    const snapshot = await this.persist(location);
    this.startEdit(location);
    return snapshot;
  }

  /** Stops a running Meshy edit, or dismisses a failed one. Credits already spent by Meshy are not refunded. */
  async cancelEdit(id: string): Promise<LocationSnapshot> {
    const location = this.locations.get(id);
    this.generations.get(this.editKey(id))?.abort();
    const edit = location.clearEdit();
    if (edit?.styleImagePath) await removePath(edit.styleImagePath);
    return this.persist(location);
  }

  async delete(id: string): Promise<void> {
    // Jobs copy the views they use when they are created, so deleting never breaks a job.
    this.generations.get(id)?.abort();
    this.generations.get(this.editKey(id))?.abort();
    await this.locations.delete(id);
    this.events.emit('location.deleted', { id });
  }

  /**
   * Freezes the location for a job: copies the chosen views (or the location's
   * views, primary first) into `destDir` so the job never depends on later changes.
   */
  /** The location in words, as a job's prompts use it (no views). */
  describeForJob(id: string): JobLocation {
    const s = this.locations.get(id).toSnapshot();
    return { locationId: s.id, name: s.name, description: s.description, keep: [...s.keep], lighting: describeLighting(s.lighting), views: [] };
  }

  async snapshotForJob(id: string, viewIds: string[] | undefined, maxViews: number, destDir: string): Promise<JobLocation> {
    const location = this.locations.get(id);
    if (!location.isReady) throw new ValidationError(`The location “${location.name}” is not ready yet`);
    const views = viewIds?.length ? viewIds.map((v) => location.view(v)) : location.orderedViews();
    if (!views.length) throw new ValidationError(`The location “${location.name}” has no views yet. Open it in 3D Locations and capture at least one view.`);
    if (maxViews < 1) throw new ValidationError('There is no room left for location views; remove some attached images');
    const chosen = views.slice(0, maxViews);
    await ensureDir(destDir);
    const copies: JobLocation['views'] = [];
    for (const [i, view] of chosen.entries()) {
      const to = path.join(destDir, `location-view-${i + 1}${path.extname(view.imagePath) || '.png'}`);
      await copyFile(view.imagePath, to);
      copies.push({ name: view.name, path: to });
    }
    const s = location.toSnapshot();
    return { locationId: s.id, name: s.name, description: s.description, keep: [...s.keep], lighting: describeLighting(s.lighting), views: copies };
  }

  /** Resumes Meshy generations interrupted by a restart (submitted tasks are polled, not paid for again). */
  async recover(): Promise<void> {
    for (const snapshot of this.locations.list().filter((l) => l.edit && !l.edit.error)) {
      this.startEdit(Location.restore(snapshot));
    }
    for (const snapshot of this.locations.list().filter((l) => l.status === 'generating')) {
      const location = Location.restore(snapshot);
      if (snapshot.source === 'import') {
        location.markFailed(new AppError('Import was interrupted'));
        await this.persist(location);
      } else {
        this.startGeneration(location);
      }
    }
  }

  shutdown(): void {
    for (const controller of this.generations.values()) controller.abort();
  }

  private editKey(id: string): string {
    return `edit:${id}`;
  }

  private requireEditable(id: string): Location {
    const location = this.locations.get(id);
    if (!location.isReady) throw new ValidationError('The location is not ready yet');
    if (location.isEditing) throw new ValidationError('Meshy is already changing this location; wait for it to finish or cancel it');
    // A failed edit left on the location is replaced by the new one.
    if (location.edit) location.clearEdit();
    return location;
  }

  private async checkGlb(file: UploadedFile): Promise<void> {
    const handle = await open(file.tempPath, 'r');
    try {
      const header = Buffer.alloc(4);
      await handle.read(header, 0, 4, 0);
      if (header.toString('ascii') !== 'glTF') throw new ValidationError(`“${file.originalName}” is not a valid .glb file`);
    } finally {
      await handle.close();
    }
  }

  /** A fresh file for the next model version (`models/v<n>-<time>.<ext>`). */
  private async versionFile(location: Location, ext: string): Promise<string> {
    const dir = await ensureDir(path.join(this.locations.dirFor(location.id), 'models'));
    const next = Math.max(0, ...location.versions.map((v) => v.version)) + 1;
    return path.join(dir, `v${next}-${Date.now()}.${ext}`);
  }

  private async addVersion(location: Location, v: Parameters<Location['addModelVersion']>[0]): Promise<void> {
    const dropped = location.addModelVersion(v, MAX_VERSIONS);
    await this.removeVersionFiles(location, dropped);
  }

  /** Deletes files of versions that are gone, unless another version still uses them. */
  private async removeVersionFiles(location: Location, removed: Array<{ modelPath: string; thumbnailPath?: string }>): Promise<void> {
    const inUse = new Set(location.versions.flatMap((v) => [v.modelPath, v.thumbnailPath]));
    const s = location.toSnapshot();
    inUse.add(s.modelPath);
    inUse.add(s.thumbnailPath);
    for (const v of removed) {
      for (const file of [v.modelPath, v.thumbnailPath]) if (file && !inUse.has(file)) await removePath(file);
    }
  }

  private startEdit(location: Location): void {
    const key = this.editKey(location.id);
    const controller = new AbortController();
    this.generations.set(key, controller);
    void this.runEdit(location, controller.signal)
      .catch(async (raw: unknown) => {
        if (controller.signal.aborted) return;
        const error = AppError.from(raw);
        this.logger.error('Location edit failed', { locationId: location.id, error: error.message });
        try {
          // Re-read: the user may have changed (or deleted) the location while Meshy worked.
          const fresh = this.locations.get(location.id);
          if (!fresh.edit) return;
          fresh.failEdit(error);
          await this.persist(fresh);
        } catch {
          // The location is gone; nothing to report.
        }
      })
      .finally(() => {
        if (this.generations.get(key) === controller) this.generations.delete(key);
      });
  }

  private async runEdit(start: Location, signal: AbortSignal): Promise<void> {
    const id = start.id;
    // Always work on the stored state, so edits made meanwhile (views, light) are kept.
    const update = async (change: (l: Location) => void) => {
      if (signal.aborted) throw new AppError('Edit cancelled');
      const location = this.locations.get(id);
      if (!location.edit) throw new AppError('Edit cancelled');
      change(location);
      await this.persist(location);
      return location;
    };
    const progress = (from: number, to: number) => async (task: Meshy3DTask) => {
      await update((l) => l.reportEditProgress(from + ((to - from) * Math.min(100, task.progress ?? 0)) / 100));
    };
    const wait = (kind: Meshy3DKind, taskId: string, from: number, to: number) =>
      this.meshy.waitFor3DTask(kind, taskId, { intervalMs: 5_000, timeoutMs: 30 * 60_000, signal, onProgress: progress(from, to) });

    const edit = start.edit!;
    let final: Meshy3DTask;
    if (edit.kind === 'retexture') {
      let taskId = edit.taskId;
      if (!taskId) {
        const current = this.locations.get(id).toSnapshot();
        const model = `data:application/octet-stream;base64,${(await readFile(current.modelPath!)).toString('base64')}`;
        const image = edit.styleImagePath ? `data:${mimeTypeFor(edit.styleImagePath)};base64,${(await readFile(edit.styleImagePath)).toString('base64')}` : undefined;
        taskId = await this.meshy.createRetexture(model, { prompt: edit.prompt || undefined, image }, signal);
        await update((l) => l.recordEditTask({ taskId }));
        this.logger.info('Meshy Retexture started', { locationId: id, taskId });
      }
      final = await wait('retexture', taskId, 2, 96);
    } else {
      const options = { aiModel: edit.model ?? 'meshy-7.1', texturePrompt: edit.prompt };
      let previewId = edit.previewTaskId;
      if (!previewId) {
        previewId = await this.meshy.createTextTo3DPreview(`${SCENE_WRAPPER.before}${edit.prompt}${SCENE_WRAPPER.after}`, options, signal);
        const p = previewId;
        await update((l) => l.recordEditTask({ previewTaskId: p }));
        this.logger.info('Meshy rebuild (preview) started', { locationId: id, taskId: previewId });
      }
      let taskId = edit.taskId;
      if (!taskId) {
        const preview = await wait('text-to-3d', previewId, 2, 55);
        if (preview.consumed_credits) await update((l) => l.addEditCost(preview.consumed_credits!));
        taskId = await this.meshy.createTextTo3DRefine(previewId, options, signal);
        const t = taskId;
        await update((l) => l.recordEditTask({ taskId: t }));
        this.logger.info('Meshy rebuild (refine) started', { locationId: id, taskId });
      }
      final = await wait('text-to-3d', taskId, 55, 96);
    }

    const glb = final.model_urls?.glb;
    if (!glb) throw new AppError('Meshy finished but returned no .glb model', 'PROVIDER');
    const current = this.locations.get(id);
    const modelPath = await this.versionFile(current, 'glb');
    await this.download(glb, modelPath, signal);
    let thumbnailPath: string | undefined;
    if (final.thumbnail_url) {
      thumbnailPath = modelPath.replace(/\.glb$/, '.png');
      await this.download(final.thumbnail_url, thumbnailPath, signal).catch(() => (thumbnailPath = undefined));
    }
    const location = this.locations.get(id);
    if (!location.edit || signal.aborted) {
      await removePath(modelPath);
      if (thumbnailPath) await removePath(thumbnailPath);
      return;
    }
    const cost = (location.edit.cost ?? 0) + (final.consumed_credits ?? 0);
    const short = (t: string) => (t.length > 70 ? `${t.slice(0, 70).replace(/\s+\S*$/, '')}…` : t);
    const label =
      edit.kind === 'retexture'
        ? `Retextured${edit.prompt ? `: ${short(edit.prompt)}` : ' from a style picture'}`
        : `Rebuilt: ${short(edit.prompt)}`;
    await this.addVersion(location, { kind: edit.kind === 'retexture' ? 'retextured' : 'rebuilt', label, modelPath, thumbnailPath, cost: cost || undefined });
    if (edit.kind === 'rebuild') location.update({ description: edit.prompt });
    const done = location.clearEdit();
    if (done?.styleImagePath) await removePath(done.styleImagePath);
    await this.persist(location);
    this.logger.info('Location edit finished', { locationId: id, kind: edit.kind, version: location.modelVersion, credits: cost });
  }

  private requireMeshy(): void {
    if (!this.meshy.isConfigured) throw new ConfigurationError('3D locations are built with Meshy. Add a Meshy API key in Settings.');
  }

  private parseViewMeta(raw: ViewMeta) {
    const parsed = ViewMetaSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError('Invalid view details', { issues: parsed.error.issues });
    return parsed.data;
  }

  private async storeViewImage(location: Location, viewId: string, file: UploadedFile): Promise<Pick<LocationView, 'imagePath' | 'width' | 'height'>> {
    const ext = path.extname(file.originalName).toLowerCase() || '.png';
    if (!VIEW_TYPES.includes(ext)) throw new ValidationError('A view must be a PNG, JPG or WebP image');
    const dir = await ensureDir(path.join(this.locations.dirFor(location.id), 'views'));
    // A fresh name per render, so cached copies of the old image never show up.
    const imagePath = path.join(dir, `${viewId}-${Date.now()}${ext}`);
    await rename(file.tempPath, imagePath);
    try {
      const info = await this.media.inspectImage(imagePath);
      if (info.width < 300 || info.height < 300) throw new ValidationError('The view is too small; render it at least 300 px on each side');
      return { imagePath, width: info.width, height: info.height };
    } catch (error) {
      await removePath(imagePath);
      throw error instanceof AppError ? error : new ValidationError('Could not read the rendered view');
    }
  }

  private startGeneration(location: Location): void {
    const controller = new AbortController();
    this.generations.set(location.id, controller);
    void this.runGeneration(location, controller.signal)
      .catch(async (raw: unknown) => {
        if (controller.signal.aborted) return;
        const error = AppError.from(raw);
        this.logger.error('Location generation failed', { locationId: location.id, error: error.message });
        location.markFailed(error);
        await this.persist(location).catch(() => undefined);
      })
      .finally(() => this.generations.delete(location.id));
  }

  private async runGeneration(location: Location, signal: AbortSignal): Promise<void> {
    const g = location.generation;
    if (!g) throw new AppError('Missing generation parameters');
    const progress = (from: number, to: number) => async (task: Meshy3DTask) => {
      const before = location.toSnapshot().progress;
      location.reportProgress(from + ((to - from) * Math.min(100, task.progress ?? 0)) / 100);
      if (location.toSnapshot().progress !== before) await this.persist(location);
    };
    const wait = (kind: Meshy3DKind, id: string, from: number, to: number) =>
      this.meshy.waitFor3DTask(kind, id, { intervalMs: 5_000, timeoutMs: 30 * 60_000, signal, onProgress: progress(from, to) });

    let final: Meshy3DTask;
    if (g.kind === 'text-to-3d') {
      const options = { aiModel: g.model, texturePrompt: g.prompt };
      let previewId = g.previewTaskId;
      if (!previewId) {
        previewId = await this.meshy.createTextTo3DPreview(`${SCENE_WRAPPER.before}${g.prompt ?? ''}${SCENE_WRAPPER.after}`, options, signal);
        location.recordPreviewTask(previewId);
        await this.persist(location);
        this.logger.info('Meshy Text to 3D preview started', { locationId: location.id, taskId: previewId });
      }
      if (!g.taskId) {
        const preview = await wait('text-to-3d', previewId, 2, 55);
        if (preview.consumed_credits) location.addCost(preview.consumed_credits);
        const refineId = await this.meshy.createTextTo3DRefine(previewId, options, signal);
        location.recordTask(refineId);
        await this.persist(location);
        this.logger.info('Meshy Text to 3D refine started', { locationId: location.id, taskId: refineId });
      }
      final = await wait('text-to-3d', location.generation!.taskId!, 55, 97);
    } else {
      let taskId = g.taskId;
      if (!taskId) {
        const images = await Promise.all((g.imagePaths ?? []).map(async (file) => `data:${mimeTypeFor(file)};base64,${(await readFile(file)).toString('base64')}`));
        const started = await this.meshy.createImageTo3D(images, { aiModel: g.model, texturePrompt: g.prompt }, signal);
        taskId = started.taskId;
        location.recordTask(taskId);
        await this.persist(location);
        this.logger.info(`Meshy ${started.kind} started`, { locationId: location.id, taskId });
      }
      final = await wait(g.kind, taskId, 2, 97);
    }
    if (final.consumed_credits) location.addCost(final.consumed_credits);

    const glb = final.model_urls?.glb;
    if (!glb) throw new AppError('Meshy finished but returned no .glb model', 'PROVIDER');
    const dir = await ensureDir(this.locations.dirFor(location.id));
    const modelPath = path.join(dir, 'model.glb');
    await this.download(glb, modelPath, signal);
    let thumbnailPath: string | undefined;
    if (final.thumbnail_url) {
      thumbnailPath = path.join(dir, 'thumbnail.png');
      await this.download(final.thumbnail_url, thumbnailPath, signal).catch(() => (thumbnailPath = undefined));
    }
    location.markReady({ modelPath, thumbnailPath });
    await this.persist(location);
    this.logger.info('Location ready', { locationId: location.id, credits: location.generation?.cost });
  }

  private async download(url: string, file: string, signal: AbortSignal): Promise<void> {
    const res = await fetch(url, { signal });
    if (!res.ok || !res.body) throw new AppError(`Downloading from Meshy failed (HTTP ${res.status})`, 'PROVIDER');
    await writeResponseToFile(res.body, file, signal);
    if (!(await pathExists(file))) throw new AppError('Download from Meshy produced no file', 'PROVIDER');
  }

  private async persist(location: Location): Promise<LocationSnapshot> {
    const snapshot = await this.locations.save(location);
    this.events.emit('location.updated', snapshot);
    return snapshot;
  }
}

