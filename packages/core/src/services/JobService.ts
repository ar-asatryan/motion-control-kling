import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ConflictError, ValidationError } from '../common/errors.js';
import { ensureDir, pathExists, removePath } from '../common/fs.js';
import type { Logger } from '../common/Logger.js';
import { Job } from '../domain/job/Job.js';
import { jobMode, type Attachment, type BackgroundSource, type EditOptions, type EditRebuild, type EditTurn, type JobInput, type ReplaceTarget, type JobLocation, type JobSnapshot } from '../domain/job/types.js';
import { CUT_LIMITS, CutProjectSchema, cutDuration, type CutProject, type CutSource } from '../domain/job/cut.js';
import { KlingEditModels, KlingLimits, type EditModel } from '../providers/kling/types.js';
import { PersonSwapPrompt, REPLACE_MAX_SEC, RebuildPrompt, VideoEditPrompt } from '../pipeline/replaceSteps.js';
import { ComposeSceneStep, MotionPrompt } from '../pipeline/steps.js';
import { LocationPrompt } from '../pipeline/locationPrompts.js';
import type { CharacterRepository, JobRepository } from '../repositories/repositories.js';
import type { AppEventBus } from './events.js';
import type { JobScheduler } from './JobScheduler.js';
import type { LocationService } from './LocationService.js';

const unit = z.number().min(0).max(1);

/** The person to replace (relative box on the frame at `time`). Accepts JSON text from multipart forms. */
export const ReplaceTargetSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  },
  z.object({
    time: z.number().min(0),
    box: z
      .object({ x: unit, y: unit, width: unit, height: unit })
      .refine((b) => b.width >= 0.02 && b.height >= 0.04, 'The box around the person is too small')
      .refine((b) => b.x + b.width <= 1.001 && b.y + b.height <= 1.001, 'The box must lie inside the frame'),
    description: z.string().trim().max(200).optional(),
  }),
);

export const CreateJobSchema = z.object({
  title: z.string().trim().max(120).optional(),
  characterId: z.string().uuid(),
  prompt: z.string().trim().max(MotionPrompt.maxUserLength).optional(),
  orientation: z.enum(['image', 'video']).default('video'),
  resolution: z.enum(['720p', '1080p']).default('1080p'),
  audio: z.enum(['original', 'off']).default('original'),
  background: z.enum(['video', 'character', 'location']).default('video'),
  videoUrl: z.string().url().optional(),
  target: ReplaceTargetSchema.optional(),
  /** With `background: 'location'`: the 3D location, and which of its views is the scene (default: its main view). */
  locationId: z.string().uuid().optional(),
  locationViewId: z.string().uuid().optional(),
});

export type CreateJobRequest = z.input<typeof CreateJobSchema>;

/** Change a finished result with a prompt. Resolution and audio default to the original job's. */
export const EditJobSchema = z
  .object({
    model: z.enum(Object.keys(KlingEditModels) as [EditModel, ...EditModel[]]).default('kling-3.0-omni'),
    /** Optional when a location is given (moving the video there is the edit). */
    prompt: z.string().trim().max(VideoEditPrompt.maxInstructionLength).default(''),
    title: z.string().trim().max(120).optional(),
    resolution: z.enum(['720p', '1080p']).optional(),
    audio: z.enum(['original', 'off']).optional(),
    /** Set the video in this 3D location; its views are sent after the attachments. */
    locationId: z.string().uuid().optional(),
    /** Which views to send, in order (default: as many as fit, main view first). Comma-separated in forms. */
    locationViewIds: z
      .preprocess((v) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v), z.array(z.string().uuid()).max(10))
      .optional(),
    /** What may change (default: whatever the prompt asks). */
    scope: z.enum(['anything', 'character', 'background', 'style']).optional(),
    /** What must stay exactly as it is. Comma-separated in forms. */
    keep: z
      .preprocess(
        (v) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v),
        z.array(z.enum(['motion', 'identity', 'outfit', 'camera', 'lighting', 'background', 'others'])).max(7),
      )
      .optional(),
    /** Things that must not appear. */
    avoid: z.string().trim().max(300).optional(),
    /** Edit only these seconds of the video (the rest stays untouched). */
    rangeStart: z.coerce.number().min(0).optional(),
    rangeEnd: z.coerce.number().min(0).optional(),
    /** Send the job's character picture so the character keeps looking like themselves. */
    keepCharacter: z.preprocess((v) => (typeof v === 'string' ? v === 'true' : v), z.boolean()).optional(),
  })
  .refine((r) => r.prompt || r.locationId, { message: 'Describe what to change in the video', path: ['prompt'] })
  .refine((r) => r.rangeStart === undefined || r.rangeEnd === undefined || r.rangeEnd - r.rangeStart >= KlingLimits.omniVideo.minDurationSec, {
    message: `The part to edit must be at least ${KlingLimits.omniVideo.minDurationSec} s long`,
    path: ['rangeEnd'],
  });

