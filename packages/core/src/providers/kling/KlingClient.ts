import { sleep, throwIfAborted } from '../../common/async.js';
import { ProviderError, TimeoutError, ValidationError } from '../../common/errors.js';
import type { Logger } from '../../common/Logger.js';
import type { KlingConfig } from '../../config/AppConfig.js';
import { HttpClient } from '../HttpClient.js';
import {
  DEFAULT_EDIT_MODEL,
  KlingEditModels,
  KlingLimits,
  type KlingContent,
  type KlingDeduction,
  type KlingDeductionPage,
  type KlingEnvelope,
  type KlingImageRequest,
  type KlingImageTask,
  type KlingMotionControlBody,
  type KlingOmniBody,
  type KlingResourcePack,
  type KlingTask,
  type KlingTaskRef,
  type KlingVideoOutput,
  type MotionControlRequest,
  type PersonSwapRequest,
  type VideoEditRequest,
} from './types.js';

export interface WaitForTaskOptions {
  intervalMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onPoll?: (task: KlingTask, elapsedMs: number) => void | Promise<void>;
}

export interface WaitForImageTaskOptions {
  intervalMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onPoll?: (task: KlingImageTask, elapsedMs: number) => void | Promise<void>;
}

/** Client for Kling's Motion Control API (Bearer API-key authentication). */
export class KlingClient extends HttpClient {
  protected readonly provider = 'kling' as const;

