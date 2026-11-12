import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { anySignal, sleep } from '../common/async.js';
import { ConfigurationError, ProviderError, ValidationError } from '../common/errors.js';
import { extensionFromUrl, mimeTypeFor, pathExists, writeResponseToFile } from '../common/fs.js';
import type { PipelineConfig } from '../config/AppConfig.js';
import type { Job } from '../domain/job/Job.js';
import type { JobLocation } from '../domain/job/types.js';
import { MediaProcessor } from '../media/MediaProcessor.js';
import { KlingClient } from '../providers/kling/KlingClient.js';
import type { MeshyAspectRatio, MeshyClient } from '../providers/meshy/MeshyClient.js';
import type { CharacterRepository } from '../repositories/repositories.js';
import type { AssetStorage } from '../storage/AssetStorage.js';
import type { AssetStorageRouter } from '../storage/AssetStorageRouter.js';
import { KlingLimits } from '../providers/kling/types.js';
import { LocationPrompt } from './locationPrompts.js';
import { PipelineStep, type StepContext } from './PipelineStep.js';

/** Presigned URLs must stay valid long enough for Kling to fetch them. */
const URL_SAFETY_MARGIN_MS = 30 * 60_000;

/** 1. Resolve the character and conform its image to Kling's appearance-image rules. */
export class PrepareCharacterStep extends PipelineStep {
  readonly stage = 'preparing_character' as const;
  override readonly usesEncoder = true;

  constructor(
    private readonly characters: CharacterRepository,
    private readonly media: MediaProcessor,
  ) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const file = job.artifacts.characterImagePath;
    return Boolean(file && (await pathExists(file)));
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const character = this.characters.get(job.input.characterId);
    if (!character.isReady || !character.imagePath) {
      throw new ValidationError(`Character "${character.name}" is not ready yet (status: ${character.status})`);
    }
    const normalized = await this.media.normalizeCharacterImage(character.imagePath, workspace.workDir, signal);
    normalized.adjustments.forEach((a) => job.log('info', `Character image: ${a}`));
    job.setArtifacts({ characterImagePath: normalized.path });
    job.reportProgress(1);
    await checkpoint();
  }
}

/** 2. Validate the motion reference video and conform it to Kling's limits. */
export class PrepareVideoStep extends PipelineStep {
  readonly stage = 'preparing_video' as const;
  override readonly usesEncoder = true;

  constructor(private readonly media: MediaProcessor) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const { motionVideoPath, motionVideoUrl } = job.artifacts;
    if (job.input.video.kind === 'url' && motionVideoUrl && !motionVideoPath) return true;
    return Boolean(motionVideoPath && (await pathExists(motionVideoPath)));
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const source = job.input.video;
    let localSource: string;

    if (source.kind === 'url') {
      job.reportProgress(0.1, 'Inspecting remote video');
      await checkpoint();
      const info = await this.media.inspectVideo(source.url, signal);
      MediaProcessor.assertVideoUsable(info);
      job.setArtifacts({ sourceVideoInfo: info });
      if (MediaProcessor.isVideoCompliant(info, job.input.orientation)) {
        job.log('info', 'Remote video already meets Kling requirements — passing URL through');
        job.setArtifacts({ motionVideoUrl: source.url, motionVideoInfo: info });
        job.reportProgress(1);
        await checkpoint();
        return;
      }
      job.reportProgress(0.3, 'Downloading remote video for conversion');
      await checkpoint();
      localSource = path.join(workspace.inputsDir, `source${extensionFromUrl(source.url, '.mp4')}`);
      const res = await fetch(source.url, { signal });
      if (!res.ok || !res.body) throw new ValidationError(`Could not download the video URL (HTTP ${res.status})`);
      await writeResponseToFile(res.body, localSource, signal);
    } else {
      localSource = source.path;
      job.setArtifacts({ sourceVideoInfo: await this.media.inspectVideo(localSource, signal) });
    }

    job.reportProgress(0.5, 'Conforming video to Kling limits');
    await checkpoint();
    const normalized = await this.media.normalizeVideo(localSource, workspace.workDir, job.input.orientation, signal);
    normalized.adjustments.forEach((a) => job.log('info', `Motion video: ${a}`));
    job.setArtifacts({ motionVideoPath: normalized.path, motionVideoInfo: normalized.info });
    job.reportProgress(1);
    await checkpoint();
  }
}