export type EditJobRequest = z.input<typeof EditJobSchema>;

export const PromptPreviewSchema = z.object({
  prompt: z.string().max(5000).default(''),
  background: z.enum(['video', 'character', 'location']).default('video'),
  replaceOne: z.boolean().default(false),
  target: ReplaceTargetSchema.optional(),
  locationId: z.string().uuid().optional(),
});

export type PromptPreviewRequest = z.input<typeof PromptPreviewSchema>;

/** One prompt the engine sends for a job, in the order the steps run. */
export interface PromptPreviewStep {
  label: string;
  engine: string;
  text: string;
}

export interface UploadedFile {
  /** Temporary path the transport layer streamed the upload to. */
  tempPath: string;
  originalName: string;
}

const ATTACHMENT_TYPES = ['.jpg', '.jpeg', '.png', '.webp'];

/** Application service for motion-control jobs (use-case layer). */
export class JobService {
  constructor(
    private readonly jobs: JobRepository,
    private readonly characters: CharacterRepository,
    private readonly scheduler: JobScheduler,
    private readonly events: AppEventBus,
    private readonly logger: Logger,
    /** Keeping the video's background needs Meshy (see ComposeSceneStep). */
    private readonly canComposeScenes: () => boolean = () => false,
    private readonly locations?: LocationService,
  ) {}

  list(): JobSnapshot[] {
    return this.jobs.list();
  }

  get(id: string): JobSnapshot {
    return this.jobs.get(id).toSnapshot();
  }

  async create(raw: CreateJobRequest, videoFile?: UploadedFile): Promise<JobSnapshot> {
    const parsed = CreateJobSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError('Invalid job request', { issues: parsed.error.issues });
    const request = parsed.data;

    if (!videoFile && !request.videoUrl) throw new ValidationError('Provide a motion video file or URL');
    if (videoFile && request.videoUrl) throw new ValidationError('Provide either a video file or a URL, not both');

    const character = this.characters.get(request.characterId);
    if (!character.isReady) throw new ValidationError(`Character "${character.name}" is not ready yet`);
    // Replacing one person edits the video in place, so the scene is always the video's; Meshy is not involved.
    if (!request.target && request.background === 'video' && !this.canComposeScenes()) {
      throw new ValidationError('Keeping the video’s background needs a Meshy API key (it places your character into the video’s scene). Add it in Settings, or set Background to “Character photo”.');
    }
    const useLocation = !request.target && request.background === 'location';
    if (useLocation) {
      if (!request.locationId) throw new ValidationError('Pick the 3D location to set the video in');
      if (!this.canComposeScenes()) throw new ValidationError('Placing the character into a 3D location uses Meshy. Add a Meshy API key in Settings.');
    }

    const videoName = path.parse(videoFile ? videoFile.originalName : new URL(request.videoUrl!).pathname).name || 'video';
    const title = request.title || `${character.name} × ${videoName}`;

    // The id is allocated first because the uploaded file lives inside the job's directory.
    const id = randomUUID();
    // Frozen copy of the location's view, taken before anything else is written for this job.
    let location: JobLocation | undefined;
    if (useLocation) {
      try {
        location = await this.requireLocations().snapshotForJob(request.locationId!, request.locationViewId ? [request.locationViewId] : undefined, 1, path.join(this.jobs.dirFor(id), 'inputs'));
      } catch (error) {
        await removePath(this.jobs.dirFor(id));
        throw error;
      }
    }
    let video: JobInput['video'];
    if (videoFile) {
      const inputs = await ensureDir(path.join(this.jobs.dirFor(id), 'inputs'));
      const destination = path.join(inputs, `source${path.extname(videoFile.originalName).toLowerCase() || '.mp4'}`);
      await rename(videoFile.tempPath, destination);
      video = { kind: 'file', path: destination, originalName: videoFile.originalName };
    } else {
      video = { kind: 'url', url: request.videoUrl! };
    }

    const job = Job.create(
      {
        title,
        video,
        characterId: character.id,
        prompt: request.prompt || undefined,
        orientation: request.orientation,
        resolution: request.resolution,
        audio: request.audio,
        background: request.target ? 'video' : request.background,
        ...(request.target ? { target: { ...request.target, description: request.target.description || undefined } } : {}),
        ...(location ? { location } : {}),
      },
      id,
    );
    return this.persistAndQueue(job);
  }

