import path from 'node:path';
import { ConsoleLogger, type Logger } from './common/Logger.js';
import { ensureDir } from './common/fs.js';
import type { AppConfig } from './config/AppConfig.js';
import { ConfigManager, encoderWorkers } from './config/ConfigManager.js';
import { ResourcePool } from './services/ResourcePool.js';
import { FFmpegToolchain } from './media/FFmpegToolchain.js';
import { MediaProcessor } from './media/MediaProcessor.js';
import { MotionControlPipeline } from './pipeline/MotionControlPipeline.js';
import { RenderCutStep } from './pipeline/cutSteps.js';
import {
  AwaitGenerationStep,
  ComposeSceneStep,
  DownloadResultStep,
  FinalizeStep,
  PrepareCharacterStep,
  PrepareVideoStep,
  SubmitTaskStep,
  UploadAssetsStep,
} from './pipeline/steps.js';
import {
  AwaitSwapTasksStep,
  MarkTargetStep,
  PrepareAttachmentsStep,
  PrepareEditVideoStep,
  SkipStep,
  StitchResultStep,
  SubmitSwapTasksStep,
  UploadEditAssetsStep,
} from './pipeline/replaceSteps.js';
import { KlingClient } from './providers/kling/KlingClient.js';
import { MeshyClient } from './providers/meshy/MeshyClient.js';
import { PromptWriter } from './providers/openai/PromptWriter.js';
import { OpenAiUsageLedger } from './services/openai/OpenAiUsageLedger.js';
import { CharacterRepository, JobRepository, LocationRepository } from './repositories/repositories.js';
import { LocationService } from './services/LocationService.js';
import { CharacterService } from './services/CharacterService.js';
import { CreditsService } from './services/CreditsService.js';
import { AppEventBus } from './services/events.js';
import { JobScheduler } from './services/JobScheduler.js';
import { JobService } from './services/JobService.js';
import type { PublicSettings } from './config/ConfigManager.js';
import { AssetStorageRouter } from './storage/AssetStorageRouter.js';
import { S3AssetStorage } from './storage/S3AssetStorage.js';
import { TunnelAssetStorage } from './storage/TunnelAssetStorage.js';

export interface DiagnosticCheck {
  ok: boolean;
  detail: string;
}

export interface Diagnostics {
  ffmpeg: DiagnosticCheck;
  kling: DiagnosticCheck;
  meshy: DiagnosticCheck;
  openai: DiagnosticCheck;
  storage: DiagnosticCheck;
  scheduler: { running: number; queued: number; encoders: { active: number; waiting: number; size: number } };
}

export interface CreateAppOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
}

/**
 * Composition root. Wires every collaborator together once and exposes the
 * application services consumed by the transports (HTTP API, Electron).
 */
export class MotionControlApp {
  readonly events = new AppEventBus();
  readonly jobs: JobService;
  readonly characters: CharacterService;
  readonly credits: CreditsService;
  readonly locations: LocationService;
  /** "Write with GPT": turns rough ideas into prompts. */
  readonly prompts: PromptWriter;
  readonly uploadsDir: string;

  private readonly scheduler: JobScheduler;
  private readonly encoders: ResourcePool;
  private readonly storage: AssetStorageRouter;
  private readonly ffmpeg: FFmpegToolchain;
  private readonly kling: KlingClient;
  private readonly meshy: MeshyClient;
  private started = false;