/** Meshy's supported output ratios, used to match the video frame as closely as possible. */
const MESHY_RATIOS: Array<[MeshyAspectRatio, number]> = [
  ['9:16', 9 / 16], ['2:3', 2 / 3], ['3:4', 3 / 4], ['1:1', 1], ['4:3', 4 / 3], ['3:2', 3 / 2], ['16:9', 16 / 9],
];

/**
 * 3. Keep the video's background: Kling preserves the scene of its reference
 * image, so re-render the video's opening frame with the character in place of
 * the performer (Meshy image-to-image) and use that as the reference.
 * Skipped when the job keeps the character photo's background.
 */
export class ComposeSceneStep extends PipelineStep {
  readonly stage = 'composing_scene' as const;

  constructor(
    private readonly meshy: MeshyClient,
    private readonly media: MediaProcessor,
  ) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const background = job.input.background ?? 'character';
    if (background !== 'video' && background !== 'location') return true;
    const scene = job.artifacts.sceneImagePath;
    return Boolean(scene && (await pathExists(scene)));
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const location = job.input.background === 'location' ? job.input.location : undefined;
    if (job.input.background === 'location' && !location?.views.length) throw new ValidationError('This job has no 3D location view to use');
    if (!this.meshy.isConfigured) {
      throw new ConfigurationError(location
        ? 'Placing the character into a 3D location uses Meshy. Add a Meshy API key in Settings.'
        : 'Keeping the video’s background uses Meshy to place the character into the scene. Add a Meshy API key in Settings, or set Background to “Character photo”.');
    }
    const a = job.artifacts;
    if (!a.characterImagePath) throw new ValidationError('No prepared character image');

    let frame = a.firstFramePath;
    if (!frame || !(await pathExists(frame))) {
      const video = a.motionVideoPath ?? a.motionVideoUrl;
      if (!video) throw new ValidationError('No prepared motion video');
      job.reportProgress(0.05, 'Capturing the video’s first frame');
      await checkpoint();
      frame = await this.media.extractFirstFrame(video, path.join(workspace.workDir, 'first-frame.jpg'), signal);
      job.setArtifacts({ firstFramePath: frame });
    }

    let taskId = a.sceneTaskId;
    if (!taskId) {
      const { width, height } = await this.media.inspectImage(frame, signal);
      const references = location
        ? [await toDataUri(a.characterImagePath), await toDataUri(location.views[0]!.path), await toDataUri(frame)]
        : [await toDataUri(a.characterImagePath), await toDataUri(frame)];
      taskId = await this.meshy.createImageToImage(
        {
          prompt: location ? LocationPrompt.forScene(location, job.input.prompt) : ComposeSceneStep.prompt(job.input.prompt),
          referenceImageUrls: references,
          aspectRatio: ComposeSceneStep.closestRatio(width / height),
        },
        signal,
      );
      job.setArtifacts({ sceneTaskId: taskId });
      job.log('info', location
        ? `Meshy scene task ${taskId} started (placing the character into the 3D location “${location.name}”, view “${location.views[0]!.name}”)`
        : `Meshy scene task ${taskId} started (placing the character into the video's first frame)`);
    }
    job.reportProgress(0.15, location ? `Placing the character into “${location.name}”` : 'Placing the character into the video’s scene');
    await checkpoint();

    const task = await this.meshy.waitForImageTask('image-to-image', taskId, {
      intervalMs: 3_000,
      timeoutMs: 10 * 60_000,
      signal,
      onProgress: async (t) => {
        job.reportProgress(0.15 + 0.75 * (Math.min(100, t.progress ?? 0) / 100));
        await checkpoint({ throttle: true });
      },
    });