  /**
   * Starts a new job that edits the finished result of `sourceId` as the prompt
   * says. The result is copied in, so the edit survives deleting the original.
   */
  async createEdit(sourceId: string, raw: EditJobRequest, attachments: UploadedFile[] = []): Promise<JobSnapshot> {
    const parsed = EditJobSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid edit request', { issues: parsed.error.issues });
    const request = parsed.data;
    const spec = KlingEditModels[request.model];
    if (attachments.length > spec.maxImages) throw new ValidationError(`${spec.label} takes at most ${spec.maxImages} attached images`);
    for (const file of attachments) {
      if (!ATTACHMENT_TYPES.includes(path.extname(file.originalName).toLowerCase())) {
        throw new ValidationError(`“${file.originalName}” is not an image Kling can use (JPG, PNG or WebP)`);
      }
    }

    const source = this.jobs.get(sourceId);
    const output = source.artifacts.outputPath;
    if (source.status !== 'succeeded' || !output || !(await pathExists(output))) {
      throw new ConflictError('Only a finished video can be edited');
    }
    const duration = source.artifacts.outputInfo?.durationSec;
    if (duration !== undefined && duration < KlingLimits.omniVideo.minDurationSec) {
      throw new ValidationError(`This video is ${duration.toFixed(1)} s long; Kling edits videos of at least ${KlingLimits.omniVideo.minDurationSec} s.`);
    }

    // Every edit goes back to the conversation's original input video; the result being improved rides along as a picture.
    const origin = await this.rebuildOrigin(source);
    const characterPicture = await this.characterPictureFor(source);
    const fixedImages = 2 + (origin.targetImage ? 1 : 0);
    const ownImages = attachments.length + fixedImages;
    if (ownImages > spec.maxImages) {
      throw new ValidationError(`${spec.label} takes at most ${spec.maxImages} images; the character picture, the current look${origin.targetImage ? ' and the person to replace' : ''} use ${fixedImages}. Remove ${ownImages - spec.maxImages} attachment${ownImages - spec.maxImages > 1 ? 's' : ''}.`);
    }
    const room = spec.maxImages - ownImages;

    // Time range: kept only when it is part of the video.
    let range: { startSec: number; endSec: number } | undefined;
    if (request.rangeStart !== undefined || request.rangeEnd !== undefined) {
      const total = Math.min(duration ?? Infinity, REPLACE_MAX_SEC);
      const startSec = request.rangeStart ?? 0;
      const endSec = Math.min(request.rangeEnd ?? total, total);
      if (endSec - startSec < KlingLimits.omniVideo.minDurationSec) {
        throw new ValidationError(`The part to edit (${startSec.toFixed(1)}–${endSec.toFixed(1)} s) must be at least ${KlingLimits.omniVideo.minDurationSec} s long`);
      }
      if (startSec > 0.05 || endSec < total - 0.05) range = { startSec, endSec };
    }
    const options: EditOptions | undefined =
      request.scope || request.keep || request.avoid || range
        ? { scope: request.scope ?? 'anything', keep: [...new Set(request.keep ?? [])], ...(request.avoid ? { avoid: request.avoid } : {}), ...(range ? { range } : {}) }
        : undefined;
    if (request.locationId && request.locationViewIds && request.locationViewIds.length > room) {
      throw new ValidationError(`${spec.label} takes ${spec.maxImages} images in total: ${attachments.length} attached + ${request.locationViewIds.length} location views is too many`);
    }

    const id = randomUUID();
    const inputs = await ensureDir(path.join(this.jobs.dirFor(id), 'inputs'));
    let location: JobLocation | undefined;
    try {
      location = request.locationId ? await this.requireLocations().snapshotForJob(request.locationId, request.locationViewIds, room, inputs) : undefined;
    } catch (error) {
      await removePath(this.jobs.dirFor(id));
      throw error;
    }
    const thread = this.editThread(source);
    const earlier = thread.filter((t) => t.mode === 'edit' && t.prompt?.trim()).map((t) => t.prompt!.trim());
    const ext = (file: string, fallback: string) => path.extname(file).toLowerCase() || fallback;
    const destination = path.join(inputs, `source${ext(origin.video, '.mp4')}`);
    const previous = path.join(inputs, `previous${ext(output, '.mp4')}`);
    const stored: Attachment[] = attachments.map((file, i) => ({ path: path.join(inputs, `attachment-${i + 1}${ext(file.originalName, '.jpg')}`), name: file.originalName }));
    stored.push({ path: path.join(inputs, `character${ext(characterPicture, '.jpg')}`), name: 'Character picture', role: 'character' });
    stored.push({ path: previous, name: 'Current look', role: 'look' });
    if (origin.targetImage) stored.push({ path: path.join(inputs, `target${ext(origin.targetImage, '.jpg')}`), name: 'Person to replace', role: 'target' });
    const rebuild: EditRebuild = {
      previousVideoPath: previous,
      mode: origin.mode,
      background: origin.background,
      ...(origin.target ? { target: origin.target } : {}),
      ...(origin.firstPrompt ? { firstPrompt: origin.firstPrompt } : {}),
      earlier,
    };
    // The location's words and the conversation take part of Kling's prompt limit; say how much to cut rather than truncating silently.
    if (!RebuildPrompt.fit({ prompt: request.prompt, attachments: stored, location, editOptions: options, rebuild })) {
      await removePath(this.jobs.dirFor(id));
      const over = RebuildPrompt.build({ prompt: request.prompt, attachments: stored, location, editOptions: options, rebuild }, 0).length - KlingLimits.prompt.maxLength;
      throw new ValidationError(`With these options${location ? ' and this location' : ''} the prompt is ${over} characters too long for Kling; shorten the change.`);
    }
    await copyFile(origin.video, destination);
    await copyFile(output, previous);
    await copyFile(characterPicture, stored[attachments.length]!.path);
    if (origin.targetImage) await copyFile(origin.targetImage, stored[stored.length - 1]!.path);
    await Promise.all(attachments.map((file, i) => rename(file.tempPath, stored[i]!.path)));

    const base = source.input;
    const wanted = request.resolution ?? base.resolution;
    // Fall back to what the model renders (4.0 Flash is 720p only).
    const resolution = spec.resolutions.includes(wanted) ? wanted : spec.resolutions[0]!;
    const job = Job.create(
      {
        title: request.title || `${thread[0]!.title} · ${location && !request.prompt ? `in ${location.name}` : `edit ${earlier.length + 1}`}`.slice(0, 120),
        video: { kind: 'file', path: destination, originalName: `${thread[0]!.title} (original video)${path.extname(destination)}` },
        characterId: base.characterId,
        prompt: request.prompt,
        orientation: base.orientation,
        resolution,
        audio: request.audio ?? base.audio,
        background: 'video',
        editOf: { jobId: source.id, title: base.title, thread: this.editThread(source) },
        editModel: request.model,
        ...(stored.length ? { attachments: stored } : {}),
        ...(location ? { location } : {}),
        ...(options ? { editOptions: options } : {}),
        rebuild,
      },
      id,
    );
    return this.persistAndQueue(job);
  }

