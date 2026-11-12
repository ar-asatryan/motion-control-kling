import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { anySignal, sleep, throwIfAborted } from '../common/async.js';
import { ProviderError, TimeoutError, ValidationError } from '../common/errors.js';
import { extensionFromUrl, mimeTypeFor, pathExists, writeResponseToFile } from '../common/fs.js';
import type { PipelineConfig } from '../config/AppConfig.js';
import type { Job } from '../domain/job/Job.js';
import type { JobWorkspace } from '../domain/job/JobWorkspace.js';
import type { ActiveStage } from '../domain/job/JobStatus.js';
import type { Attachment, EditKeep, EditOptions, EditScope, JobInput, JobLocation, ReplaceTarget, VideoSegment } from '../domain/job/types.js';
import { MediaProcessor } from '../media/MediaProcessor.js';
import { KlingClient } from '../providers/kling/KlingClient.js';
import { DEFAULT_EDIT_MODEL, KlingEditModels, KlingLimits, type EditModelSpec, type KlingTask } from '../providers/kling/types.js';
import type { AssetStorageRouter } from '../storage/AssetStorageRouter.js';
import { LocationPrompt } from './locationPrompts.js';
import { PipelineStep, type StepContext } from './PipelineStep.js';
import { formatElapsed, whenKlingHasRoom } from './steps.js';

/**
 * Steps for jobs that edit a video in place with Kling Omni 3.0 (base-video
 * edit): "replace one person" swaps the chosen person for the character and
 * leaves everyone else untouched; "edit" changes a finished result as the
 * user's prompt says. Omni edits at most ~15 s per task, so longer clips are
 * split into equal parts, edited separately and stitched back together with
 * the original soundtrack.
 */

/** Longest video this mode processes (cost guard; matches Motion Control's 30 s). */
export const REPLACE_MAX_SEC = 30;

/** Presigned URLs must stay valid long enough for Kling to fetch them. */
const URL_SAFETY_MARGIN_MS = 30 * 60_000;

function target(job: Job): ReplaceTarget {
  const t = job.input.target;
  if (!t) throw new ValidationError('This job has no person selected to replace');
  return t;
}

/** Fills a stage this mode does not need, so every mode runs the same ordered stages. */
export class SkipStep extends PipelineStep {
  constructor(readonly stage: ActiveStage) {
    super();
  }

  async isComplete(): Promise<boolean> {
    return true;
  }

  async execute(): Promise<void> {}
}

function isEdit(job: Job): boolean {
  return Boolean(job.input.editOf);
}

function editModel(job: Job): EditModelSpec {
  return KlingEditModels[job.input.editModel ?? DEFAULT_EDIT_MODEL];
}

/** 1 (edit mode). Convert attached images to JPEGs Kling accepts (size and aspect limits). */
export class PrepareAttachmentsStep extends PipelineStep {
  readonly stage = 'preparing_character' as const;
  override readonly usesEncoder = true;

  constructor(private readonly media: MediaProcessor) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const a = job.artifacts;
    const pairs: Array<[number, string[] | undefined]> = [
      [job.input.attachments?.length ?? 0, a.attachmentImagePaths],
      [job.input.location?.views.length ?? 0, a.locationImagePaths],
    ];
    for (const [wanted, done] of pairs) {
      if ((done ?? []).length !== wanted) return false;
      for (const file of done ?? []) if (!(await pathExists(file))) return false;
    }
    return true;
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const attachments = job.input.attachments ?? [];
    const views = job.input.location?.views ?? [];
    const total = attachments.length + views.length;
    const paths: string[] = [];
    for (const [i, a] of attachments.entries()) {
      job.reportProgress(i / total, `Preparing attachment ${i + 1} of ${attachments.length}`);
      await checkpoint();
      let picture = a.path;
      if (a.role === 'look') {
        // The previous result is a video: take a frame from the middle of the part being edited.
        const info = await this.media.inspectVideo(a.path, signal);
        const range = editRange(job, info.durationSec);
        const at = range ? (range.startSec + range.endSec) / 2 : info.durationSec / 2;
        picture = await this.media.extractFrame(a.path, at, path.join(workspace.workDir, 'look-frame.jpg'), signal);
        job.log('info', `@image_${i + 1}: frame at ${at.toFixed(1)} s of the version being improved`);
      }
      const image = await this.media.normalizeCharacterImage(picture, workspace.workDir, signal, `attachment-${i + 1}.jpg`);
      image.adjustments.forEach((note) => job.log('info', `@image_${i + 1} (${a.name}): ${note}`));
      paths.push(image.path);
    }
    const viewPaths: string[] = [];
    for (const [i, v] of views.entries()) {
      job.reportProgress((attachments.length + i) / total, `Preparing location view ${i + 1} of ${views.length}`);
      await checkpoint();
      const image = await this.media.normalizeCharacterImage(v.path, workspace.workDir, signal, `location-view-${i + 1}.jpg`);
      image.adjustments.forEach((note) => job.log('info', `@image_${attachments.length + i + 1} (location view “${v.name}”): ${note}`));
      viewPaths.push(image.path);
    }
    job.setArtifacts({ attachmentImagePaths: paths, locationImagePaths: viewPaths });
    job.reportProgress(1);
    await checkpoint();
  }
}

