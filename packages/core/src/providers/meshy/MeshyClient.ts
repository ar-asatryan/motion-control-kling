import { sleep, throwIfAborted } from '../../common/async.js';
import { ProviderError, TimeoutError } from '../../common/errors.js';
import type { Logger } from '../../common/Logger.js';
import type { MeshyConfig } from '../../config/AppConfig.js';
import { HttpClient } from '../HttpClient.js';

export type MeshyTaskStatus = 'PENDING' | 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';
export type MeshyAspectRatio = '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '3:2' | '2:3';
export type MeshyImageTaskKind = 'text-to-image' | 'image-to-image';

export interface MeshyImageTask {
  id: string;
  status: MeshyTaskStatus;
  progress: number;
  image_urls?: string[];
  task_error?: { message?: string; code?: string } | null;
  created_at?: number;
  finished_at?: number;
}

export interface MeshyBalance {
  balance: number;
  monthly_credits?: number;
  permanent_credits?: number;
  /** Epoch ms when monthly credits reset. */
  monthly_resets_at?: number;
}

export interface TextToImageRequest {
  prompt: string;
  aiModel?: string;
  aspectRatio?: MeshyAspectRatio;
  removeBackground?: boolean;
}

export interface ImageToImageRequest extends TextToImageRequest {
  /** http(s) URLs or data URIs, 1–5 items. */
  referenceImageUrls: string[];
}

/** A Meshy 3D task (Text to 3D, Image to 3D, Multi-Image to 3D). */
export interface Meshy3DTask {
  id: string;
  type?: string;
  status: MeshyTaskStatus;
  progress: number;
  model_urls?: Partial<Record<'glb' | 'fbx' | 'obj' | 'usdz' | 'stl', string>>;
  thumbnail_url?: string;
  task_error?: { message?: string; code?: string } | null;
  consumed_credits?: number;
  preceding_tasks?: number;
}

export type Meshy3DKind = 'text-to-3d' | 'image-to-3d' | 'multi-image-to-3d' | 'retexture';

/** Common options of the 3D endpoints (see docs.meshy.ai/en/api). */
export interface Meshy3DOptions {
  aiModel: 'meshy-7.1' | 'meshy-6' | 'meshy-6-lite';
  /** Guides the texture (photo sources); up to 800 characters. */
  texturePrompt?: string;
}

/** Text to 3D and Image to 3D accept at most this many prompt characters. */
export const MESHY_3D_PROMPT_MAX = 800;

/** Image-to-3D endpoints live under `/v1`, Text to 3D under `/v2`. */
const PATH_3D: Record<Meshy3DKind, string> = {
  'text-to-3d': '/v2/text-to-3d',
  'image-to-3d': '/v1/image-to-3d',
  'multi-image-to-3d': '/v1/multi-image-to-3d',
  retexture: '/v1/retexture',
};

/** Largest model Meshy's Retexture accepts as a data URI. */
export const MESHY_RETEXTURE_MAX_BYTES = 100 * 1024 * 1024;

export interface WaitForImageOptions {
  intervalMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (task: MeshyImageTask) => void | Promise<void>;
}

/** Client for Meshy's image-generation API, used to create character references. */
export class MeshyClient extends HttpClient {
  protected readonly provider = 'meshy' as const;

  constructor(
    private readonly config: () => MeshyConfig,
    logger: Logger,
  ) {
    super(logger.child({ scope: 'meshy' }));
  }

  protected baseUrl(): string {
    return this.config().baseUrl;
  }

  protected apiKey(): string | undefined {
    return this.config().apiKey;
  }

  protected timeoutMs(): number {
    return this.config().requestTimeoutMs;
  }

  async createTextToImage(request: TextToImageRequest, signal?: AbortSignal): Promise<string> {
    const res = await this.request<{ result: string }>('POST', '/v1/text-to-image', {
      signal,
      body: {
        ai_model: request.aiModel ?? this.config().imageModel,
        prompt: request.prompt,
        aspect_ratio: request.aspectRatio ?? '9:16',
        remove_background: request.removeBackground ?? false,
      },
    });
    return MeshyClient.taskId(res);
  }

  async createImageToImage(request: ImageToImageRequest, signal?: AbortSignal): Promise<string> {
    const res = await this.request<{ result: string }>('POST', '/v1/image-to-image', {
      signal,
      body: {
        ai_model: request.aiModel ?? this.config().imageModel,
        prompt: request.prompt,
        reference_image_urls: request.referenceImageUrls.slice(0, 5),
        aspect_ratio: request.aspectRatio ?? '9:16',
        remove_background: request.removeBackground ?? false,
      },
    });
    return MeshyClient.taskId(res);
  }

  /** Text to 3D, step 1: untextured geometry (`mode: preview`). */
  async createTextTo3DPreview(prompt: string, options: Meshy3DOptions, signal?: AbortSignal): Promise<string> {
    const res = await this.request<{ result: string }>('POST', PATH_3D['text-to-3d'], {
      signal,
      body: { mode: 'preview', prompt: prompt.slice(0, MESHY_3D_PROMPT_MAX), ai_model: options.aiModel, should_remesh: false, target_formats: ['glb'] },
    });
    return MeshyClient.taskId(res);
  }