  /**
   * Saves a video-editor timeline as a new job that renders it. Every clip's
   * media (other jobs' videos, uploaded files) is copied into the new job, so
   * the cut can be rendered again and reopened after its sources are deleted.
   * `uploads` holds the files the request carried, by the key their `upload`
   * sources use; `textImages` the drawn text layers, by text id.
   */
  async createCut(sourceId: string, raw: unknown, uploads: Record<string, UploadedFile> = {}, textImages: Record<string, UploadedFile> = {}): Promise<JobSnapshot> {
    const parsed = CutProjectSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid timeline', { issues: parsed.error.issues });
    const project: CutProject = { ...parsed.data, files: [] };
    if (cutDuration(project) > CUT_LIMITS.maxDurationSec) throw new ValidationError(`The timeline is longer than ${CUT_LIMITS.maxDurationSec / 60} minutes`);
    const source = this.jobs.get(sourceId);

    const id = randomUUID();
    const inputs = await ensureDir(path.join(this.jobs.dirFor(id), 'inputs'));
    try {
      const saved = new Map<string, number>();
      const save = async (src: CutSource, kind: 'video' | 'audio'): Promise<CutSource> => {
        const key = JSON.stringify(src);
        let index = saved.get(key);
        if (index === undefined) {
          index = project.files.length;
          const { from, name, move } = await this.cutSourceFile(src, uploads);
          const destination = path.join(inputs, `${kind === 'audio' ? 'music' : 'clip'}-${index + 1}${path.extname(from).toLowerCase() || (kind === 'audio' ? '.m4a' : '.mp4')}`);
          // Clone on APFS (instant, no extra space) and fall back to a plain copy elsewhere.
          if (move) await rename(from, destination);
          else await copyFile(from, destination, fsConstants.COPYFILE_FICLONE);
          project.files.push({ path: destination, name, kind });
          saved.set(key, index);
        }
        return { kind: 'stored', jobId: id, index };
      };
      for (const clip of project.clips) clip.source = await save(clip.source, 'video');
      if (project.music) project.music.source = await save(project.music.source, 'audio');
      for (const [i, text] of project.texts.entries()) {
        const image = textImages[text.id];
        if (!image) throw new ValidationError(`The text “${text.text.slice(0, 30)}” was not drawn; save again`);
        const destination = path.join(inputs, `text-${i + 1}.png`);
        await rename(image.tempPath, destination);
        text.image = destination;
      }
    } catch (error) {
      await removePath(this.jobs.dirFor(id));
      throw error;
    }

    const base = source.input;
    const rootTitle = base.title.replace(/ · cut( \d+)?$/, '');
    const cuts = this.jobs.list().filter((j) => j.input.cutOf && j.input.title.startsWith(`${rootTitle} · cut`)).length;
    const first = project.files[0]!;
    const job = Job.create(
      {
        title: `${rootTitle} · cut${cuts ? ` ${cuts + 1}` : ''}`.slice(0, 120),
        video: { kind: 'file', path: first.path, originalName: first.name },
        characterId: base.characterId,
        orientation: base.orientation,
        resolution: project.resolution,
        audio: base.audio,
        background: 'video',
        cut: project,
        cutOf: { jobId: source.id, title: base.title },
      },
      id,
    );
    return this.persistAndQueue(job);
  }