/** 1-based position of the character picture among an edit's attachments. */
export function characterImageIndex(job: Pick<Job, 'input'>): number | undefined {
  const i = (job.input.attachments ?? []).findIndex((a) => a.role === 'character');
  return i < 0 ? undefined : i + 1;
}

/** " part 2 of 3" among the parts Kling edits, or "" when there is only one. */
function partOf(parts: VideoSegment[], s: VideoSegment): string {
  const edited = parts.filter((p) => !p.kept);
  return edited.length > 1 ? ` part ${edited.indexOf(s) + 1} of ${edited.length}` : '';
}

function segments(job: Job): VideoSegment[] {
  return (job.artifacts.segments ?? []).map((s) => ({ ...s }));
}

/** 2. Conform the video to Omni's limits and split it into ≤15 s parts. */
export class PrepareEditVideoStep extends PipelineStep {
  readonly stage = 'preparing_video' as const;
  override readonly usesEncoder = true;

  constructor(private readonly media: MediaProcessor) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const { motionVideoPath, segments: parts } = job.artifacts;
    if (!motionVideoPath || !parts?.length || !(await pathExists(motionVideoPath))) return false;
    for (const s of parts) if (!s.outputPath && !(await pathExists(s.path))) return false;
    return true;
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const source = await localSource(job, workspace, signal, checkpoint);
    job.setArtifacts({ sourceVideoInfo: await this.media.inspectVideo(source, signal) });

    job.reportProgress(0.3, 'Conforming video to Kling’s editing limits');
    await checkpoint();
    const normalized = await this.media.normalizeForEdit(source, workspace.workDir, REPLACE_MAX_SEC, signal);
    normalized.adjustments.forEach((a) => job.log('info', `Video: ${a}`));

    const segmentSec = isEdit(job) ? editModel(job).segmentSec : KlingLimits.omniVideo.segmentSec;
    // A rebuild edits the original video; the seconds it leaves alone come from the version being improved.
    const previous = job.input.rebuild?.previousVideoPath;
    const previousSec = previous ? (await this.media.inspectVideo(previous, signal)).durationSec : Infinity;
    const total = Math.min(normalized.info.durationSec, previousSec);
    // An edit may cover only some seconds; the rest is cut out as it is and joined back afterwards.
    const range = isEdit(job) ? editRange(job, total) : undefined;
    const from = range?.startSec ?? 0;
    const to = range?.endSec ?? total;
    const plan: Array<{ startSec: number; durationSec: number; kept?: boolean }> = [
      ...(from > 0 ? [{ startSec: 0, durationSec: from, kept: true }] : []),
      ...MediaProcessor.planSegments(to - from, segmentSec).map((p) => ({ startSec: Math.round((p.startSec + from) * 1000) / 1000, durationSec: p.durationSec })),
      ...(to < total ? [{ startSec: to, durationSec: Math.round((total - to) * 1000) / 1000, kept: true }] : []),
    ];
    const parts: VideoSegment[] = [];
    for (const [index, p] of plan.entries()) {
      job.reportProgress(0.5 + (0.5 * index) / plan.length, plan.length > 1 ? `Cutting part ${index + 1} of ${plan.length}` : 'Preparing the clip');
      await checkpoint();
      const file = path.join(workspace.workDir, p.kept ? `part-${index + 1}-kept.mp4` : `part-${index + 1}.mp4`);
      await this.media.cutSegment(p.kept && previous ? previous : normalized.path, p.startSec, p.durationSec, file, signal);
      parts.push({ index, startSec: p.startSec, durationSec: p.durationSec, path: file, ...(p.kept ? { kept: true, outputPath: file } : {}) });
    }
    if (previous) job.log('info', `Rebuilding from the original input video${range ? ` (${from.toFixed(1)}–${to.toFixed(1)} s; the rest stays as in the version being improved)` : ''}`);
    else if (range) job.log('info', `Editing ${from.toFixed(1)}–${to.toFixed(1)} s; the rest of the video is kept as it is`);
    const edited = parts.filter((p) => !p.kept);
    if (edited.length > 1) job.log('info', `Kling edits up to ${segmentSec}s at a time, so the edit runs in ${edited.length} parts of ~${edited[0]!.durationSec.toFixed(1)}s`);
    job.setArtifacts({ motionVideoPath: normalized.path, motionVideoInfo: normalized.info, segments: parts });
    job.reportProgress(1);
    await checkpoint();
  }
}