  constructor(
    private readonly config: () => KlingConfig,
    logger: Logger,
  ) {
    super(logger.child({ scope: 'kling' }));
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

  /** Kling wraps every response in `{ code, message, data }`; non-zero codes are failures. */
  protected override unwrap(payload: unknown, status: number): unknown {
    const envelope = payload as Partial<KlingEnvelope<unknown>> | undefined;
    if (!envelope || typeof envelope !== 'object' || !('code' in envelope)) {
      throw new ProviderError('kling', 'Unexpected response from Kling API', { status });
    }
    if (envelope.code !== 0) {
      throw new ProviderError('kling', `Kling API error ${envelope.code}: ${envelope.message ?? 'unknown error'}`, {
        status,
        providerCode: envelope.code,
        details: { requestId: envelope.request_id },
      });
    }
    return envelope.data;
  }

  /**
   * Omni 3.0 edit of an existing clip (`@video_1`), as the prompt says, with
   * optional reference images. Finishes through the same `/tasks` endpoint as
   * Motion Control.
   */
  async createVideoEditTask(request: VideoEditRequest, signal?: AbortSignal): Promise<KlingTaskRef> {
    const model = request.model ?? DEFAULT_EDIT_MODEL;
    // 3.0 Omni keeps its configurable path (KLING_OMNI_PATH).
    const endpoint = model === 'kling-3.0-omni' ? this.config().omniPath : KlingEditModels[model].path;
    const ref = await this.request<KlingTaskRef>('POST', endpoint, { body: KlingClient.buildVideoEditBody(request), signal, retries: 0 });
    this.logger.info('Video edit task created', { taskId: ref.id, externalId: ref.external_id, model });
    return ref;
  }

  /** Swaps the person shown in `targetImage` (`@image_2`) for the character (`@image_1`). */
  createPersonSwapTask(request: PersonSwapRequest, signal?: AbortSignal): Promise<KlingTaskRef> {
    return this.createVideoEditTask(KlingClient.personSwapAsEdit(request), signal);
  }

  static buildPersonSwapBody(request: PersonSwapRequest): KlingOmniBody {
    return KlingClient.buildVideoEditBody(KlingClient.personSwapAsEdit(request));
  }

  private static personSwapAsEdit({ characterImage, targetImage, ...rest }: PersonSwapRequest): VideoEditRequest {
    return { ...rest, referenceImages: [characterImage, targetImage] };
  }

  static buildVideoEditBody(request: VideoEditRequest): KlingOmniBody {
    const prompt = request.prompt.trim();
    if (!prompt) throw new ValidationError('Prompt is required');
    if (prompt.length > KlingLimits.prompt.maxLength) throw new ValidationError(`Prompt exceeds ${KlingLimits.prompt.maxLength} characters`);
    const spec = KlingEditModels[request.model ?? DEFAULT_EDIT_MODEL];
    const images = request.referenceImages ?? [];
    if (images.length > spec.maxImages) throw new ValidationError(`${spec.label} accepts at most ${spec.maxImages} images when editing a video`);
    if (!spec.resolutions.includes(request.resolution)) throw new ValidationError(`${spec.label} does not render ${request.resolution}`);
    return {
      contents: [
        { type: 'prompt', text: prompt },
        { type: 'base_video', url: request.videoUrl, id: 'video_1' },
        ...images.map((url, i) => ({ type: 'refer_image' as const, url, id: `image_${i + 1}` })),
      ],
      // Native audio is not wanted when editing; the original soundtrack is restored locally.
      settings: { resolution: request.resolution, audio: spec.audio, ...(spec.audio === 'off' ? { multi_shot: false } : {}) },
      options: {
        ...(request.externalTaskId ? { external_task_id: request.externalTaskId } : {}),
        watermark_info: { enabled: false },
      },
    };
  }

  async createMotionControlTask(request: MotionControlRequest, signal?: AbortSignal): Promise<KlingTaskRef> {
    const body = KlingClient.buildBody(request);
    const ref = await this.request<KlingTaskRef>('POST', this.config().motionControlPath, { body, signal, retries: 0 });
    this.logger.info('Motion control task created', { taskId: ref.id, externalId: ref.external_id });
    return ref;
  }

  /**
   * Every resource pack on the account (any status), from `GET /account/costs`.
   * Kling notes the remaining quantities may lag by up to 12 h; see `getDeductions`.
   */
  async getResourcePacks(signal?: AbortSignal): Promise<KlingResourcePack[]> {
    const data = await this.request<{ resource_pack_subscribe_infos?: KlingResourcePack[] }>('GET', '/account/costs', {
      query: { start_time: 0, end_time: Date.now() },
      signal,
      retries: 1,
    });
    return data?.resource_pack_subscribe_infos ?? [];
  }

  /** Charges made since `since` (epoch ms), newest first; recorded in real time. Max 500. */
  async getDeductions(since: number, signal?: AbortSignal): Promise<KlingDeduction[]> {
    const data = await this.request<KlingDeductionPage>('POST', '/account/billing/package', {
      body: { start_time: since, end_time: Date.now(), limit: 500 },
      signal,
      retries: 1,
    });
    return (data?.result?.detail ?? []).slice().sort((a, b) => Number(b.deduction_time) - Number(a.deduction_time));
  }

  /* ---------- Image generation ---------- */

  async createImageTask(request: KlingImageRequest, signal?: AbortSignal): Promise<string> {
    const prompt = request.prompt.trim();
    if (!prompt) throw new ValidationError('Prompt is required');
    if (prompt.length > KlingLimits.prompt.maxLength) throw new ValidationError(`Prompt exceeds ${KlingLimits.prompt.maxLength} characters`);
    const body = {
      model_name: request.modelName ?? this.config().imageModel,
      prompt,
      // Kling rejects negative prompts in image-to-image mode.
      ...(request.negativePrompt?.trim() && !request.image ? { negative_prompt: request.negativePrompt.trim() } : {}),
      ...(request.image ? { image: request.image, ...(request.imageReference ? { image_reference: request.imageReference } : {}) } : {}),
      aspect_ratio: request.aspectRatio,
      resolution: request.resolution,
      n: 1,
      watermark_info: { enabled: false },
      ...(request.externalTaskId ? { external_task_id: request.externalTaskId } : {}),
    };
    const task = await this.request<KlingImageTask>('POST', this.config().imagePath, { body, signal, retries: 0 });
    this.logger.info('Image task created', { taskId: task.task_id });
    return task.task_id;
  }

  getImageTask(taskId: string, signal?: AbortSignal): Promise<KlingImageTask> {
    return this.request<KlingImageTask>('GET', `${this.config().imagePath}/${encodeURIComponent(taskId)}`, { signal });
  }

  /** Polls an image task until it finishes; resolves with the finished task (first image guaranteed). */
  async waitForImageTask(taskId: string, options: WaitForImageTaskOptions): Promise<KlingImageTask> {
    const started = Date.now();
    for (;;) {
      throwIfAborted(options.signal);
      const task = await this.getImageTask(taskId, options.signal);
      const elapsed = Date.now() - started;
      await options.onPoll?.(task, elapsed);
      if (task.task_status === 'succeed') {
        if (!task.task_result?.images?.[0]?.url) throw new ProviderError('kling', `Kling image task ${taskId} returned no image`);
        return task;
      }
      if (task.task_status === 'failed') {
        throw new ProviderError('kling', `Kling image generation failed: ${task.task_status_msg || 'no reason given'}`, { details: { taskId } });
      }
      if (elapsed > options.timeoutMs) throw new TimeoutError(`Kling image task ${taskId} timed out`, { taskId });
      await sleep(options.intervalMs, options.signal);
    }
  }

  /** Turns Kling's account error codes into something the user can act on. */
  static explainAccountError(error: unknown, what: string): string | undefined {
    if (!(error instanceof ProviderError)) return undefined;
    switch (Number(error.providerCode)) {
      case 1101:
      case 1102:
        return `Your Kling account has no active resource pack for ${what}. Buy one in the Kling developer console (kling.ai → Console → Resource packs).`;
      case 1103:
        return `This Kling API key is not allowed to use ${what}.`;
      case 1301:
        return 'Kling blocked this prompt under its content policy. Rephrase it and try again.';
      case 1302:
      case 1303:
        return 'Kling is at its parallel-task limit for your resource pack. Wait for running tasks to finish, then try again.';
      default:
        return undefined;
    }
  }

  async getTask(taskId: string, signal?: AbortSignal): Promise<KlingTask> {
    const tasks = await this.request<KlingTask[]>('GET', this.config().tasksPath, { query: { task_ids: taskId }, signal });
    const task = tasks?.find((t) => t.id === taskId) ?? tasks?.[0];
    if (!task) throw new ProviderError('kling', `Kling task ${taskId} was not found`, { status: 404 });
    return task;
  }

  /** Looks a task up by our own idempotency key; returns null if Kling has never seen it. */
  async findByExternalId(externalId: string, signal?: AbortSignal): Promise<KlingTask | null> {
    try {
      const tasks = await this.request<KlingTask[]>('GET', this.config().tasksPath, {
        query: { external_task_ids: externalId },
        signal,
      });
      return tasks?.find((t) => t.external_id === externalId) ?? tasks?.[0] ?? null;
    } catch (error) {
      // A client-side/envelope error means "unknown id"; network and 5xx errors must propagate.
      if (error instanceof ProviderError && error.status !== undefined && error.status < 500) return null;
      throw error;
    }
  }

  /** Polls until the task reaches a terminal state. */
  async waitForTask(taskId: string, options: WaitForTaskOptions): Promise<KlingTask> {
    const started = Date.now();
    for (;;) {
      throwIfAborted(options.signal);
      const task = await this.getTask(taskId, options.signal);
      const elapsed = Date.now() - started;
      await options.onPoll?.(task, elapsed);
      if (task.status === 'succeeded') return task;
      if (task.status === 'failed') {
        throw new ProviderError('kling', `Kling generation failed: ${KlingClient.explainFailure(task.message)}`, {
          details: { taskId },
        });
      }
      if (elapsed > options.timeoutMs) {
        throw new TimeoutError(`Kling task ${taskId} did not finish within ${Math.round(options.timeoutMs / 60_000)} min`, {
          taskId,
        });
      }
      await sleep(options.intervalMs, options.signal);
    }
  }

  static videoOutput(task: KlingTask): KlingVideoOutput {
    const output = task.outputs?.find((o): o is KlingVideoOutput => o.type === 'video' && typeof o.url === 'string');
    if (!output) throw new ProviderError('kling', `Kling task ${task.id} succeeded but returned no video`);
    return output;
  }

  static buildBody(request: MotionControlRequest): KlingMotionControlBody {
    const prompt = request.prompt?.trim();
    if (prompt && prompt.length > KlingLimits.prompt.maxLength) {
      throw new ValidationError(`Prompt exceeds ${KlingLimits.prompt.maxLength} characters`);
    }
    const contents: KlingContent[] = [
      ...(prompt ? [{ type: 'prompt' as const, text: prompt }] : []),
      { type: 'image', url: request.image },
      { type: 'video', url: request.videoUrl },
    ];
    return {
      contents,
      settings: {
        character_orientation: request.orientation,
        audio: request.audio,
        resolution: request.resolution,
      },
      options: {
        ...(request.externalTaskId ? { external_task_id: request.externalTaskId } : {}),
        ...(request.callbackUrl ? { callback_url: request.callbackUrl } : {}),
        watermark_info: { enabled: false },
      },
    };
  }

  /** Adds what to change to Kling's terse rejection reasons. */
  static explainFailure(message?: string): string {
    if (!message) return 'no reason given';
    if (/character.*invalid|invalid.*character|no (person|human)|human.*not.*detect/i.test(message)) {
      return `${message} — Kling needs one clearly visible person: head, shoulders and upper body in both the character image and the first frame of the video. Face close-ups and selfies are rejected; use a wider shot.`;
    }
    return message;
  }
}