    const raw = path.join(workspace.workDir, 'scene-raw.png');
    const res = await fetch(task.image_urls![0]!, { signal });
    if (!res.ok || !res.body) throw new ProviderError('meshy', `Could not download the composed scene (HTTP ${res.status})`);
    await writeResponseToFile(res.body, raw, signal);
    const normalized = await this.media.normalizeCharacterImage(raw, workspace.workDir, signal, 'scene.jpg');
    job.setArtifacts({ sceneImagePath: normalized.path, sceneTaskId: undefined });
    job.log('info', location ? `Character placed into “${location.name}”; Kling will keep this location` : 'Character placed into the video’s scene; Kling will keep this background');
    job.reportProgress(1);
    await checkpoint();
  }

  static prompt(userPrompt?: string): string {
    const lines = [
      'Image 1 shows a character. Image 2 is the first frame of a video.',
      'Recreate image 2 exactly, but replace the main person in it with the character from image 1.',
      'Keep everything else from image 2 unchanged: the background and surroundings, camera angle, framing and zoom, lighting and colours, and the person’s pose, position, size and facial expression.',
      'The character keeps their own identity from image 1: face, hair, skin tone, body shape and clothing.',
      'Photorealistic and seamlessly lit to match image 2. One main person, no text, no borders.',
    ];
    if (userPrompt?.trim()) lines.push(`Additional details: ${userPrompt.trim()}`);
    return lines.join(' ');
  }

  static closestRatio(ratio: number): MeshyAspectRatio {
    let best = MESHY_RATIOS[0]!;
    for (const candidate of MESHY_RATIOS) {
      if (Math.abs(Math.log(candidate[1] / ratio)) < Math.abs(Math.log(best[1] / ratio))) best = candidate;
    }
    return best[0];
  }
}

async function toDataUri(file: string): Promise<string> {
  return `data:${mimeTypeFor(file)};base64,${(await readFile(file)).toString('base64')}`;
}

/** The image Kling animates: the composed scene when the video's background is kept, else the character. */
export function referenceImagePath(job: Job): string | undefined {
  return job.artifacts.sceneImagePath ?? job.artifacts.characterImagePath;
}

/** 4. Publish local media at URLs Kling can fetch. */
export class UploadAssetsStep extends PipelineStep {
  readonly stage = 'uploading_assets' as const;

  constructor(private readonly storage: AssetStorageRouter) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const a = job.artifacts;
    // Once Kling accepted the task it already has the media; never re-publish.
    if (a.klingTaskId) return true;
    return Boolean(a.characterImageRef && this.isImageRefUsable(a.characterImageRef) && a.motionVideoUrl && this.isVideoUrlUsable(a.motionVideoUrl, a.motionVideoUrlExpiresAt));
  }

  async execute({ job, signal, checkpoint }: StepContext): Promise<void> {
    const a = job.artifacts;
    const prefix = `${job.id}/a${job.attempt}`;
    const remoteKeys = [...(a.remoteKeys ?? [])];

    if (!a.motionVideoUrl || !this.isVideoUrlUsable(a.motionVideoUrl, a.motionVideoUrlExpiresAt)) {
      if (!a.motionVideoPath) throw new ValidationError('No prepared motion video to upload');
      job.reportProgress(0.1, 'Uploading motion video');
      await checkpoint();
      const asset = await this.storage.upload(a.motionVideoPath, `${prefix}/${path.basename(a.motionVideoPath)}`, mimeTypeFor(a.motionVideoPath), signal);
      remoteKeys.push(asset.key);
      job.setArtifacts({ motionVideoUrl: asset.url, motionVideoUrlExpiresAt: asset.expiresAt, remoteKeys });
    }

    const reference = referenceImagePath(job);
    if (!reference) throw new ValidationError('No prepared character image');
    if (this.storage.hostsImages) {
      job.reportProgress(0.7, 'Uploading character image');
      await checkpoint();
      const asset = await this.storage.upload(reference, `${prefix}/${path.basename(reference)}`, 'image/jpeg', signal);
      remoteKeys.push(asset.key);
      job.setArtifacts({ characterImageRef: asset.url, remoteKeys });
    } else {
      job.log('info', 'Character image will be sent inline (base64)');
      job.setArtifacts({ characterImageRef: 'base64' });
    }
    job.reportProgress(1);
    await checkpoint();
  }

  private isVideoUrlUsable(url: string, expiresAt?: number): boolean {
    return !UploadAssetsStep.isExpiring(expiresAt) && this.storage.isUrlUsable(url);
  }

  private isImageRefUsable(ref: string): boolean {
    return ref === 'base64' || this.storage.isUrlUsable(ref);
  }

  private static isExpiring(expiresAt?: number): boolean {
    return expiresAt !== undefined && expiresAt - Date.now() < URL_SAFETY_MARGIN_MS;
  }
}

