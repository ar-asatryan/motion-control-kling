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
