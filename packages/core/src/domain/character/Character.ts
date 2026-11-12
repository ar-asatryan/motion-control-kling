import { randomUUID } from 'node:crypto';
import { ConflictError, type AppError, type SerializedError } from '../../common/errors.js';

/** AI services that can design characters. */
export type ImageProvider = 'meshy' | 'kling';
export type CharacterSource = 'upload' | ImageProvider;
export type CharacterStatus = 'generating' | 'ready' | 'failed';
export type ImageGenerationKind = 'text-to-image' | 'image-to-image';
export type ImageAspectRatio = '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '3:2' | '2:3';
export type ImageResolution = '1k' | '2k';

export interface CharacterGeneration {
  kind: ImageGenerationKind;
  prompt: string;
  /** Kling only (ignored in image-to-image mode). */
  negativePrompt?: string;
  aspectRatio: ImageAspectRatio;
  /** Kling only. */
  resolution?: ImageResolution;
  /** Meshy only. */
  removeBackground: boolean;
  referenceCharacterId?: string;
  /** Provider task id once submitted. */
  taskId?: string;
  /** Pre-`taskId` records (Meshy only). */
  meshyTaskId?: string;
  /** Credits/units the provider charged, when it reports it. */
  cost?: number;
}

/** How a picture of the character came to be. */
export type CharacterImageKind = 'original' | 'upload' | 'adjusted' | 'ai';

/** One picture of the character; the newest few are kept so a change can be undone. */
export interface CharacterImageVersion {
  version: number;
  kind: CharacterImageKind;
  label: string;
  path: string;
  width: number;
  height: number;
  createdAt: number;
}

/** A prompt-driven change of the picture, running (or failed) with Kling or Meshy. */
export interface CharacterEdit {
  provider: ImageProvider;
  prompt: string;
  resolution?: ImageResolution;
  aspectRatio: ImageAspectRatio;
  taskId?: string;
  progress: number;
  cost?: number;
  startedAt: number;
  error?: SerializedError;
}

export interface CharacterSnapshot {
  id: string;
  name: string;
  source: CharacterSource;
  status: CharacterStatus;
  progress: number;
  /** Absolute path of the reference image on disk once ready. */
  imagePath?: string;
  width?: number;
  height?: number;
  generation?: CharacterGeneration;
  error?: SerializedError;
  /** The picture in use (see `versions`). */
  imageVersion?: number;
  versions?: CharacterImageVersion[];
  edit?: CharacterEdit;
  createdAt: number;
  updatedAt: number;
}

/** A reusable appearance reference ("who should be in the video"). */
export class Character {
  private constructor(private state: CharacterSnapshot) {}

  static fromUpload(name: string): Character {
    const now = Date.now();
    return new Character({ id: randomUUID(), name, source: 'upload', status: 'generating', progress: 0, createdAt: now, updatedAt: now });
  }

  static forGeneration(name: string, provider: ImageProvider, generation: CharacterGeneration): Character {
    const now = Date.now();
    return new Character({
      id: randomUUID(),
      name,
      source: provider,
      status: 'generating',
      progress: 0,
      generation: { ...generation },
      createdAt: now,
      updatedAt: now,
    });
  }

  static restore(snapshot: CharacterSnapshot): Character {
    const state = structuredClone(snapshot);
    // Records from before image versions: the current picture becomes version 1.
    if (!state.versions?.length && state.imagePath && state.width && state.height) {
      state.versions = [{ version: 1, kind: 'original', label: 'Original', path: state.imagePath, width: state.width, height: state.height, createdAt: state.createdAt }];
      state.imageVersion = 1;
    }
    state.versions ??= [];
    return new Character(state);
  }

  get id(): string {
    return this.state.id;
  }

  get status(): CharacterStatus {
    return this.state.status;
  }

  get name(): string {
    return this.state.name;
  }

  get imagePath(): string | undefined {
    return this.state.imagePath;
  }

  get source(): CharacterSource {
    return this.state.source;
  }

  get generation(): Readonly<CharacterGeneration> | undefined {
    return this.state.generation;
  }

  /** Provider task id of an in-flight generation, if it was already submitted. */
  get taskId(): string | undefined {
    return this.state.generation?.taskId ?? this.state.generation?.meshyTaskId;
  }

  get isReady(): boolean {
    return this.state.status === 'ready' && Boolean(this.state.imagePath);
  }

  get versions(): readonly CharacterImageVersion[] {
    return this.state.versions ?? [];
  }