  private constructor(
    readonly config: ConfigManager,
    readonly logger: Logger,
    private readonly jobRepo: JobRepository,
    private readonly characterRepo: CharacterRepository,
    locationRepo: LocationRepository,
    openaiUsage: OpenAiUsageLedger,
  ) {
    const cfg = (): AppConfig => config.get();
    this.uploadsDir = path.join(cfg().dataDir, 'uploads');

    this.ffmpeg = new FFmpegToolchain(() => cfg().media, logger);
    const media = new MediaProcessor(this.ffmpeg, () => cfg().media, logger);
    this.kling = new KlingClient(() => cfg().kling, logger);
    this.meshy = new MeshyClient(() => cfg().meshy, logger);
    this.encoders = new ResourcePool('encoders', () => encoderWorkers(cfg()));
    this.storage = new AssetStorageRouter(
      new S3AssetStorage(() => cfg().storage, logger),
      new TunnelAssetStorage(() => cfg().tunnel, logger),
      () => cfg().tunnel.enabled,
    );

    const prepareCharacter = new PrepareCharacterStep(characterRepo, media);
    const finalize = new FinalizeStep(media, this.storage);
    const pipeline = new MotionControlPipeline({
      motion: [
        prepareCharacter,
        new PrepareVideoStep(media),
        new ComposeSceneStep(this.meshy, media),
        new UploadAssetsStep(this.storage),
        new SubmitTaskStep(this.kling),
        new AwaitGenerationStep(this.kling, () => cfg().pipeline),
        new DownloadResultStep(),
        finalize,
      ],
      replace: [
        prepareCharacter,
        new PrepareEditVideoStep(media),
        new MarkTargetStep(media),
        new UploadEditAssetsStep(this.storage),
        new SubmitSwapTasksStep(this.kling),
        new AwaitSwapTasksStep(this.kling, () => cfg().pipeline),
        new StitchResultStep(media),
        finalize,
      ],
      edit: [
        new PrepareAttachmentsStep(media),
        new PrepareEditVideoStep(media),
        new SkipStep('composing_scene'),
        new UploadEditAssetsStep(this.storage),
        new SubmitSwapTasksStep(this.kling),
        new AwaitSwapTasksStep(this.kling, () => cfg().pipeline),
        new StitchResultStep(media),
        finalize,
      ],
      cut: [
        new SkipStep('preparing_character'),
        new SkipStep('preparing_video'),
        new SkipStep('composing_scene'),
        new SkipStep('uploading_assets'),
        new SkipStep('submitting'),
        new RenderCutStep(media),
        new SkipStep('downloading'),
        finalize,
      ],
    }, this.storage, this.encoders);

    this.scheduler = new JobScheduler(jobRepo, pipeline, this.events, () => cfg().pipeline.maxConcurrentJobs, logger);
    this.locations = new LocationService(locationRepo, jobRepo, this.meshy, media, this.events, logger.child({ scope: 'locations' }));
    this.jobs = new JobService(jobRepo, characterRepo, this.scheduler, this.events, logger.child({ scope: 'jobs' }), () => this.meshy.isConfigured, this.locations);
    this.characters = new CharacterService(characterRepo, jobRepo, this.meshy, this.kling, media, this.events, logger.child({ scope: 'characters' }));
    this.prompts = new PromptWriter({ config: () => cfg().openai, logger: logger.child({ scope: 'gpt' }), usage: openaiUsage });
    this.credits = new CreditsService(this.kling, this.meshy, this.events, logger.child({ scope: 'credits' }), {
      appConcurrency: () => cfg().pipeline.maxConcurrentJobs,
      meshyImageModel: () => cfg().meshy.imageModel,
      openai: { isConfigured: () => this.prompts.isConfigured, model: () => cfg().openai.model, usage: openaiUsage },
    });

    config.on('changed', () => {
      this.events.emit('settings.updated', this.publicSettings());
      this.scheduler.pump();
      this.encoders.pump();
    });
  }

  static async create(options: CreateAppOptions = {}): Promise<MotionControlApp> {
    const config = await ConfigManager.load({ env: options.env, dataDir: options.dataDir });
    const dataDir = await ensureDir(config.get().dataDir);
    const logger = options.logger ?? new ConsoleLogger(config.get().logLevel);
    const jobRepo = new JobRepository(dataDir, logger);
    const characterRepo = new CharacterRepository(dataDir, logger);
    const locationRepo = new LocationRepository(dataDir, logger);
    const openaiUsage = new OpenAiUsageLedger(OpenAiUsageLedger.fileIn(dataDir), logger.child({ scope: 'openai-usage' }));
    await Promise.all([jobRepo.init(), characterRepo.init(), locationRepo.init(), openaiUsage.load(), ensureDir(path.join(dataDir, 'uploads'))]);
    return new MotionControlApp(config, logger, jobRepo, characterRepo, locationRepo, openaiUsage);
  }

