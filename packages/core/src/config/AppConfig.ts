import { z } from 'zod';

const optionalString = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined));

const bool = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((v) => (typeof v === 'boolean' ? v : v === undefined ? undefined : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

export const AppConfigSchema = z.object({
  dataDir: z.string().min(1),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  server: z.object({
    host: z.string().default('127.0.0.1'),
    port: z.coerce.number().int().min(0).max(65_535).default(8787),
    /** Upload ceiling for raw user files before normalisation (bytes). */
    maxUploadBytes: z.coerce.number().int().positive().default(1024 * 1024 * 1024),
  }),
  kling: z.object({
    apiKey: optionalString,
    baseUrl: z.string().url().default('https://api-singapore.klingai.com'),
    /** Create-task route; configurable so future model versions need no code change. */
    motionControlPath: z.string().default('/motion-control/kling-3.0'),
    tasksPath: z.string().default('/tasks'),
    /** Omni video edit (replace one person in an existing video). */
    omniPath: z.string().default('/omni-video/kling-3.0-omni'),
    /** Image generation (character design). */
    imagePath: z.string().default('/v1/images/generations'),
    imageModel: z.string().default('kling-v3'),
    requestTimeoutMs: z.coerce.number().int().positive().default(60_000),
  }),
  meshy: z.object({
    apiKey: optionalString,
    baseUrl: z.string().url().default('https://api.meshy.ai/openapi'),
    imageModel: z.string().default('nano-banana-pro'),
    requestTimeoutMs: z.coerce.number().int().positive().default(60_000),
  }),
  /** OpenAI (GPT) — writes prompts from rough ideas. Optional. */
  openai: z.object({
    apiKey: optionalString,
    model: z.string().trim().min(1).default('gpt-5.5'),
    baseUrl: z.string().url().default('https://api.openai.com/v1'),
    requestTimeoutMs: z.coerce.number().int().positive().default(90_000),
  }),
  storage: z.object({
    endpoint: optionalString,
    region: z.string().default('auto'),
    bucket: optionalString,
    accessKeyId: optionalString,
    secretAccessKey: optionalString,
    forcePathStyle: bool.transform((v) => v ?? false),
    /** If the bucket is public (e.g. Cloudflare R2 public domain), URLs are built from this base instead of presigning. */
    publicBaseUrl: optionalString,
    urlTtlSeconds: z.coerce.number().int().min(300).max(7 * 24 * 3600).default(6 * 3600),
    keyPrefix: z.string().default('motion-control'),
  }),
  /** Fallback when no bucket is configured: share files through a Cloudflare quick tunnel. */
  tunnel: z.object({
    enabled: bool.transform((v) => v ?? true),
    cloudflaredPath: optionalString,
    /** Lifetime of each shared link; Kling fetches the video shortly after submission. */
    shareTtlSeconds: z.coerce.number().int().min(300).max(24 * 3600).default(6 * 3600),
  }),
  pipeline: z.object({
    /** Jobs in flight at once. Most of a job is waiting on Kling, so this is high; CPU work is capped separately. */
    maxConcurrentJobs: z.coerce.number().int().min(1).max(32).default(12),
    /** ffmpeg encodes at once across all jobs; 0 picks from the machine's cores. */
    encoderWorkers: z.coerce.number().int().min(0).max(16).default(0),
    pollIntervalMs: z.coerce.number().int().min(1_000).default(5_000),
    generationTimeoutMs: z.coerce.number().int().min(60_000).default(45 * 60_000),
  }),
  media: z.object({
    ffmpegPath: optionalString,
    ffprobePath: optionalString,
    /** Long side cap applied when re-encoding the motion video. */
    maxVideoLongSide: z.coerce.number().int().min(720).max(3840).default(1920),
  }),
});

export type AppConfig = z.output<typeof AppConfigSchema>;
export type AppConfigInput = z.input<typeof AppConfigSchema>;
export type KlingConfig = AppConfig['kling'];
export type MeshyConfig = AppConfig['meshy'];
export type OpenAiConfig = AppConfig['openai'];
export type StorageConfig = AppConfig['storage'];
export type TunnelConfig = AppConfig['tunnel'];
export type PipelineConfig = AppConfig['pipeline'];
export type MediaConfig = AppConfig['media'];

/** Maps environment variables onto the raw config shape (validation happens later). */
export function configFromEnv(env: NodeJS.ProcessEnv): Record<string, unknown> {
  return prune({
    dataDir: env.VMC_DATA_DIR,
    logLevel: env.LOG_LEVEL,
    server: {
      host: env.HOST,
      port: env.PORT,
      maxUploadBytes: env.MAX_UPLOAD_BYTES,
    },
    kling: {
      apiKey: env.KLING_API_KEY,
      baseUrl: env.KLING_BASE_URL,
      motionControlPath: env.KLING_MOTION_CONTROL_PATH,
      tasksPath: env.KLING_TASKS_PATH,
      omniPath: env.KLING_OMNI_PATH,
      imagePath: env.KLING_IMAGE_PATH,
      imageModel: env.KLING_IMAGE_MODEL,
    },
    meshy: {
      apiKey: env.MESHY_API_KEY,
      baseUrl: env.MESHY_BASE_URL,
      imageModel: env.MESHY_IMAGE_MODEL,
    },
    openai: {
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL,
      baseUrl: env.OPENAI_BASE_URL,
    },
    storage: {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      publicBaseUrl: env.S3_PUBLIC_BASE_URL,
      urlTtlSeconds: env.S3_URL_TTL_SECONDS,
      keyPrefix: env.S3_KEY_PREFIX,
    },
    tunnel: {
      enabled: env.STORAGE_TUNNEL,
      cloudflaredPath: env.CLOUDFLARED_PATH,
      shareTtlSeconds: env.TUNNEL_SHARE_TTL_SECONDS,
    },
    pipeline: {
      maxConcurrentJobs: env.MAX_CONCURRENT_JOBS,
      encoderWorkers: env.ENCODER_WORKERS,
      pollIntervalMs: env.POLL_INTERVAL_MS,
      generationTimeoutMs: env.GENERATION_TIMEOUT_MS,
    },
    media: {
      ffmpegPath: env.FFMPEG_PATH,
      ffprobePath: env.FFPROBE_PATH,
      maxVideoLongSide: env.MAX_VIDEO_LONG_SIDE,
    },
  });
}

/** Removes `undefined` leaves so defaults apply and deep merges stay clean. */
export function prune<T>(value: T): T {
  if (Array.isArray(value) || value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[key] = prune(v);
  }
  return out as T;
}

export function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    if (isPlainObject(current) && isPlainObject(value)) {
      out[key] = deepMerge(current, value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