/** The edit's time range within a `total`-second video, or undefined for the whole video. */
export function editRange(job: Pick<Job, 'input'>, total: number): { startSec: number; endSec: number } | undefined {
  const r = job.input.editOptions?.range;
  if (!r) return undefined;
  const startSec = Math.max(0, Math.min(r.startSec, total));
  const endSec = Math.max(startSec, Math.min(r.endSec, total));
  if (endSec - startSec < KlingLimits.omniVideo.minDurationSec) {
    throw new ValidationError(`The part to edit is ${(endSec - startSec).toFixed(1)} s; Kling edits at least ${KlingLimits.omniVideo.minDurationSec} s.`);
  }
  // Slivers shorter than a few frames are not worth keeping apart.
  return { startSec: startSec < 0.1 ? 0 : startSec, endSec: total - endSec < 0.1 ? total : endSec };
}

async function localSource(job: Job, workspace: JobWorkspace, signal: AbortSignal, checkpoint: StepContext['checkpoint']): Promise<string> {
  const source = job.input.video;
  if (source.kind === 'file') return source.path;
  const file = path.join(workspace.inputsDir, `source${extensionFromUrl(source.url, '.mp4')}`);
  if (await pathExists(file)) return file;
  job.reportProgress(0.1, 'Downloading the video');
  await checkpoint();
  const res = await fetch(source.url, { signal });
  if (!res.ok || !res.body) throw new ValidationError(`Could not download the video URL (HTTP ${res.status})`);
  await writeResponseToFile(res.body, file, signal);
  return file;
}

/** 3. Cut the chosen person out of the frame they were marked on; Kling uses it to know who to replace. */
export class MarkTargetStep extends PipelineStep {
  readonly stage = 'composing_scene' as const;
  override readonly usesEncoder = true;

  constructor(private readonly media: MediaProcessor) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const file = job.artifacts.targetImagePath;
    return Boolean(file && (await pathExists(file)));
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const t = target(job);
    const video = job.artifacts.motionVideoPath;
    if (!video) throw new ValidationError('No prepared video');
    job.reportProgress(0.2, 'Marking the person to replace');
    await checkpoint();
    const duration = job.artifacts.motionVideoInfo?.durationSec ?? Infinity;
    const at = Math.min(t.time, Math.max(0, duration - 0.1));
    const frame = await this.media.extractFrame(video, at, path.join(workspace.workDir, 'target-frame.jpg'), signal);
    const crop = await this.media.cropImage(frame, t.box, workspace.workDir, 'target.jpg', 0.12, signal);
    job.setArtifacts({ targetImagePath: crop.path });
    job.log('info', `Person to replace marked at ${at.toFixed(1)}s (${describePosition(t)})`);
    job.reportProgress(1);
    await checkpoint();
  }
}

/** 4. Publish each part (and the two images, when storage can host them) for Kling. */
export class UploadEditAssetsStep extends PipelineStep {
  readonly stage = 'uploading_assets' as const;

