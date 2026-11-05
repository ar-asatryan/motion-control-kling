import { randomUUID } from 'node:crypto';
import { ConflictError, type AppError, type SerializedError } from '../../common/errors.js';
import type { MeshyAspectRatio, MeshyImageTaskKind } from '../../providers/meshy/MeshyClient.js';

export type CharacterSource = 'upload' | 'meshy';
export type CharacterStatus = 'generating' | 'ready' | 'failed';

export interface CharacterGeneration {
  kind: MeshyImageTaskKind;
  prompt: string;
  aspectRatio: MeshyAspectRatio;
  removeBackground: boolean;
  referenceCharacterId?: string;
  meshyTaskId?: string;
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

  static forGeneration(name: string, generation: CharacterGeneration): Character {
    const now = Date.now();
    return new Character({
      id: randomUUID(),
      name,
      source: 'meshy',
      status: 'generating',
      progress: 0,
      generation: { ...generation },
      createdAt: now,
      updatedAt: now,
    });
  }

  static restore(snapshot: CharacterSnapshot): Character {
    return new Character(structuredClone(snapshot));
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

  get generation(): Readonly<CharacterGeneration> | undefined {
    return this.state.generation;
  }

  get isReady(): boolean {
    return this.state.status === 'ready' && Boolean(this.state.imagePath);
  }

  rename(name: string): void {
    this.state.name = name;
    this.touch();
  }

  attachMeshyTask(taskId: string): void {
    if (!this.state.generation) throw new ConflictError('Character was not created from a generation request');
    this.state.generation.meshyTaskId = taskId;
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

  private touch(): void {
    this.state.updatedAt = Date.now();
  }
}