  /** Where a timeline source's file is now; `move` when it is an upload that can simply be moved in. */
  private async cutSourceFile(src: CutSource, uploads: Record<string, UploadedFile>): Promise<{ from: string; name: string; move: boolean }> {
    if (src.kind === 'upload') {
      const file = uploads[src.key];
      if (!file) throw new ValidationError('A file added to the timeline was not uploaded; add it again');
      return { from: file.tempPath, name: file.originalName, move: true };
    }
    const job = this.jobs.get(src.jobId);
    if (src.kind === 'stored') {
      const file = job.input.cut?.files[src.index];
      if (!file || !(await pathExists(file.path))) throw new ValidationError(`A file of “${job.input.title}” is no longer there`);
      return { from: file.path, name: file.name, move: false };
    }
    const file = src.asset === 'output' ? job.artifacts.outputPath : (job.artifacts.motionVideoPath ?? (job.input.video.kind === 'file' ? job.input.video.path : undefined));
    if (!file || !(await pathExists(file))) throw new ValidationError(`The video of “${job.input.title}” is not available`);
    return { from: file, name: `${job.input.title}${src.asset === 'source' ? ' (input)' : ''}${path.extname(file)}`, move: false };
  }

  /**
   * The conversation's original input video (the real performer) and how its
   * first video replaced them. Rebuilt edits carry a copy, so this still works
   * when earlier jobs are deleted.
   */
  private async rebuildOrigin(source: Job): Promise<{ video: string; mode: 'motion' | 'replace'; background: BackgroundSource; target?: ReplaceTarget; firstPrompt?: string; targetImage?: string }> {
    let current: Job | undefined = source;
    for (let hops = 0; current && hops < 50; hops++) {
      const i: Readonly<JobInput> = current.input;
      const usable = async (file?: string) => (file && (await pathExists(file)) ? file : undefined);
      if (i.rebuild) {
        const video = i.video.kind === 'file' ? await usable(i.video.path) : undefined;
        if (!video) break;
        return { video, mode: i.rebuild.mode, background: i.rebuild.background, target: i.rebuild.target, firstPrompt: i.rebuild.firstPrompt, targetImage: await usable(i.attachments?.find((a) => a.role === 'target')?.path) };
      }
      if (i.cut) {
        // A video made in the editor starts its own conversation: its result is the original.
        const video = await usable(current.artifacts.outputPath);
        if (!video) break;
        return { video, mode: 'motion', background: 'video' };
      }
      if (!i.editOf) {
        const video = (await usable(current.artifacts.motionVideoPath)) ?? (i.video.kind === 'file' ? await usable(i.video.path) : undefined);
        if (!video) break;
        return { video, mode: i.target ? 'replace' : 'motion', background: i.background ?? 'character', target: i.target, firstPrompt: i.prompt, targetImage: await usable(current.artifacts.targetImagePath) };
      }
      current = this.jobs.find(i.editOf.jobId);
    }
    throw new ValidationError('The original input video of this conversation is no longer here (its first job was deleted), so the edit can’t go back to it.');
  }