  constructor(private readonly storage: AssetStorageRouter) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const a = job.artifacts;
    const pending = (a.segments ?? []).filter((s) => !s.taskId && !s.outputPath);
    if (!pending.length) return true;
    const urlsReady = pending.every((s) => s.url && this.isUrlUsable(s.url, s.urlExpiresAt));
    if (isEdit(job)) {
      const ready = (refs: string[] | undefined, files: string[] | undefined) =>
        (refs ?? []).length === (files ?? []).length && (refs ?? []).every((r) => this.isImageRefUsable(r));
      return urlsReady && ready(a.attachmentImageRefs, a.attachmentImagePaths) && ready(a.locationImageRefs, a.locationImagePaths);
    }
    return Boolean(
      urlsReady &&
      a.characterImageRef && this.isImageRefUsable(a.characterImageRef) &&
      a.targetImageRef && this.isImageRefUsable(a.targetImageRef),
    );
  }

  async execute({ job, signal, checkpoint }: StepContext): Promise<void> {
    const a = job.artifacts;
    const prefix = `${job.id}/a${job.attempt}`;
    const remoteKeys = [...(a.remoteKeys ?? [])];
    const parts = segments(job);
    const pending = parts.filter((s) => !s.taskId && !s.outputPath);

    for (const [n, s] of pending.entries()) {
      if (s.url && this.isUrlUsable(s.url, s.urlExpiresAt)) continue;
      job.reportProgress((0.7 * n) / pending.length, partOf(parts, s) ? `Uploading${partOf(parts, s)}` : 'Uploading the video');
      await checkpoint();
      const asset = await this.storage.upload(s.path, `${prefix}/${path.basename(s.path)}`, mimeTypeFor(s.path), signal);
      remoteKeys.push(asset.key);
      s.url = asset.url;
      s.urlExpiresAt = asset.expiresAt;
      job.setArtifacts({ segments: parts, remoteKeys });
    }

    if (isEdit(job)) {
      const publish = async (files: string[] | undefined, label: string, name: (i: number) => string): Promise<string[]> => {
        const refs: string[] = [];
        for (const [i, file] of (files ?? []).entries()) {
          if (!this.storage.hostsImages) {
            refs.push('base64');
            continue;
          }
          job.reportProgress(0.8, label);
          await checkpoint();
          const asset = await this.storage.upload(file, `${prefix}/${name(i)}`, 'image/jpeg', signal);
          remoteKeys.push(asset.key);
          refs.push(asset.url);
        }
        return refs;
      };
      const attachmentImageRefs = await publish(a.attachmentImagePaths, 'Uploading attachments', (i) => `attachment-${i + 1}.jpg`);
      const locationImageRefs = await publish(a.locationImagePaths, 'Uploading location views', (i) => `location-view-${i + 1}.jpg`);
      job.setArtifacts({ attachmentImageRefs, locationImageRefs, remoteKeys });
      job.reportProgress(1);
      await checkpoint();
      return;
    }

    const images: Array<['characterImageRef' | 'targetImageRef', string | undefined]> = [
      ['characterImageRef', a.characterImagePath],
      ['targetImageRef', a.targetImagePath],
    ];
    for (const [field, file] of images) {
      if (!file) throw new ValidationError('Images are not prepared');
      if (!this.storage.hostsImages) {
        job.setArtifacts({ [field]: 'base64' });
        continue;
      }
      job.reportProgress(0.8, 'Uploading images');
      await checkpoint();
      const asset = await this.storage.upload(file, `${prefix}/${path.basename(file)}`, 'image/jpeg', signal);
      remoteKeys.push(asset.key);
      job.setArtifacts({ [field]: asset.url, remoteKeys });
    }
    job.reportProgress(1);
    await checkpoint();
  }

  private isUrlUsable(url: string, expiresAt?: number): boolean {
    return !(expiresAt !== undefined && expiresAt - Date.now() < URL_SAFETY_MARGIN_MS) && this.storage.isUrlUsable(url);
  }

  private isImageRefUsable(ref: string): boolean {
    return ref === 'base64' || this.storage.isUrlUsable(ref);
  }
}

/** 5. One Kling Omni edit per part (idempotent through per-part external ids). */
export class SubmitSwapTasksStep extends PipelineStep {
  readonly stage = 'submitting' as const;

