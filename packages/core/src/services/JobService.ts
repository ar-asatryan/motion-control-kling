import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ConflictError, ValidationError } from '../common/errors.js';
import { ensureDir, removePath } from '../common/fs.js';
import type { Logger } from '../common/Logger.js';
import { Job } from '../domain/job/Job.js';
import type { JobInput, JobSnapshot } from '../domain/job/types.js';
import { KlingLimits } from '../providers/kling/types.js';
import type { CharacterRepository, JobRepository } from '../repositories/repositories.js';
import type { AppEventBus } from './events.js';
import type { JobScheduler } from './JobScheduler.js';

export const CreateJobSchema = z.object({
  title: z.string().trim().max(120).optional(),
  characterId: z.string().uuid(),
  prompt: z.string().trim().max(KlingLimits.prompt.maxLength).optional(),
  orientation: z.enum(['image', 'video']).default('video'),
  resolution: z.enum(['720p', '1080p']).default('1080p'),
  audio: z.enum(['original', 'off']).default('original'),
  background: z.enum(['video', 'character']).default('video'),
  videoUrl: z.string().url().optional(),
});

export type CreateJobRequest = z.input<typeof CreateJobSchema>;

export interface UploadedFile {
  /** Temporary path the transport layer streamed the upload to. */
  tempPath: string;
  originalName: string;
}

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
    if (request.background === 'video' && !this.canComposeScenes()) {
      throw new ValidationError('Keeping the video’s background needs a Meshy API key (it places your character into the video’s scene). Add it in Settings, or set Background to “Character photo”.');
    }

    const videoName = path.parse(videoFile ? videoFile.originalName : new URL(request.videoUrl!).pathname).name || 'video';
    const title = request.title || `${character.name} × ${videoName}`;

    // The id is allocated first because the uploaded file lives inside the job's directory.
    const id = randomUUID();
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
        background: request.background,
      },
      id,
    );
    return this.persistAndQueue(job);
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