  /** The conversation that led to `source`, ending with it (see `EditSource.thread`). */
  private editThread(source: Job): EditTurn[] {
    const turnOf = (job: Job): EditTurn => {
      const i = job.input;
      return {
        jobId: job.id,
        title: i.title,
        mode: jobMode(i),
        ...(i.prompt ? { prompt: i.prompt } : {}),
        createdAt: job.toSnapshot().createdAt,
        ...(i.editOptions ? { editOptions: i.editOptions } : {}),
        ...(i.editOf && i.editModel ? { editModel: i.editModel } : {}),
        ...(i.attachments?.some((a) => a.role !== 'character') ? { attachmentCount: i.attachments.filter((a) => a.role !== 'character').length } : {}),
        ...(i.location ? { locationName: i.location.name } : {}),
        ...(i.rebuild ? { rebuilt: true } : {}),
      };
    };
    let earlier = source.input.editOf?.thread;
    if (!earlier) {
      // Edits made before threads were saved: rebuild from the jobs that still exist.
      earlier = [];
      let current = source.input.editOf ? this.jobs.find(source.input.editOf.jobId) : undefined;
      for (let hops = 0; current && hops < 50; hops++) {
        earlier.unshift(...(current.input.editOf?.thread ? [...current.input.editOf.thread, turnOf(current)] : [turnOf(current)]));
        if (current.input.editOf?.thread) break;
        current = current.input.editOf ? this.jobs.find(current.input.editOf.jobId) : undefined;
      }
    }
    // The first video always stays; very long conversations keep their latest turns.
    const thread = [...earlier, turnOf(source)];
    return thread.length > 60 ? [thread[0]!, ...thread.slice(-59)] : thread;
  }