  constructor(private readonly kling: KlingClient) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    return (job.artifacts.segments ?? []).every((s) => s.taskId || s.outputPath);
  }

  async execute({ job, signal, checkpoint }: StepContext): Promise<void> {
    const a = job.artifacts;
    const parts = segments(job);
    const edit = isEdit(job);
    const attachmentPaths = a.attachmentImagePaths ?? [];
    const viewPaths = a.locationImagePaths ?? [];
    const referenceImages = edit
      ? await Promise.all([
          ...attachmentPaths.map((file, i) => imageInput(a.attachmentImageRefs?.[i], file)),
          ...viewPaths.map((file, i) => imageInput(a.locationImageRefs?.[i], file)),
        ])
      : [await imageInput(a.characterImageRef, a.characterImagePath), await imageInput(a.targetImageRef, a.targetImagePath)];
    const rebuilt = edit && job.input.rebuild ? RebuildPrompt.fit(job.input) : undefined;
    if (edit && job.input.rebuild && !rebuilt) throw new ValidationError('The conversation is too long for Kling’s prompt limit; shorten the change.');
    const prompt = rebuilt
      ? rebuilt
      : edit
      ? VideoEditPrompt.build({
          instruction: job.input.prompt,
          imageCount: attachmentPaths.length,
          characterImage: characterImageIndex(job),
          location: job.input.location && viewPaths.length ? job.input.location : undefined,
          options: job.input.editOptions,
        })
      : PersonSwapPrompt.build(target(job), job.input.prompt);
    const model = edit ? job.input.editModel ?? DEFAULT_EDIT_MODEL : DEFAULT_EDIT_MODEL;

    for (const s of parts) {
      if (s.taskId || s.outputPath) continue;
      throwIfAborted(signal);
      const externalId = `${job.externalTaskId}-p${s.index + 1}`;
      const existing = await this.kling.findByExternalId(externalId, signal);
      if (existing && existing.status !== 'failed') {
        job.log('info', `Resumed existing Kling task ${existing.id} for part ${s.index + 1}`);
        s.taskId = existing.id;
      } else {
        if (!s.url) throw new ValidationError(`Part ${s.index + 1} is not uploaded`);
        job.reportProgress(s.index / parts.length, partOf(parts, s) ? `Submitting${partOf(parts, s)}` : 'Submitting to Kling');
        await checkpoint();
        const task = await whenKlingHasRoom({ job, signal, checkpoint }, () =>
          this.kling.createVideoEditTask({ model, videoUrl: s.url!, referenceImages, prompt, resolution: job.input.resolution, externalTaskId: externalId }, signal),
        );
        job.log('info', `${edit ? `${editModel(job).label} edit` : 'Kling edit'} task ${task.id} submitted${partOf(parts, s) ? ` (${partOf(parts, s).trim()})` : ''}`);
        s.taskId = task.id;
      }
      job.setArtifacts({ segments: parts });
      await checkpoint();
    }
    job.reportProgress(1);
    await checkpoint();
  }
}

async function imageInput(ref: string | undefined, file: string | undefined): Promise<string> {
  if (!ref || !file) throw new ValidationError('Images are not uploaded');
  return ref === 'base64' ? (await readFile(file)).toString('base64') : ref;
}

/** 6. Wait until Kling has rendered every part. */
export class AwaitSwapTasksStep extends PipelineStep {
  readonly stage = 'generating' as const;

  constructor(
    private readonly kling: KlingClient,
    private readonly config: () => PipelineConfig,
  ) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    return (job.artifacts.segments ?? []).every((s) => s.resultUrl || s.outputPath);
  }

  async execute({ job, signal, checkpoint }: StepContext): Promise<void> {
    const parts = segments(job);
    const { pollIntervalMs, generationTimeoutMs } = this.config();
    const edited = parts.filter((s) => !s.kept);
    const longest = Math.max(...edited.map((s) => s.durationSec));
    // Parts render in parallel, so the expected time follows the longest one.
    const expectedMs = (120 + longest * 30) * 1_000;
    const started = Date.now();

    for (;;) {
      throwIfAborted(signal);
      const waiting = parts.filter((s) => !s.resultUrl && !s.outputPath);
      if (!waiting.length) break;
      for (const s of waiting) {
        const task: KlingTask = await this.kling.getTask(s.taskId!, signal);
        if (task.status === 'succeeded') {
          s.resultUrl = KlingClient.videoOutput(task).url;
          job.log('info', partOf(parts, s) ? `Kling finished${partOf(parts, s)}` : 'Kling finished the edit');
          job.setArtifacts({ segments: parts });
        } else if (task.status === 'failed') {
          // Drop the failed task so a retry submits this part again.
          s.taskId = undefined;
          job.setArtifacts({ segments: parts });
          await checkpoint();
          throw new ProviderError('kling', `Kling could not edit${partOf(parts, s) || ' the video'}: ${PersonSwapPrompt.explainFailure(task.message)}`, { details: { taskId: task.id } });
        }
      }
      const elapsed = Date.now() - started;
      const done = parts.filter((s) => s.resultUrl || s.outputPath).length;
      const doneEdited = edited.filter((s) => s.resultUrl || s.outputPath).length;
      const fraction = Math.max(doneEdited / Math.max(1, edited.length), 1 - Math.exp(-elapsed / expectedMs));
      job.reportProgress(Math.min(0.97, fraction), `Kling is editing${edited.length > 1 ? ` · ${doneEdited}/${edited.length} parts done` : ''} · ${formatElapsed(elapsed)}`);
      await checkpoint({ throttle: true });
      if (done === parts.length) break;
      if (elapsed > generationTimeoutMs) {
        throw new TimeoutError(`Kling did not finish within ${Math.round(generationTimeoutMs / 60_000)} min`);
      }
      await sleep(pollIntervalMs, signal);
    }
    job.reportProgress(1);
    await checkpoint();
  }
}