  get dataDir(): string {
    return this.config.get().dataDir;
  }

  /** Resumes interrupted work. Call once the transport is ready to broadcast events. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.characters.recover();
    await this.locations.recover();
    await this.jobs.recover();
    this.ffmpeg.version().catch((error: Error) => this.logger.warn(error.message));
    this.logger.info('Motion Control engine started', { dataDir: this.dataDir });
  }

  /** Settings for clients: config (secrets masked) plus live upload capability. */
  publicSettings(): PublicSettings {
    return { ...this.config.toPublic(), uploads: this.storage.status };
  }

  async stop(): Promise<void> {
    this.characters.shutdown();
    this.locations.shutdown();
    this.credits.shutdown();
    await this.scheduler.shutdown();
    await this.storage.close();
    this.logger.info('Motion Control engine stopped');
  }

  /** Absolute path of a job artifact, used by transports to stream media. */
  jobFile(jobId: string, asset: 'source' | 'output' | 'poster' | 'motion' | 'character' | 'scene' | 'target' | 'attachment' | 'location' | 'cutfile', index = 0): string | undefined {
    const job = this.jobRepo.get(jobId);
    const a = job.artifacts;
    switch (asset) {
      case 'source':
        return job.input.video.kind === 'file' ? job.input.video.path : undefined;
      case 'motion':
        return a.motionVideoPath;
      case 'output':
        return a.outputPath;
      case 'poster':
        return a.posterPath;
      case 'character':
        return a.characterImagePath ?? this.characterRepo.find(job.input.characterId)?.imagePath;
      case 'scene':
        return a.sceneImagePath;
      case 'target':
        return a.targetImagePath;
      case 'attachment':
        return job.input.attachments?.[index]?.path;
      case 'location':
        return job.input.location?.views[index]?.path;
      case 'cutfile':
        return job.input.cut?.files[index]?.path;
    }
  }

  async diagnostics(): Promise<Diagnostics> {
    const ffmpeg = await this.ffmpeg
      .version()
      .then((v): DiagnosticCheck => ({ ok: true, detail: v }))
      .catch((e: Error): DiagnosticCheck => ({ ok: false, detail: e.message }));

    let storage: DiagnosticCheck;
    const via = this.storage.status.via;
    if (via === 'none') {
      storage = { ok: false, detail: 'No upload method — install cloudflared or configure a bucket; until then only video URLs work' };
    } else {
      const okDetail = via === 's3' ? `Bucket "${this.config.get().storage.bucket}" reachable` : 'Cloudflare tunnel (cloudflared found) — no bucket needed';
      storage = await this.storage
        .check()
        .then((): DiagnosticCheck => ({ ok: true, detail: okDetail }))
        .catch((e: Error): DiagnosticCheck => ({ ok: false, detail: e.message }));
    }

    return {
      ffmpeg,
      kling: this.kling.isConfigured ? { ok: true, detail: 'API key set' } : { ok: false, detail: 'API key missing' },
      meshy: this.meshy.isConfigured ? { ok: true, detail: 'API key set' } : { ok: false, detail: 'API key missing (character design, background-from-video and 3D locations disabled)' },
      openai: this.prompts.isConfigured ? { ok: true, detail: `API key set · ${this.config.get().openai.model}` } : { ok: false, detail: 'API key missing (optional: “Write with GPT” disabled)' },
      storage,
      scheduler: { ...this.scheduler.stats, encoders: this.encoders.stats },
    };
  }
}