/** 5. Create the Kling Motion Control task (idempotent via external task id). */
export class SubmitTaskStep extends PipelineStep {
  readonly stage = 'submitting' as const;

  constructor(private readonly kling: KlingClient) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    return Boolean(job.artifacts.klingTaskId);
  }

  async execute({ job, signal, checkpoint, logger }: StepContext): Promise<void> {
    const externalId = job.externalTaskId;

    // If a previous run crashed after Kling accepted the task, adopt it instead of paying twice.
    const existing = await this.kling.findByExternalId(externalId, signal);
    if (existing && existing.status !== 'failed') {
      logger.info('Adopting existing Kling task', { taskId: existing.id });
      job.log('info', `Resumed existing Kling task ${existing.id}`);
      job.setArtifacts({ klingTaskId: existing.id, klingExternalId: externalId });
      await checkpoint();
      return;
    }

    const { characterImageRef, motionVideoUrl } = job.artifacts;
    const reference = referenceImagePath(job);
    if (!characterImageRef || !motionVideoUrl || !reference) throw new ValidationError('Assets are not uploaded');
    const image = characterImageRef === 'base64' ? (await readFile(reference)).toString('base64') : characterImageRef;

    const task = await whenKlingHasRoom({ job, signal, checkpoint }, () => this.kling.createMotionControlTask(
      {
        image,
        videoUrl: motionVideoUrl,
        prompt: motionPrompt(job),
        orientation: job.input.orientation,
        resolution: job.input.resolution,
        audio: job.input.audio,
        externalTaskId: externalId,
      },
      signal,
    ));
    job.log('info', `Kling task ${task.id} submitted`);
    job.setArtifacts({ klingTaskId: task.id, klingExternalId: externalId });
    job.reportProgress(1);
    await checkpoint();
  }
}

/**
 * Motion Control prompt: the goal first (the character replaces the performer
 * and keeps every move), then the user's details, then the keep-the-location-still
 * line for jobs set in a 3D location.
 */
export const MotionPrompt = {
  goal: 'The character from the reference image replaces the performer and copies their movements, gestures, timing and facial expressions exactly, keeping the character’s own face, hair and body throughout.',

  build(userPrompt?: string, location?: JobLocation): string {
    const details = userPrompt?.trim();
    return [MotionPrompt.goal, details ? `Details: ${details}` : undefined, location ? LocationPrompt.forMotion(location) : undefined]
      .filter(Boolean)
      .join(' ')
      .slice(0, KlingLimits.prompt.maxLength);
  },

  /** Room for the user's words after the goal (and a location line of typical length). */
  maxUserLength: KlingLimits.prompt.maxLength - 600,
};

function motionPrompt(job: Job): string | undefined {
  const location = job.input.background === 'location' ? job.input.location : undefined;
  return MotionPrompt.build(job.input.prompt, location);
}

/** 6. Wait for Kling to render the video. */
export class AwaitGenerationStep extends PipelineStep {
  readonly stage = 'generating' as const;

  constructor(
    private readonly kling: KlingClient,
    private readonly config: () => PipelineConfig,
  ) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    return Boolean(job.artifacts.resultUrl);
  }

  async execute({ job, signal, checkpoint }: StepContext): Promise<void> {
    const taskId = job.artifacts.klingTaskId;
    if (!taskId) throw new ValidationError('No Kling task to wait for');
    const duration = job.artifacts.motionVideoInfo?.durationSec ?? 10;
    // Typical render time grows with clip length; used only to shape the progress curve.
    const expectedMs = (90 + duration * 25) * 1_000;
    const { pollIntervalMs, generationTimeoutMs } = this.config();

    const task = await this.kling.waitForTask(taskId, {
      intervalMs: pollIntervalMs,
      timeoutMs: generationTimeoutMs,
      signal,
      onPoll: async (t, elapsed) => {
        const fraction = 1 - Math.exp(-elapsed / expectedMs);
        job.reportProgress(Math.min(0.97, fraction), `Kling ${t.status} · ${formatElapsed(elapsed)}`);
        await checkpoint({ throttle: true });
      },
    });

    const output = KlingClient.videoOutput(task);
    job.setArtifacts({ resultUrl: output.url });
    job.log('info', `Kling finished${output.duration ? ` (${output.duration}s of video)` : ''}`);
    job.reportProgress(1);
    await checkpoint();
  }
}