/** 7. Download every part and stitch them back together with the original soundtrack. */
export class StitchResultStep extends PipelineStep {
  readonly stage = 'downloading' as const;
  override readonly usesEncoder = true;

  constructor(private readonly media: MediaProcessor) {
    super();
  }

  async isComplete(job: Job): Promise<boolean> {
    const file = job.artifacts.outputPath;
    return Boolean(file && (await pathExists(file)));
  }

  async execute({ job, workspace, signal, checkpoint }: StepContext): Promise<void> {
    const parts = segments(job);
    for (const s of parts) {
      if (s.outputPath && (await pathExists(s.outputPath))) continue;
      if (!s.resultUrl) throw new ValidationError(`Part ${s.index + 1} has no result to download`);
      job.reportProgress((0.8 * s.index) / parts.length, partOf(parts, s) ? `Downloading${partOf(parts, s)}` : 'Downloading the result');
      await checkpoint();
      const res = await fetch(s.resultUrl, { signal: anySignal(signal, AbortSignal.timeout(15 * 60_000)) });
      if (!res.ok || !res.body) throw new ProviderError('kling', `Downloading the result failed (HTTP ${res.status})`, { status: res.status });
      const file = path.join(workspace.workDir, `part-${s.index + 1}-edited.mp4`);
      await writeResponseToFile(res.body, file, signal);
      s.outputPath = file;
      job.setArtifacts({ segments: parts });
      await checkpoint();
    }

    const info = job.artifacts.motionVideoInfo;
    const source = job.artifacts.motionVideoPath;
    if (!info || !source) throw new ValidationError('No prepared video');
    job.reportProgress(0.85, parts.length > 1 ? 'Joining the parts' : 'Adding the soundtrack');
    await checkpoint();
    const keepAudio = job.input.audio === 'original' && info.hasAudio;
    // A rebuild keeps the size of the version it improves, so its kept seconds and the new ones match.
    const previous = job.input.rebuild?.previousVideoPath;
    const size = previous ? await this.media.inspectVideo(previous, signal) : info;
    await this.media.stitchSegments(
      parts.map((s) => s.outputPath!),
      workspace.outputVideo,
      { width: size.width, height: size.height, fps: 24, audioFrom: keepAudio ? source : undefined },
      signal,
    );
    job.setArtifacts({ outputPath: workspace.outputVideo });
    job.reportProgress(1);
    await checkpoint();
  }
}

/** Where a box sits in the frame, in words Kling can use. */
export function describePosition(t: Pick<ReplaceTarget, 'box'>): string {
  const cx = t.box.x + t.box.width / 2;
  const horizontal = cx < 0.2 ? 'at the far left' : cx < 0.4 ? 'on the left' : cx <= 0.6 ? 'in the middle' : cx <= 0.8 ? 'on the right' : 'at the far right';
  const size = t.box.height > 0.7 ? ', close to the camera' : t.box.height < 0.3 ? ', further back' : '';
  return `${horizontal} of the frame${size}`;
}

export const PersonSwapPrompt = {
  build(t: ReplaceTarget, userPrompt?: string): string {
    const who = `the person ${describePosition(t)}${t.description?.trim() ? ` (${t.description.trim()})` : ''}`;
    const lines = [
      `In @video_1, replace only ${who} — the person shown in @image_2 — with the character from @image_1.`,
      'The character keeps their own identity from @image_1: face, hair, skin tone, body shape and clothing. @image_2 only shows who to replace; do not copy that person’s look.',
      'The character performs exactly the same movements, gestures, timing and facial expressions as the replaced person, at the same position and size in the frame.',
      'Every other person in @video_1 stays exactly as they are: same face, clothing and movements. Keep the background, camera movement, lighting and framing unchanged.',
    ];
    if (userPrompt?.trim()) lines.push(`Additional details: ${userPrompt.trim()}`);
    return lines.join(' ');
  },

  explainFailure(message?: string): string {
    if (!message) return 'no reason given';
    if (/risk|sensitive|policy|violat/i.test(message)) return `${message} — Kling’s content check rejected this edit. Try another character, video or prompt.`;
    return message;
  },
};

const SCOPE_LINE: Record<Exclude<EditScope, 'anything'>, string> = {
  character: 'Change only the character (the main person). The background, every other person, the camera and the lighting stay exactly as in @video_1.',
  background: 'Change only the background and surroundings. Every person stays exactly as in @video_1: the same face, hair, body, clothing, movements and expressions.',
  style: 'Change only the visual style: colour, grade, texture and mood. What happens stays the same: the same people, movements, objects and composition as in @video_1.',
};

