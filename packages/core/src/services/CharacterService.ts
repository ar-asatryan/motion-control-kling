import { rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AppError, ConfigurationError, ConflictError, ValidationError } from '../common/errors.js';
import { ensureDir, extensionFromUrl, removePath, writeResponseToFile } from '../common/fs.js';
import type { Logger } from '../common/Logger.js';
import { Character, type CharacterImageVersion, type CharacterSnapshot, type ImageAspectRatio, type ImageProvider } from '../domain/character/Character.js';
import { isTerminal } from '../domain/job/JobStatus.js';
import type { MediaProcessor } from '../media/MediaProcessor.js';
import type { KlingClient } from '../providers/kling/KlingClient.js';
import type { MeshyClient } from '../providers/meshy/MeshyClient.js';
import type { CharacterRepository, JobRepository } from '../repositories/repositories.js';
import { KlingImageGenerator, MeshyImageGenerator, type ImageGenerator } from './characters/ImageGenerators.js';
import type { AppEventBus } from './events.js';
import type { UploadedFile } from './JobService.js';

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];

export const GenerateCharacterSchema = z.object({
  name: z.string().trim().min(1).max(80),
  /** Which AI designs the character. */
  provider: z.enum(['meshy', 'kling']).default('meshy'),
  prompt: z.string().trim().min(3).max(2500),
  /** Kling text-to-image only: what to keep out of the picture. */
  negativePrompt: z.string().trim().max(2500).optional(),
  referenceCharacterId: z.string().uuid().optional(),
  aspectRatio: z.enum(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']).default('9:16'),
  /** Kling only. */
  resolution: z.enum(['1k', '2k']).default('1k'),
  /** Meshy only. */
  removeBackground: z.boolean().default(false),
  /** Independent takes of the same prompt; each becomes its own character ("Name 1", "Name 2"…). */
  variants: z.number().int().min(1).max(4).default(1),
});

export type GenerateCharacterRequest = z.input<typeof GenerateCharacterSchema>;

/** Change the character's picture by describing the change (image-to-image from the current picture). */
export const ModifyCharacterSchema = z.object({
  provider: z.enum(['meshy', 'kling']).default('kling'),
  prompt: z.string().trim().min(3).max(2500),
  /** Kling only. */
  resolution: z.enum(['1k', '2k']).default('1k'),
});

export type ModifyCharacterRequest = z.input<typeof ModifyCharacterSchema>;

/** Pictures kept per character (the original always stays). */
export const MAX_CHARACTER_VERSIONS = 10;

const ASPECTS: Array<[ImageAspectRatio, number]> = [
  ['1:1', 1],
  ['16:9', 16 / 9],
  ['9:16', 9 / 16],
  ['4:3', 4 / 3],
  ['3:4', 3 / 4],
  ['3:2', 3 / 2],
  ['2:3', 2 / 3],
];

/** The supported aspect ratio closest to a picture's shape. */
function closestAspect(width = 9, height = 16): ImageAspectRatio {
  const ratio = width / height;
  return ASPECTS.reduce((best, a) => (Math.abs(Math.log(a[1] / ratio)) < Math.abs(Math.log(best[1] / ratio)) ? a : best))[0];
}

/**
 * Manages the character library: user uploads and characters designed with
 * AI — Meshy or Kling — from a prompt (text-to-image) or by restyling an
 * existing character (image-to-image).
 */
export class CharacterService {
  private readonly generations = new Map<string, AbortController>();
  private readonly generators: Record<ImageProvider, ImageGenerator>;

  constructor(
    private readonly characters: CharacterRepository,
    private readonly jobs: JobRepository,
    meshy: MeshyClient,
    kling: KlingClient,
    private readonly media: MediaProcessor,
    private readonly events: AppEventBus,
    private readonly logger: Logger,
  ) {
    this.generators = { meshy: new MeshyImageGenerator(meshy), kling: new KlingImageGenerator(kling, media) };
  }

  list(): CharacterSnapshot[] {
    return this.characters.list();
  }

  get(id: string): CharacterSnapshot {
    return this.characters.get(id).toSnapshot();
  }

  imagePath(id: string): string {
    const character = this.characters.get(id);
    if (!character.imagePath) throw new ConflictError('Character image is not available yet');
    return character.imagePath;
  }

  async createFromUpload(name: string, file: UploadedFile): Promise<CharacterSnapshot> {
    const ext = path.extname(file.originalName).toLowerCase();
    if (!IMAGE_EXTENSIONS.includes(ext)) {
      throw new ValidationError(`Unsupported image type "${ext}". Use JPG, PNG or WebP.`);
    }
    const character = Character.fromUpload(name.trim() || path.parse(file.originalName).name);
    const dir = await ensureDir(this.characters.dirFor(character.id));
    const destination = path.join(dir, `original${ext}`);
    try {
      await rename(file.tempPath, destination);
      const info = await this.media.inspectImage(destination);
      character.markReady({ path: destination, width: info.width, height: info.height });
    } catch (error) {
      await removePath(dir);
      throw error instanceof AppError ? error : new ValidationError('Could not read the uploaded image');
    }
    return this.persist(character);
  }

  /** Starts one generation per requested variant; returns the new (still generating) characters. */
  async generate(raw: GenerateCharacterRequest): Promise<CharacterSnapshot[]> {
    const parsed = GenerateCharacterSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError('Invalid character request', { issues: parsed.error.issues });
    const request = parsed.data;
    const generator = this.generators[request.provider];
    if (!generator.isConfigured) throw new ConfigurationError(`${generator.displayName} API key is not configured. Add it in Settings.`);

    if (request.referenceCharacterId && !this.characters.get(request.referenceCharacterId).isReady) {
      throw new ValidationError('The reference character is not ready yet');
    }

    const created: CharacterSnapshot[] = [];
    for (let i = 1; i <= request.variants; i++) {
      const name = request.variants > 1 ? `${request.name} ${i}` : request.name;
      const character = Character.forGeneration(name, request.provider, {
        kind: request.referenceCharacterId ? 'image-to-image' : 'text-to-image',
        prompt: request.prompt,
        negativePrompt: request.provider === 'kling' ? request.negativePrompt || undefined : undefined,
        aspectRatio: request.aspectRatio,
        resolution: request.provider === 'kling' ? request.resolution : undefined,
        removeBackground: request.provider === 'meshy' && request.removeBackground,
        referenceCharacterId: request.referenceCharacterId,
      });
      created.push(await this.persist(character));
      this.startGeneration(character);
    }
    return created;
  }

  async rename(id: string, name: string): Promise<CharacterSnapshot> {
    const trimmed = name.trim();
    if (!trimmed) throw new ValidationError('Name cannot be empty');
    const character = this.characters.get(id);
    character.rename(trimmed);
    return this.persist(character);
  }

  imageVersionPath(id: string, version: number): string {
    const v = this.characters.get(id).versions.find((x) => x.version === version);
    if (!v) throw new ConflictError('That picture no longer exists');
    return v.path;
  }

  /** Makes an uploaded (or locally adjusted) picture the character's new picture; older ones stay as versions. */
  async replaceImage(id: string, file: UploadedFile, options: { kind?: 'upload' | 'adjusted'; label?: string } = {}): Promise<CharacterSnapshot> {
    const character = this.characters.get(id);
    this.requireEditable(character);
    const ext = path.extname(file.originalName).toLowerCase();
    if (!IMAGE_EXTENSIONS.includes(ext)) throw new ValidationError(`Unsupported image type "${ext}". Use JPG, PNG or WebP.`);
    const kind = options.kind === 'adjusted' ? 'adjusted' : 'upload';
    const destination = this.versionFile(character, ext);
    await ensureDir(path.dirname(destination));
    await rename(file.tempPath, destination);
    let info: { width: number; height: number };
    try {
      info = await this.media.inspectImage(destination);
    } catch {
      await removePath(destination);
      throw new ValidationError('Could not read the image');
    }
    const label = (options.label?.trim() || (kind === 'adjusted' ? 'Adjusted' : `New picture: ${file.originalName}`)).slice(0, 120);
    const dropped = character.addImageVersion({ kind, label, path: destination, width: info.width, height: info.height }, MAX_CHARACTER_VERSIONS);
    const snapshot = await this.persist(character);
    await this.removeVersionFiles(character, dropped);
    return snapshot;
  }

  /** Starts changing the picture as the prompt says, with Kling or Meshy; the result becomes a new version. */
  async modify(id: string, raw: ModifyCharacterRequest): Promise<CharacterSnapshot> {
    const parsed = ModifyCharacterSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError('Describe the change in a few words', { issues: parsed.error.issues });
    const request = parsed.data;
    const generator = this.generators[request.provider];
    if (!generator.isConfigured) throw new ConfigurationError(`${generator.displayName} API key is not configured. Add it in Settings.`);
    const character = this.characters.get(id);
    this.requireEditable(character);
    const current = character.toSnapshot();
    character.startEdit({
      provider: request.provider,
      prompt: request.prompt,
      resolution: request.provider === 'kling' ? request.resolution : undefined,
      aspectRatio: closestAspect(current.width, current.height),
    });
    const snapshot = await this.persist(character);
    this.startEdit(character);
    return snapshot;
  }

  /** Stops a running change, or dismisses a failed one. */
  async cancelEdit(id: string): Promise<CharacterSnapshot> {
    this.generations.get(`edit:${id}`)?.abort();
    const character = this.characters.get(id);
    character.clearEdit();
    return this.persist(character);
  }

  async useVersion(id: string, version: number): Promise<CharacterSnapshot> {
    const character = this.characters.get(id);
    if (character.isEditing) throw new ConflictError('Wait for the picture change to finish');
    character.useImageVersion(version);
    return this.persist(character);
  }

  async deleteVersion(id: string, version: number): Promise<CharacterSnapshot> {
    const character = this.characters.get(id);
    const removed = character.removeImageVersion(version);
    const snapshot = await this.persist(character);
    await this.removeVersionFiles(character, [removed]);
    return snapshot;
  }

  async delete(id: string): Promise<void> {
    const activeJobs = this.jobs.referencesCharacter(id).filter((j) => !isTerminal(j.status));
    if (activeJobs.length) throw new ConflictError('This character is used by a job that is still running');
    this.generations.get(id)?.abort();
    this.generations.get(`edit:${id}`)?.abort();
    await this.characters.delete(id);
    this.events.emit('character.deleted', { id });
  }

  /** Resumes AI generations interrupted by a restart (already-submitted tasks are polled, not resubmitted). */
  async recover(): Promise<void> {
    for (const snapshot of this.characters.list().filter((c) => c.edit && !c.edit.error)) {
      this.startEdit(Character.restore(snapshot));
    }
    for (const snapshot of this.characters.list().filter((c) => c.status === 'generating')) {
      const character = Character.restore(snapshot);
      if (snapshot.source !== 'upload') {
        this.startGeneration(character);
      } else {
        character.markFailed(new AppError('Upload was interrupted'));
        await this.persist(character);
      }
    }
  }

  shutdown(): void {
    for (const controller of this.generations.values()) controller.abort();
  }

  private startGeneration(character: Character): void {
    const controller = new AbortController();
    this.generations.set(character.id, controller);
    void this.runGeneration(character, controller.signal)
      .catch(async (raw: unknown) => {
        if (controller.signal.aborted) return;
        const generator = this.generators[character.source === 'kling' ? 'kling' : 'meshy'];
        const explained = generator.explain(raw);
        const error = explained ? new AppError(explained, 'PROVIDER', undefined, { cause: raw }) : AppError.from(raw);
        this.logger.error('Character generation failed', { characterId: character.id, error: error.message });
        character.markFailed(error);
        await this.persist(character).catch(() => undefined);
      })
      .finally(() => this.generations.delete(character.id));
  }

  private async runGeneration(character: Character, signal: AbortSignal): Promise<void> {
    const generation = character.generation;
    if (!generation) throw new AppError('Missing generation parameters');
    const generator = this.generators[character.source === 'kling' ? 'kling' : 'meshy'];

    let taskId = character.taskId;
    if (!taskId) {
      let reference: string | undefined;
      if (generation.kind === 'image-to-image' && generation.referenceCharacterId) {
        reference = this.characters.get(generation.referenceCharacterId).imagePath;
        if (!reference) throw new ValidationError('Reference character has no image');
      }
      taskId = await generator.start(generation, reference, signal);
      character.attachTask(taskId);
      await this.persist(character);
    }

    const image = await generator.wait(generation, taskId, {
      signal,
      onProgress: async (percent) => {
        const before = character.toSnapshot().progress;
        character.reportProgress(percent);
        if (character.toSnapshot().progress !== before) await this.persist(character);
      },
    });

    const destination = path.join(this.characters.dirFor(character.id), `${generator.provider}${extensionFromUrl(image.url, '.png')}`);
    const response = await fetch(image.url, { signal });
    if (!response.ok || !response.body) {
      throw new AppError(`Downloading the ${generator.displayName} image failed (HTTP ${response.status})`, 'PROVIDER');
    }
    await ensureDir(path.dirname(destination));
    await writeResponseToFile(response.body, destination, signal);
    const info = await this.media.inspectImage(destination, signal);
    if (image.cost !== undefined) character.recordCost(image.cost);
    character.markReady({ path: destination, width: info.width, height: info.height });
    await this.persist(character);
    this.logger.info('Character generated', { characterId: character.id, provider: generator.provider });
  }

  private requireEditable(character: Character): void {
    if (!character.isReady) throw new ConflictError('The character has no picture yet');
    if (character.isEditing) throw new ConflictError('A change of this picture is already running');
  }

  private versionFile(character: Character, ext: string): string {
    const next = Math.max(0, ...character.versions.map((v) => v.version)) + 1;
    return path.join(this.characters.dirFor(character.id), 'versions', `v${next}-${Date.now()}${ext}`);
  }

  /** Deletes the files of dropped versions, unless another version still points at the same file. */
  private async removeVersionFiles(character: Character, dropped: CharacterImageVersion[]): Promise<void> {
    const inUse = new Set(character.versions.map((v) => v.path));
    for (const v of dropped) if (!inUse.has(v.path)) await removePath(v.path).catch(() => undefined);
  }

  private startEdit(character: Character): void {
    const key = `edit:${character.id}`;
    const controller = new AbortController();
    this.generations.set(key, controller);
    void this.runEdit(character.id, controller.signal)
      .catch(async (raw: unknown) => {
        if (controller.signal.aborted) return;
        const current = this.characters.find(character.id);
        if (!current?.edit) return;
        const generator = this.generators[current.edit.provider];
        const explained = generator.explain(raw);
        const error = explained ? new AppError(explained, 'PROVIDER', undefined, { cause: raw }) : AppError.from(raw);
        this.logger.error('Character picture change failed', { characterId: character.id, error: error.message });
        current.failEdit(error);
        await this.persist(current).catch(() => undefined);
      })
      .finally(() => {
        if (this.generations.get(key) === controller) this.generations.delete(key);
      });
  }

  private async runEdit(id: string, signal: AbortSignal): Promise<void> {
    // Re-read the stored character at each step: the user may rename it or switch pictures meanwhile.
    const fresh = (): Character => {
      if (signal.aborted) throw new AppError('Cancelled');
      const c = this.characters.find(id);
      if (!c?.edit) throw new AppError('Cancelled');
      return c;
    };
    let character = fresh();
    const edit = character.edit!;
    const generator = this.generators[edit.provider];
    const generation = {
      kind: 'image-to-image' as const,
      prompt: edit.prompt,
      aspectRatio: edit.aspectRatio,
      resolution: edit.resolution,
      removeBackground: false,
    };

    let taskId = edit.taskId;
    if (!taskId) {
      const source = character.imagePath;
      if (!source) throw new ValidationError('The character has no picture to change');
      taskId = await generator.start(generation, source, signal);
      character = fresh();
      character.recordEditTask(taskId);
      await this.persist(character);
    }

    const image = await generator.wait(generation, taskId, {
      signal,
      onProgress: async (percent) => {
        const c = fresh();
        const before = c.edit?.progress;
        c.reportEditProgress(percent);
        if (c.edit?.progress !== before) await this.persist(c);
      },
    });

    character = fresh();
    const destination = this.versionFile(character, extensionFromUrl(image.url, '.png'));
    const response = await fetch(image.url, { signal });
    if (!response.ok || !response.body) {
      throw new AppError(`Downloading the ${generator.displayName} image failed (HTTP ${response.status})`, 'PROVIDER');
    }
    await ensureDir(path.dirname(destination));
    await writeResponseToFile(response.body, destination, signal);
    const info = await this.media.inspectImage(destination, signal);

    character = fresh();
    const label = `${generator.displayName}: ${edit.prompt}`.slice(0, 120);
    const dropped = character.addImageVersion({ kind: 'ai', label, path: destination, width: info.width, height: info.height }, MAX_CHARACTER_VERSIONS);
    if (image.cost !== undefined) character.recordEditCost(image.cost);
    character.clearEdit();
    await this.persist(character);
    await this.removeVersionFiles(character, dropped);
    this.logger.info('Character picture changed', { characterId: id, provider: generator.provider });
  }

  private async persist(character: Character): Promise<CharacterSnapshot> {
    const snapshot = await this.characters.save(character);
    this.events.emit('character.updated', snapshot);
    return snapshot;
  }
}
