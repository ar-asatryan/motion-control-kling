import { readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AppError, ConfigurationError, ConflictError, ValidationError } from '../common/errors.js';
import { ensureDir, extensionFromUrl, mimeTypeFor, removePath, writeResponseToFile } from '../common/fs.js';
import type { Logger } from '../common/Logger.js';
import { Character, type CharacterSnapshot } from '../domain/character/Character.js';
import { isTerminal } from '../domain/job/JobStatus.js';
import type { MediaProcessor } from '../media/MediaProcessor.js';
import type { MeshyClient } from '../providers/meshy/MeshyClient.js';
import type { CharacterRepository, JobRepository } from '../repositories/repositories.js';
import type { AppEventBus } from './events.js';
import type { UploadedFile } from './JobService.js';

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];

export const GenerateCharacterSchema = z.object({
  name: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(3).max(2000),
  referenceCharacterId: z.string().uuid().optional(),
  aspectRatio: z.enum(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']).default('9:16'),
  removeBackground: z.boolean().default(false),
});

export type GenerateCharacterRequest = z.input<typeof GenerateCharacterSchema>;

/**
 * Manages the character library: user uploads and characters designed with
 * Meshy (text-to-image, or image-to-image restyling of an existing character).
 */
export class CharacterService {
  private readonly generations = new Map<string, AbortController>();

  constructor(
    private readonly characters: CharacterRepository,
    private readonly jobs: JobRepository,
    private readonly meshy: MeshyClient,
    private readonly media: MediaProcessor,
    private readonly events: AppEventBus,
    private readonly logger: Logger,
  ) {}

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

  async generate(raw: GenerateCharacterRequest): Promise<CharacterSnapshot> {
    const parsed = GenerateCharacterSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError('Invalid character request', { issues: parsed.error.issues });
    if (!this.meshy.isConfigured) throw new ConfigurationError('Meshy API key is not configured. Add it in Settings.');
    const request = parsed.data;

    if (request.referenceCharacterId && !this.characters.get(request.referenceCharacterId).isReady) {
      throw new ValidationError('The reference character is not ready yet');
    }

    const character = Character.forGeneration(request.name, {
      kind: request.referenceCharacterId ? 'image-to-image' : 'text-to-image',
      prompt: request.prompt,
      aspectRatio: request.aspectRatio,
      removeBackground: request.removeBackground,
      referenceCharacterId: request.referenceCharacterId,
    });
    const snapshot = await this.persist(character);
    this.startGeneration(character);
    return snapshot;
  }

  async rename(id: string, name: string): Promise<CharacterSnapshot> {
    const trimmed = name.trim();
    if (!trimmed) throw new ValidationError('Name cannot be empty');
    const character = this.characters.get(id);
    character.rename(trimmed);
    return this.persist(character);
  }

  async delete(id: string): Promise<void> {
    const activeJobs = this.jobs.referencesCharacter(id).filter((j) => !isTerminal(j.status));
    if (activeJobs.length) throw new ConflictError('This character is used by a job that is still running');
    this.generations.get(id)?.abort();
    await this.characters.delete(id);
    this.events.emit('character.deleted', { id });
  }

  /** Resumes Meshy generations interrupted by a restart. */
  async recover(): Promise<void> {
    for (const snapshot of this.characters.list().filter((c) => c.status === 'generating')) {
      const character = Character.restore(snapshot);
      if (snapshot.source === 'meshy') {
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
        const error = AppError.from(raw);
        this.logger.error('Character generation failed', { characterId: character.id, error: error.message });
        character.markFailed(error);
        await this.persist(character).catch(() => undefined);
      })
      .finally(() => this.generations.delete(character.id));
  }

  private async runGeneration(character: Character, signal: AbortSignal): Promise<void> {
    const generation = character.generation;
    if (!generation) throw new AppError('Missing generation parameters');

    let taskId = generation.meshyTaskId;
    if (!taskId) {
      const base = {
        prompt: generation.prompt,
        aspectRatio: generation.aspectRatio,
        removeBackground: generation.removeBackground,
      };
      if (generation.kind === 'image-to-image' && generation.referenceCharacterId) {
        const reference = this.characters.get(generation.referenceCharacterId);
        if (!reference.imagePath) throw new ValidationError('Reference character has no image');
        const dataUri = `data:${mimeTypeFor(reference.imagePath)};base64,${(await readFile(reference.imagePath)).toString('base64')}`;
        taskId = await this.meshy.createImageToImage({ ...base, referenceImageUrls: [dataUri] }, signal);
      } else {
        taskId = await this.meshy.createTextToImage(base, signal);
      }
      character.attachMeshyTask(taskId);
      await this.persist(character);
    }

    let lastProgress = -1;
    const task = await this.meshy.waitForImageTask(generation.kind, taskId, {
      intervalMs: 3_000,
      timeoutMs: 10 * 60_000,
      signal,
      onProgress: async (t) => {
        if (t.progress === lastProgress) return;
        lastProgress = t.progress;
        character.reportProgress(t.progress);
        await this.persist(character);
      },
    });

    const url = task.image_urls![0]!;
    const destination = path.join(this.characters.dirFor(character.id), `meshy${extensionFromUrl(url, '.png')}`);
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) throw new AppError(`Downloading the Meshy image failed (HTTP ${response.status})`, 'PROVIDER');
    await writeResponseToFile(response.body, destination, signal);
    const info = await this.media.inspectImage(destination, signal);
    character.markReady({ path: destination, width: info.width, height: info.height });
    await this.persist(character);
    this.logger.info('Character generated', { characterId: character.id });
  }

  private async persist(character: Character): Promise<CharacterSnapshot> {
    const snapshot = await this.characters.save(character);
    this.events.emit('character.updated', snapshot);
    return snapshot;
  }
}