const KEEP_PHRASE: Record<EditKeep, string> = {
  motion: 'every movement, gesture, timing and facial expression',
  identity: 'the character’s face, hair, skin tone and body',
  outfit: 'the character’s clothing',
  camera: 'the camera position, movement and framing',
  lighting: 'the lighting',
  background: 'the background and surroundings',
  others: 'every other person',
};

export interface EditPromptInput {
  instruction?: string;
  /** Images before the location views (`@image_1`…), including the character picture. */
  imageCount?: number;
  /** 1-based position of the character picture among those images. */
  characterImage?: number;
  location?: JobLocation;
  options?: EditOptions;
}

/** Wraps the user's instruction so Kling changes only what was asked. */
export const VideoEditPrompt = {
  /** Room left for the user's words inside Kling's prompt limit. */
  maxInstructionLength: KlingLimits.prompt.maxLength - 400,

  /**
   * Attachments come first (`@image_1`…); a location's views follow them.
   * With a location the instruction is optional: moving the video there is the edit.
   */
  build({ instruction, imageCount = 0, characterImage, location, options }: EditPromptInput): string {
    const what = instruction?.trim();
    if (!what && !location) throw new ValidationError('Describe what to change in the video');
    const tags = Array.from({ length: imageCount }, (_, i) => `@image_${i + 1}`);
    const characterTag = characterImage ? `@image_${characterImage}` : undefined;
    const viewTags = Array.from({ length: location?.views.length ?? 0 }, (_, i) => `@image_${imageCount + i + 1}`);
    // When the user did not point at the attachments themselves, say what they are for.
    const unreferenced = tags.filter((t) => t !== characterTag && !(what && new RegExp(`${t}(?!\\d)`).test(what)));
    const scope = options && options.scope !== 'anything' ? SCOPE_LINE[options.scope] : undefined;
    const keep = options?.keep.length ? options.keep.map((k) => KEEP_PHRASE[k]) : undefined;
    const keepLine = keep
      ? `Keep exactly as in @video_1: ${keep.join('; ')}. Change only what is asked.`
      : options
        ? 'Change only what is asked.'
        : location
          ? 'Apart from the location, change only what is asked. The people stay exactly as in @video_1: the same faces, clothing, movements, timing and facial expressions, and the same camera movement and framing.'
          : 'Change only what this asks for. Everything else stays exactly as in @video_1: the same people, faces, clothing, movements, timing and facial expressions, and the same camera movement, framing and lighting, unless the request changes them.';
    return [
      ...(location ? LocationPrompt.forEdit(location, viewTags) : []),
      ...(what ? [`${location ? 'Also edit' : 'Edit'} @video_1: ${what}`] : []),
      ...(unreferenced.length ? [`Use ${unreferenced.join(', ')} as the visual reference${unreferenced.length > 1 ? 's' : ''} for ${what ? 'this change' : 'the edit'}.`] : []),
      ...(scope ? [scope] : []),
      ...(characterTag
        ? [`The main character is the person in ${characterTag}: they keep that exact face, hair, skin tone and body${options?.keep.includes('outfit') || !options ? ' and clothing' : ''} in every frame, unless the request changes them.`]
        : []),
      keepLine,
      ...(options?.avoid?.trim() ? [`Avoid: ${options.avoid.trim()}.`] : []),
    ].join('\n');
  },
};


/** 1-based tag positions of an edit's images: attachments in order, then the location views. */
export function editImageTags(input: Pick<JobInput, 'attachments' | 'location'>) {
  const attachments = input.attachments ?? [];
  const tag = (i: number) => `@image_${i + 1}`;
  const roleTag = (role: NonNullable<Attachment['role']>) => {
    const i = attachments.findIndex((a) => a.role === role);
    return i < 0 ? undefined : tag(i);
  };
  return {
    own: attachments.flatMap((a, i) => (a.role ? [] : [tag(i)])),
    character: roleTag('character'),
    look: roleTag('look'),
    target: roleTag('target'),
    views: (input.location?.views ?? []).map((_, i) => tag(attachments.length + i)),
  };
}

const REBUILD_SCOPE: Record<Exclude<EditScope, 'anything'>, (look: string) => string> = {
  character: (look) => `Change only the character. The background, every other person, the camera and the lighting stay as in ${look}.`,
  background: (look) => `Change only the background and surroundings. The character keeps the same appearance and outfit as in ${look}.`,
  style: (look) => `Change only the visual style: colour, grade, texture and mood. The people, objects and composition stay as in ${look}.`,
};

