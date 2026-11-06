import { sleep, throwIfAborted } from '../../common/async.js';
import { ProviderError, TimeoutError, ValidationError } from '../../common/errors.js';
import type { Logger } from '../../common/Logger.js';
import type { KlingConfig } from '../../config/AppConfig.js';
import { HttpClient } from '../HttpClient.js';
import {
  KlingLimits,
  type KlingContent,
  type KlingEnvelope,
  type KlingMotionControlBody,
  type KlingTask,
  type KlingTaskRef,
  type KlingVideoOutput,
  type MotionControlRequest,
} from './types.js';

export interface WaitForTaskOptions {
  intervalMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onPoll?: (task: KlingTask, elapsedMs: number) => void | Promise<void>;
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

  async createMotionControlTask(request: MotionControlRequest, signal?: AbortSignal): Promise<KlingTaskRef> {
    const body = KlingClient.buildBody(request);
    const ref = await this.request<KlingTaskRef>('POST', this.config().motionControlPath, { body, signal, retries: 0 });
    this.logger.info('Motion control task created', { taskId: ref.id, externalId: ref.external_id });
    return ref;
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