  get imageVersion(): number | undefined {
    return this.state.imageVersion;
  }

  get edit(): Readonly<CharacterEdit> | undefined {
    return this.state.edit;
  }

  /** A prompt change is running (not failed). */
  get isEditing(): boolean {
    return Boolean(this.state.edit && !this.state.edit.error);
  }

  /**
   * Makes `image` the character's picture as a new version. Keeps at most
   * `keep` versions (always the original and the new one); returns the
   * versions dropped, whose files the caller removes.
   */
  addImageVersion(image: Omit<CharacterImageVersion, 'version' | 'createdAt'>, keep: number): CharacterImageVersion[] {
    const versions = (this.state.versions ??= []);
    const version = Math.max(0, ...versions.map((v) => v.version)) + 1;
    versions.push({ ...image, version, createdAt: Date.now() });
    const dropped: CharacterImageVersion[] = [];
    while (versions.length > keep) {
      const index = versions.findIndex((v) => v.kind !== 'original' && v.version !== version);
      if (index < 0) break;
      dropped.push(...versions.splice(index, 1));
    }
    this.apply(version);
    return dropped;
  }

  useImageVersion(version: number): void {
    this.apply(version);
  }

  removeImageVersion(version: number): CharacterImageVersion {
    const versions = this.state.versions ?? [];
    const index = versions.findIndex((v) => v.version === version);
    if (index < 0) throw new ConflictError('That picture no longer exists');
    if (version === this.state.imageVersion) throw new ConflictError('This is the picture in use. Switch to another one first.');
    if (versions[index]!.kind === 'original') throw new ConflictError('The original picture is always kept');
    const [removed] = versions.splice(index, 1);
    this.touch();
    return removed!;
  }

  startEdit(edit: Pick<CharacterEdit, 'provider' | 'prompt' | 'resolution' | 'aspectRatio'>): void {
    if (!this.isReady) throw new ConflictError('The character has no picture to change yet');
    if (this.isEditing) throw new ConflictError('A change of this picture is already running');
    this.state.edit = { ...edit, progress: 0, startedAt: Date.now() };
    this.touch();
  }

  recordEditTask(taskId: string): void {
    if (!this.state.edit) return;
    this.state.edit.taskId = taskId;
    this.touch();
  }

  recordEditCost(cost: number): void {
    if (!this.state.edit) return;
    this.state.edit.cost = cost;
    this.touch();
  }

  reportEditProgress(progress: number): void {
    if (!this.state.edit) return;
    this.state.edit.progress = Math.max(this.state.edit.progress, Math.min(99, Math.round(progress)));
    this.touch();
  }

  failEdit(error: AppError): void {
    if (!this.state.edit) return;
    this.state.edit.error = error.toJSON();
    this.touch();
  }

  clearEdit(): void {
    this.state.edit = undefined;
    this.touch();
  }

  rename(name: string): void {
    this.state.name = name;
    this.touch();
  }

  attachTask(taskId: string): void {
    if (!this.state.generation) throw new ConflictError('Character was not created from a generation request');
    this.state.generation.taskId = taskId;
    this.touch();
  }

  recordCost(cost: number): void {
    if (!this.state.generation) return;
    this.state.generation.cost = cost;
    this.touch();
  }

  reportProgress(progress: number): void {
    this.state.progress = Math.max(this.state.progress, Math.min(99, Math.round(progress)));
    this.touch();
  }

  markReady(image: { path: string; width: number; height: number }): void {
    this.state.status = 'ready';
    this.state.progress = 100;
    this.state.imagePath = image.path;
    this.state.width = image.width;
    this.state.height = image.height;
    this.state.error = undefined;
    if (!this.state.versions?.length) {
      this.state.versions = [{ version: 1, kind: 'original', label: 'Original', ...image, createdAt: Date.now() }];
      this.state.imageVersion = 1;
    }
    this.touch();
  }

  markFailed(error: AppError): void {
    this.state.status = 'failed';
    this.state.error = error.toJSON();
    this.touch();
  }

  toSnapshot(): CharacterSnapshot {
    return structuredClone(this.state);
  }

  private apply(version: number): void {
    const v = this.state.versions?.find((x) => x.version === version);
    if (!v) throw new ConflictError('That picture no longer exists');
    this.state.imageVersion = v.version;
    this.state.imagePath = v.path;
    this.state.width = v.width;
    this.state.height = v.height;
    this.touch();
  }

  private touch(): void {
    this.state.updatedAt = Date.now();
  }
}