/** What a rebuild keeps from where: motion from the original video, the rest from the current look. */
const REBUILD_KEEP: Record<EditKeep, (look: string) => string> = {
  motion: () => 'every movement, gesture, timing and facial expression exactly as the performer in @video_1',
  identity: () => 'the character’s face, hair, skin tone and body',
  outfit: (look) => `the character’s clothing as in ${look}`,
  camera: () => 'the camera position, movement and framing of @video_1',
  lighting: (look) => `the lighting as in ${look}`,
  background: (look) => `the background and surroundings as in ${look}`,
  others: () => 'every other person as in @video_1',
};

/**
 * Prompt for an edit rebuilt from the original input video: replace the
 * performer with the character (as the first video did), match the current
 * version's look, apply every change asked so far, then the new one.
 */
export type RebuildPromptInput = Pick<JobInput, 'prompt' | 'attachments' | 'location' | 'editOptions' | 'rebuild'>;

export const RebuildPrompt = {
  build(input: RebuildPromptInput, earlierLimit?: number): string {
    const r = input.rebuild;
    if (!r) throw new ValidationError('This edit is not rebuilt from the original video');
    const tags = editImageTags(input);
    const character = tags.character ?? '@image_1';
    const look = tags.look;
    const what = input.prompt?.trim();
    const options = input.editOptions;
    const earlier = earlierLimit === undefined ? r.earlier : r.earlier.slice(r.earlier.length - earlierLimit);
    const dropped = r.earlier.length - earlier.length;

    const who = r.mode === 'replace' && r.target
      ? `only the person ${describePosition(r.target)}${tags.target ? ` (shown in ${tags.target})` : ''}`
      : 'the performer';
    const lines = [
      `Rebuild @video_1: replace ${who} with the character from ${character}. The character keeps their own face, hair, skin tone and body from ${character}${tags.target ? `; ${tags.target} only shows who to replace, do not copy that person’s look` : ''}.`,
      `The character performs exactly the same movements, gestures, timing and facial expressions as ${r.mode === 'replace' ? 'that person' : 'the performer'} in @video_1, at the same position and size in the frame. The motion always comes from @video_1.`,
      r.mode === 'replace' ? 'Every other person in @video_1 stays exactly as they are.' : '',
      r.background === 'video' || r.mode === 'replace'
        ? 'Keep the setting, camera movement and framing of @video_1 unless a change below says otherwise.'
        : `Do not keep the original background of @video_1: the setting is the one in ${look ?? 'the character picture'}. Keep the camera movement and framing of @video_1.`,
      look ? `${look} is a frame of the current version: match its look — the character’s appearance and outfit, the scene, lighting and colours — except where a change below says otherwise.` : '',
      r.firstPrompt?.trim() ? `Details of the character and scene: ${r.firstPrompt.trim()}` : '',
      earlier.length
        ? `Changes already made, in order (later ones win): ${earlier.map((e, i) => `${i + 1}. ${e.trim().replace(/\s+/g, ' ')}`).join(' ')}${dropped ? ` (${dropped} older change${dropped > 1 ? 's are' : ' is'} shown in ${look ?? 'the current look'} only)` : ''}`
        : '',
      ...(input.location && tags.views.length ? LocationPrompt.forEdit(input.location, tags.views) : []),
      what ? `${earlier.length ? 'Now also' : 'Change'}: ${what}` : '',
      what && /\boriginal\b/i.test(what) ? '“The original” means @video_1.' : '',
      tags.own.length && !(what && tags.own.every((t) => new RegExp(`${t}(?!\\d)`).test(what))) ? `Use ${tags.own.join(', ')} as the visual reference${tags.own.length > 1 ? 's' : ''} for the change.` : '',
      options && options.scope !== 'anything' ? REBUILD_SCOPE[options.scope](look ?? character) : '',
      options?.keep.length ? `Keep: ${options.keep.map((k) => REBUILD_KEEP[k](look ?? '@video_1')).join('; ')}. Change only what is asked.` : '',
      options?.avoid?.trim() ? `Avoid: ${options.avoid.trim()}.` : '',
    ];
    return lines.filter(Boolean).join('\n');
  },

  /** The prompt within Kling's limit, dropping the oldest earlier changes first; undefined when even that is too long. */
  fit(input: RebuildPromptInput): string | undefined {
    const earlier = input.rebuild?.earlier.length ?? 0;
    for (let keep = earlier; keep >= 0; keep--) {
      const prompt = RebuildPrompt.build(input, keep);
      if (prompt.length <= KlingLimits.prompt.maxLength) return prompt;
    }
    return undefined;
  },
};
