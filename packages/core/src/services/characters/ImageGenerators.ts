import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mimeTypeFor, removePath } from '../../common/fs.js';
import type { CharacterGeneration, ImageProvider } from '../../domain/character/Character.js';
import type { MediaProcessor } from '../../media/MediaProcessor.js';
import { KlingClient } from '../../providers/kling/KlingClient.js';
import type { MeshyClient } from '../../providers/meshy/MeshyClient.js';

export interface GeneratedImage {
  url: string;
  /** Units/credits charged, when the provider reports it. */
  cost?: number;
}

export interface WaitOptions {
  signal: AbortSignal;
  onProgress: (percent: number) => Promise<void>;
}

/** One AI service that turns a prompt (and optionally a reference image) into a character image. */
export interface ImageGenerator {
  readonly provider: ImageProvider;
  readonly displayName: string;
  readonly isConfigured: boolean;
  /** Submits the task; returns the provider task id. `referenceImage` is a local file path. */
  start(generation: Readonly<CharacterGeneration>, referenceImage: string | undefined, signal: AbortSignal): Promise<string>;
  wait(generation: Readonly<CharacterGeneration>, taskId: string, options: WaitOptions): Promise<GeneratedImage>;
  /** A user-actionable explanation for a provider failure, if there is one. */
  explain(error: unknown): string | undefined;
}

export class MeshyImageGenerator implements ImageGenerator {
  readonly provider = 'meshy' as const;
  readonly displayName = 'Meshy';

  constructor(private readonly meshy: MeshyClient) {}

  get isConfigured(): boolean {
    return this.meshy.isConfigured;
  }

  async start(generation: Readonly<CharacterGeneration>, referenceImage: string | undefined, signal: AbortSignal): Promise<string> {
    const base = { prompt: generation.prompt, aspectRatio: generation.aspectRatio, removeBackground: generation.removeBackground };
    if (!referenceImage) return this.meshy.createTextToImage(base, signal);
    const dataUri = `data:${mimeTypeFor(referenceImage)};base64,${(await readFile(referenceImage)).toString('base64')}`;
    return this.meshy.createImageToImage({ ...base, referenceImageUrls: [dataUri] }, signal);
  }

  async wait(generation: Readonly<CharacterGeneration>, taskId: string, { signal, onProgress }: WaitOptions): Promise<GeneratedImage> {
    let last = -1;
    const task = await this.meshy.waitForImageTask(generation.kind, taskId, {
      intervalMs: 3_000,
      timeoutMs: 10 * 60_000,
      signal,
      onProgress: async (t) => {
        if (t.progress === last) return;
        last = t.progress;
        await onProgress(t.progress);
      },
    });
    return { url: task.image_urls![0]! };
  }

  explain(): string | undefined {
    return undefined;
  }
}

/** Kling reports no percentage; progress is estimated from typical image times (~20–60 s). */
const KLING_TYPICAL_MS = 45_000;

export class KlingImageGenerator implements ImageGenerator {
  readonly provider = 'kling' as const;
  readonly displayName = 'Kling';

  constructor(
    private readonly kling: KlingClient,
    private readonly media: MediaProcessor,
  ) {}

  get isConfigured(): boolean {
    return this.kling.isConfigured;
  }

  async start(generation: Readonly<CharacterGeneration>, referenceImage: string | undefined, signal: AbortSignal): Promise<string> {
    return this.kling.createImageTask(
      {
        prompt: generation.prompt,
        negativePrompt: generation.negativePrompt,
        image: referenceImage ? await this.toBase64Jpeg(referenceImage, signal) : undefined,
        imageReference: referenceImage ? 'subject' : undefined,
        aspectRatio: generation.aspectRatio,
        resolution: generation.resolution ?? '1k',
      },
      signal,
    );
  }

  async wait(_generation: Readonly<CharacterGeneration>, taskId: string, { signal, onProgress }: WaitOptions): Promise<GeneratedImage> {
    const task = await this.kling.waitForImageTask(taskId, {
      intervalMs: 3_000,
      timeoutMs: 10 * 60_000,
      signal,
      onPoll: async (t, elapsed) => {
        const estimate = t.task_status === 'submitted' ? 5 : 10 + 85 * (1 - Math.exp(-elapsed / KLING_TYPICAL_MS));
        await onProgress(estimate);
      },
    });
    const cost = Number(task.final_unit_deduction);
    return { url: task.task_result!.images![0]!.url, cost: Number.isFinite(cost) && cost > 0 ? cost : undefined };
  }

  explain(error: unknown): string | undefined {
    return KlingClient.explainAccountError(error, 'image generation');
  }

  /** Kling wants raw base64 of a JPG/PNG within its size/aspect rules; normalising covers WebP uploads too. */
  private async toBase64Jpeg(file: string, signal: AbortSignal): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vmc-kling-ref-'));
    try {
      const normalized = await this.media.normalizeCharacterImage(file, dir, signal);
      return (await readFile(normalized.path)).toString('base64');
    } finally {
      await removePath(dir);
    }
  }
}