/** 7. Download the result before Kling's 30-day retention expires. */
export class DownloadResultStep extends PipelineStep {
  readonly stage = 'downloading' as const;

  async isComplete(job: Job): Promise<boolean> {
    const file = job.artifacts.outputPath;
    return Boolean(file && (await pathExists(file)));
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const url = job.artifacts.resultUrl;
    if (!url) throw new ValidationError('No result URL to download');
    const response = await fetch(url, { signal: anySignal(signal, AbortSignal.timeout(15 * 60_000)) });
    if (!response.ok || !response.body) {
      throw new ProviderError('kling', `Downloading the result failed (HTTP ${response.status})`, { status: response.status });
    }
    const total = Number(response.headers.get('content-length') ?? 0);
    let received = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (total) {
          job.reportProgress(received / total, `Downloading ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`);
          void checkpoint({ throttle: true });
        }
        controller.enqueue(chunk);
      },
    });
    await writeResponseToFile(response.body.pipeThrough(counter), workspace.outputVideo, signal);
    job.setArtifacts({ outputPath: workspace.outputVideo });
    job.reportProgress(1);
    await checkpoint();
  }
}

/** 8. Inspect the output, render a poster frame and clean up temporary remote files. */
export class FinalizeStep extends PipelineStep {
  readonly stage = 'finalizing' as const;

  constructor(
    private readonly media: MediaProcessor,
    private readonly storage: AssetStorage,
  ) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const poster = job.artifacts.posterPath;
    return Boolean(job.artifacts.outputInfo && poster && (await pathExists(poster)));
  }

  async execute({ job, workspace, signal, checkpoint, logger }: StepContext): Promise<void> {
    const output = job.artifacts.outputPath;
    if (!output) throw new ValidationError('No output video');
    const info = await this.media.inspectVideo(output, signal);
    await this.media.extractPoster(output, workspace.poster, signal);
    job.setArtifacts({ outputInfo: info, posterPath: workspace.poster });

    const removed = await releaseRemoteAssets(job, this.storage);
    if (removed) logger.debug('Removed temporary remote assets', { count: removed });
    job.reportProgress(1);
    await checkpoint();
  }
}

const KLING_SLOT_RETRY_MS = 20_000;
const KLING_SLOT_MAX_WAIT_MS = 3 * 3600_000;

/**
 * Submits a Kling task, waiting instead of failing while the account is at its
 * parallel-task limit (codes 1302/1303). Jobs never queue inside the app for
 * Kling; Kling itself says when there is room, and the job retries until then.
 */
export async function whenKlingHasRoom<T>(
  { job, signal, checkpoint }: Pick<StepContext, 'job' | 'signal' | 'checkpoint'>,
  submit: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await submit();
    } catch (error) {
      const busy = error instanceof ProviderError && [1302, 1303].includes(Number(error.providerCode));
      if (!busy || Date.now() - started > KLING_SLOT_MAX_WAIT_MS) throw error;
      if (attempt === 1) job.log('info', 'Kling is running as many tasks as your plan allows; waiting for one to finish');
      job.reportProgress(0, `Waiting for a free Kling slot · ${formatElapsed(Date.now() - started)}`);
      await checkpoint();
      await sleep(KLING_SLOT_RETRY_MS, signal);
    }
  }
}

export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

/**
 * Deletes/revokes every temporary copy published for Kling (bucket objects or
 * tunnel links). Called after success and when a job fails or is cancelled.
 */
export async function releaseRemoteAssets(job: Job, storage: AssetStorage): Promise<number> {
  const keys = job.artifacts.remoteKeys ?? [];
  if (!keys.length) return 0;
  await Promise.all(keys.map((k) => storage.remove(k)));
  job.setArtifacts({ remoteKeys: [] });
  return keys.length;
}
