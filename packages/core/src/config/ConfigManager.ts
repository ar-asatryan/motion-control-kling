import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { AppConfigSchema, configFromEnv, deepMerge, prune, type AppConfig } from './AppConfig.js';
import { ValidationError } from '../common/errors.js';
import { pathExists, readJson, writeJsonAtomic } from '../common/fs.js';
import { TypedEventEmitter } from '../common/TypedEventEmitter.js';
import type { UploadsStatus } from '../storage/AssetStorage.js';

/**
 * The subset of configuration a user may change at runtime from the UI.
 * For secrets: `undefined` leaves the value unchanged, `''` clears it.
 */
export const SettingsPatchSchema = z
  .object({
    kling: z
      .object({
        apiKey: z.string().optional(),
        baseUrl: z.string().url().optional(),
        motionControlPath: z.string().startsWith('/').optional(),
      })
      .strict()
      .optional(),
    meshy: z
      .object({
        apiKey: z.string().optional(),
        imageModel: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    openai: z
      .object({
        apiKey: z.string().optional(),
        model: z.string().trim().min(1).optional(),
      })
      .strict()
      .optional(),
    storage: z
      .object({
        endpoint: z.string().optional(),
        region: z.string().optional(),
        bucket: z.string().optional(),
        accessKeyId: z.string().optional(),
        secretAccessKey: z.string().optional(),
        forcePathStyle: z.boolean().optional(),
        publicBaseUrl: z.string().optional(),
      })
      .strict()
      .optional(),
    pipeline: z
      .object({
        maxConcurrentJobs: z.number().int().min(1).max(32).optional(),
        encoderWorkers: z.number().int().min(0).max(16).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

export interface SecretState {
  isSet: boolean;
  hint: string | null;
}

/** Config as exposed to clients — secrets are never returned in clear text. */
export interface PublicConfig {
  kling: { apiKey: SecretState; baseUrl: string; motionControlPath: string };
  meshy: { apiKey: SecretState; imageModel: string };
  openai: { apiKey: SecretState; model: string };
  storage: {
    endpoint: string | null;
    region: string;
    bucket: string | null;
    accessKeyId: SecretState;
    secretAccessKey: SecretState;
    forcePathStyle: boolean;
    publicBaseUrl: string | null;
    isConfigured: boolean;
  };
  pipeline: { maxConcurrentJobs: number; encoderWorkers: number; encoderWorkersAuto: number };
  dataDir: string;
}

/** Everything the UI needs about settings: config plus live capability status. */
export interface PublicSettings extends PublicConfig {
  uploads: UploadsStatus;
}

interface ConfigEvents {
  changed: AppConfig;
}

/**
 * Owns the effective configuration: environment defaults overlaid with the
 * user's persisted settings file. Components receive `() => config` getters so
 * runtime changes (e.g. a new API key entered in the UI) apply immediately.
 */
export class ConfigManager extends TypedEventEmitter<ConfigEvents> {
  private current: AppConfig;

  private constructor(
    private readonly envLayer: Record<string, unknown>,
    private overrides: Record<string, unknown>,
    private readonly settingsFile: string,
  ) {
    super();
    this.current = ConfigManager.resolve(envLayer, overrides);
  }

  static async load(options: { env?: NodeJS.ProcessEnv; dataDir?: string } = {}): Promise<ConfigManager> {
    const envLayer = configFromEnv(options.env ?? process.env);
    const dataDir = path.resolve(options.dataDir ?? (envLayer.dataDir as string | undefined) ?? path.join(process.cwd(), '.data'));
    envLayer.dataDir = dataDir;
    const settingsFile = path.join(dataDir, 'settings.json');
    const overrides = (await pathExists(settingsFile)) ? await readJson<Record<string, unknown>>(settingsFile) : {};
    return new ConfigManager(envLayer, overrides, settingsFile);
  }

  get(): AppConfig {
    return this.current;
  }

  /** Validates, persists and broadcasts a settings change. */
  async update(rawPatch: unknown): Promise<AppConfig> {
    const parsed = SettingsPatchSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new ValidationError('Invalid settings', { issues: parsed.error.issues });
    }
    const nextOverrides = deepMerge(this.overrides, prune(parsed.data) as Record<string, unknown>);
    const next = ConfigManager.resolve(this.envLayer, nextOverrides);
    this.overrides = nextOverrides;
    this.current = next;
    await writeJsonAtomic(this.settingsFile, this.overrides);
    this.emit('changed', next);
    return next;
  }

  toPublic(): PublicConfig {
    const c = this.current;
    return {
      kling: { apiKey: secret(c.kling.apiKey), baseUrl: c.kling.baseUrl, motionControlPath: c.kling.motionControlPath },
      meshy: { apiKey: secret(c.meshy.apiKey), imageModel: c.meshy.imageModel },
      openai: { apiKey: secret(c.openai.apiKey), model: c.openai.model },
      storage: {
        endpoint: c.storage.endpoint ?? null,
        region: c.storage.region,
        bucket: c.storage.bucket ?? null,
        accessKeyId: secret(c.storage.accessKeyId),
        secretAccessKey: secret(c.storage.secretAccessKey),
        forcePathStyle: c.storage.forcePathStyle,
        publicBaseUrl: c.storage.publicBaseUrl ?? null,
        isConfigured: Boolean(c.storage.bucket && c.storage.accessKeyId && c.storage.secretAccessKey),
      },
      pipeline: { maxConcurrentJobs: c.pipeline.maxConcurrentJobs, encoderWorkers: c.pipeline.encoderWorkers, encoderWorkersAuto: autoEncoderWorkers() },
      dataDir: c.dataDir,
    };
  }

  private static resolve(envLayer: Record<string, unknown>, overrides: Record<string, unknown>): AppConfig {
    const merged = deepMerge(
      { server: {}, kling: {}, meshy: {}, openai: {}, storage: {}, tunnel: {}, pipeline: {}, media: {} },
      deepMerge(envLayer, overrides),
    );
    const result = AppConfigSchema.safeParse(merged);
    if (!result.success) {
      const summary = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new ValidationError(`Invalid configuration — ${summary}`, { issues: result.error.issues });
    }
    return result.data;
  }
}

function secret(value: string | undefined): SecretState {
  if (!value) return { isSet: false, hint: null };
  return { isSet: true, hint: value.length > 8 ? `••••${value.slice(-4)}` : '••••' };
}

/** ffmpeg already spreads one encode over several cores; a third of them per encode keeps the machine responsive. */
export function autoEncoderWorkers(): number {
  const cores = os.availableParallelism?.() ?? os.cpus().length;
  return Math.min(6, Math.max(2, Math.floor(cores / 3)));
}

export function encoderWorkers(config: AppConfig): number {
  return config.pipeline.encoderWorkers || autoEncoderWorkers();
}