  /** Text to 3D, step 2: textures a succeeded preview (`mode: refine`). */
  async createTextTo3DRefine(previewTaskId: string, options: Meshy3DOptions, signal?: AbortSignal): Promise<string> {
    const res = await this.request<{ result: string }>('POST', PATH_3D['text-to-3d'], {
      signal,
      body: {
        mode: 'refine',
        preview_task_id: previewTaskId,
        enable_pbr: options.aiModel !== 'meshy-6-lite',
        ...(options.texturePrompt ? { texture_prompt: options.texturePrompt.slice(0, MESHY_3D_PROMPT_MAX) } : {}),
        target_formats: ['glb'],
      },
    });
    return MeshyClient.taskId(res);
  }

  /** Image to 3D (one photo) or Multi-Image to 3D (2–4 photos of the same place). Images: URLs or data URIs. */
  async createImageTo3D(images: string[], options: Meshy3DOptions, signal?: AbortSignal): Promise<{ kind: Meshy3DKind; taskId: string }> {
    if (!images.length || images.length > 4) throw new ProviderError('meshy', 'Meshy builds a 3D model from 1 to 4 images');
    const kind: Meshy3DKind = images.length === 1 ? 'image-to-3d' : 'multi-image-to-3d';
    const res = await this.request<{ result: string }>('POST', PATH_3D[kind], {
      signal,
      body: {
        ...(kind === 'image-to-3d' ? { image_url: images[0] } : { image_urls: images }),
        ai_model: options.aiModel,
        should_texture: true,
        enable_pbr: options.aiModel !== 'meshy-6-lite',
        should_remesh: false,
        ...(options.aiModel !== 'meshy-6-lite' ? { image_enhancement: false } : {}),
        ...(options.texturePrompt ? { texture_prompt: options.texturePrompt.slice(0, MESHY_3D_PROMPT_MAX) } : {}),
        target_formats: ['glb'],
      },
    });
    return { kind, taskId: MeshyClient.taskId(res) };
  }

  /**
   * Retexture: new materials and colours on an existing model, keeping its shape
   * (docs.meshy.ai/en/api/retexture). `model` is a URL or an
   * `application/octet-stream` data URI; the style is a prompt and/or a picture.
   */
  async createRetexture(model: string, style: { prompt?: string; image?: string }, signal?: AbortSignal): Promise<string> {
    if (!style.prompt && !style.image) throw new ProviderError('meshy', 'Describe the new look or add a style picture');
    const res = await this.request<{ result: string }>('POST', PATH_3D.retexture, {
      signal,
      body: {
        model_url: model,
        ...(style.prompt ? { text_style_prompt: style.prompt.slice(0, MESHY_3D_PROMPT_MAX) } : {}),
        ...(style.image ? { image_style_url: style.image } : {}),
        ai_model: 'latest',
        enable_original_uv: true,
        enable_pbr: true,
        target_formats: ['glb'],
      },
    });
    return MeshyClient.taskId(res);
  }

  get3DTask(kind: Meshy3DKind, id: string, signal?: AbortSignal): Promise<Meshy3DTask> {
    return this.request<Meshy3DTask>('GET', `${PATH_3D[kind]}/${encodeURIComponent(id)}`, { signal });
  }

  async waitFor3DTask(
    kind: Meshy3DKind,
    id: string,
    options: { intervalMs: number; timeoutMs: number; signal?: AbortSignal; onProgress?: (task: Meshy3DTask) => void | Promise<void> },
  ): Promise<Meshy3DTask> {
    const started = Date.now();
    for (;;) {
      throwIfAborted(options.signal);
      const task = await this.get3DTask(kind, id, options.signal);
      await options.onProgress?.(task);
      if (task.status === 'SUCCEEDED') return task;
      if (task.status === 'FAILED' || task.status === 'CANCELED') {
        throw new ProviderError('meshy', `Meshy 3D generation ${task.status.toLowerCase()}: ${task.task_error?.message || 'no reason given'}`, {
          details: { taskId: id },
        });
      }
      if (Date.now() - started > options.timeoutMs) throw new TimeoutError(`Meshy 3D task ${id} timed out`, { taskId: id });
      await sleep(options.intervalMs, options.signal);
    }
  }

  /** Prepaid API credit balance (`GET /v1/balance`). */
  getBalance(signal?: AbortSignal): Promise<MeshyBalance> {
    return this.request<MeshyBalance>('GET', '/v1/balance', { signal, retries: 1 });
  }

  getImageTask(kind: MeshyImageTaskKind, id: string, signal?: AbortSignal): Promise<MeshyImageTask> {
    return this.request<MeshyImageTask>('GET', `/v1/${kind}/${encodeURIComponent(id)}`, { signal });
  }

  async waitForImageTask(kind: MeshyImageTaskKind, id: string, options: WaitForImageOptions): Promise<MeshyImageTask> {
    const started = Date.now();
    for (;;) {
      throwIfAborted(options.signal);
      const task = await this.getImageTask(kind, id, options.signal);
      await options.onProgress?.(task);
      if (task.status === 'SUCCEEDED') {
        if (!task.image_urls?.length) throw new ProviderError('meshy', `Meshy task ${id} returned no images`);
        return task;
      }
      if (task.status === 'FAILED' || task.status === 'CANCELED') {
        throw new ProviderError('meshy', `Meshy generation ${task.status.toLowerCase()}: ${task.task_error?.message ?? 'no reason given'}`, {
          details: { taskId: id },
        });
      }
      if (Date.now() - started > options.timeoutMs) {
        throw new TimeoutError(`Meshy task ${id} timed out`, { taskId: id });
      }
      await sleep(options.intervalMs, options.signal);
    }
  }

  private static taskId(res: { result?: unknown }): string {
    if (typeof res?.result !== 'string') throw new ProviderError('meshy', 'Meshy did not return a task id');
    return res.result;
  }
}