  /**
   * The picture of the character as it appears in `job`'s video: the prepared
   * image of the job (or of the job it edits), else the character's current picture.
   */
  private async characterPictureFor(job: Job): Promise<string> {
    let current: Job | undefined = job;
    for (let hops = 0; current && hops < 20; hops++) {
      const prepared = current.artifacts.characterImagePath;
      if (prepared && (await pathExists(prepared))) return prepared;
      const edited = current.input.attachments?.find((a) => a.role === 'character')?.path;
      if (edited && (await pathExists(edited))) return edited;
      current = current.input.editOf ? this.jobs.find(current.input.editOf.jobId) : undefined;
    }
    const picture = this.characters.find(job.input.characterId)?.imagePath;
    if (picture && (await pathExists(picture))) return picture;
    throw new ValidationError('The character’s picture is no longer available; turn off “Keep the character’s look”.');
  }

  /** The exact prompts a new job with these settings would send, so the user sees how their words are used. */
  previewPrompts(raw: PromptPreviewRequest): PromptPreviewStep[] {
    const parsed = PromptPreviewSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError('Invalid preview request', { issues: parsed.error.issues });
    const { prompt, background, replaceOne, target, locationId } = parsed.data;
    if (replaceOne) {
      const t = target ?? { time: 0, box: { x: 0.35, y: 0.1, width: 0.3, height: 0.8 } };
      return [{ label: 'Swap the marked person for the character', engine: 'Kling video edit', text: PersonSwapPrompt.build(t, prompt) }];
    }
    const location = background === 'location' && locationId && this.locations ? this.locations.describeForJob(locationId) : undefined;
    const steps: PromptPreviewStep[] = [];
    if (background === 'video') steps.push({ label: 'Place the character into the video’s first frame', engine: 'Meshy image', text: ComposeSceneStep.prompt(prompt) });
    if (location) steps.push({ label: `Place the character into ${location.name}`, engine: 'Meshy image', text: LocationPrompt.forScene(location, prompt) });
    steps.push({ label: 'Transfer the motion to the character', engine: 'Kling Motion Control', text: MotionPrompt.build(prompt, location) });
    return steps;
  }

  async cancel(id: string): Promise<JobSnapshot> {
    const job = this.jobs.get(id);
    if (job.isTerminal) throw new ConflictError(`Job is already ${job.status}`);
    if (this.scheduler.isRunning(id)) {
      await this.scheduler.abort(id, new Error('Cancelled by user'));
      return this.get(id);
    }
    this.scheduler.dequeue(id);
    job.cancel();
    return this.persist(job);
  }

  async retry(id: string): Promise<JobSnapshot> {
    const job = this.jobs.get(id);
    job.retry();
    return this.persistAndQueue(job);
  }

  async delete(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job.isTerminal) throw new ConflictError('Cancel the job before deleting it');
    await this.jobs.delete(id);
    this.events.emit('job.deleted', { id });
  }

  /** Re-queues jobs that were interrupted by a shutdown or crash. */
  async recover(): Promise<void> {
    for (const job of this.jobs.listInterrupted()) {
      job.recover();
      await this.persist(job);
      this.scheduler.enqueue(job.id);
      this.logger.info('Recovered interrupted job', { jobId: job.id });
    }
  }

  private requireLocations(): LocationService {
    if (!this.locations) throw new ValidationError('3D locations are not available');
    return this.locations;
  }

  private async persistAndQueue(job: Job): Promise<JobSnapshot> {
    const snapshot = await this.persist(job);
    this.scheduler.enqueue(job.id);
    return snapshot;
  }

  private async persist(job: Job): Promise<JobSnapshot> {
    const snapshot = await this.jobs.save(job);
    this.events.emit('job.updated', snapshot);
    return snapshot;
  }
}

/** Removes a temporary upload that will not be used (e.g. after validation failure). */
export async function discardUpload(file?: UploadedFile): Promise<void> {
  if (file) await removePath(file.tempPath);
}
