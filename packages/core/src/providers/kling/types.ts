/** Wire types for the Kling Motion Control 3.0 API (https://kling.ai/document-api). */

export type CharacterOrientation = 'image' | 'video';
export type OutputResolution = '720p' | '1080p';
export type AudioMode = 'original' | 'off';
export type KlingTaskStatus = 'submitted' | 'processing' | 'succeeded' | 'failed';

export interface KlingEnvelope<T> {
  code: number;
  message: string;
  request_id: string;
  data: T;
}

export type KlingContent =
  | { type: 'prompt'; text: string }
  | { type: 'image'; url: string }
  | { type: 'video'; url: string }
  | { type: 'element'; element_id: string; id: string };

export interface KlingMotionControlBody {
  contents: KlingContent[];
  settings: {
    character_orientation: CharacterOrientation;
    audio?: AudioMode;
    resolution?: OutputResolution;
  };
  options?: {
    callback_url?: string;
    external_task_id?: string;
    watermark_info?: { enabled: boolean };
  };
}

export interface KlingTaskRef {
  id: string;
  status: KlingTaskStatus;
  create_time: number;
  update_time: number;
  external_id?: string;
}

export interface KlingVideoOutput {
  type: 'video';
  id: string;
  url: string;
  watermark_url?: string;
  duration?: string;
}

export interface KlingTask extends KlingTaskRef {
  message?: string;
  outputs?: Array<KlingVideoOutput | { type: Exclude<string, 'video'>; [key: string]: unknown }>;
}

/** Domain-level request (camelCase, validated before it reaches the wire). */
export interface MotionControlRequest {
  /** Public URL or raw base64 of the appearance reference image. */
  image: string;
  /** Publicly reachable URL of the motion reference video. */
  videoUrl: string;
  prompt?: string;
  orientation: CharacterOrientation;
  resolution: OutputResolution;
  audio: AudioMode;
  externalTaskId?: string;
  callbackUrl?: string;
}

/** Body of an Omni 3.0 task (`POST /omni-video/kling-3.0-omni`). */
export interface KlingOmniBody {
  contents: Array<
    | { type: 'prompt'; text: string }
    | { type: 'base_video' | 'feature_video'; url: string; id: string }
    | { type: 'refer_image' | 'first_frame' | 'last_frame'; url: string; id: string }
  >;
  settings: {
    resolution?: OutputResolution;
    audio?: 'native' | 'original' | 'off';
    multi_shot?: boolean;
  };
  options?: {
    external_task_id?: string;
    watermark_info?: { enabled: boolean };
  };
}

/** Kling models that can edit an existing clip (Omni "base video" edit). */
export type EditModel = 'kling-3.0-omni' | 'kling-4.0' | 'kling-4.0-flash';

export interface EditModelSpec {
  label: string;
  /** Endpoint under the API base URL. */
  path: string;
  /** Longest clip one task edits; longer videos are split into parts. */
  segmentSec: number;
  resolutions: readonly OutputResolution[];
  /** Reference images allowed next to the clip. */
  maxImages: number;
  /** Units per second of edited video (input + output billing folded in). */
  unitsPerSec: Partial<Record<OutputResolution, number>>;
  /** `settings.audio` to send; 4.x has no "off", so it keeps the clip's own audio. */
  audio: 'off' | 'original';
  /** Resource pack the model draws from. */
  pack: 'general' | 'flagship';
}

/** From kling.ai/document-api (Omni video pages) and kling.ai/dev/pricing. */
export const KlingEditModels: Record<EditModel, EditModelSpec> = {
  'kling-3.0-omni': {
    label: 'Kling 3.0 Omni', path: '/omni-video/kling-3.0-omni', segmentSec: 15, resolutions: ['1080p', '720p'], maxImages: 4,
    unitsPerSec: { '720p': 0.9, '1080p': 1.2 }, audio: 'off', pack: 'general',
  },
  // Billed on input + output seconds, so an edit costs twice the per-second rate.
  'kling-4.0': {
    label: 'Kling 4.0', path: '/omni-video/kling-4.0', segmentSec: 30, resolutions: ['1080p', '720p'], maxImages: 10,
    unitsPerSec: { '720p': 1.2, '1080p': 1.8 }, audio: 'original', pack: 'flagship',
  },
  'kling-4.0-flash': {
    label: 'Kling 4.0 Flash', path: '/omni-video/kling-4.0-flash', segmentSec: 20, resolutions: ['720p'], maxImages: 10,
    unitsPerSec: { '720p': 0.8 }, audio: 'original', pack: 'flagship',
  },
};

export const DEFAULT_EDIT_MODEL: EditModel = 'kling-3.0-omni';

/** Change an existing clip as the prompt says (Omni "base video" edit). The clip is `@video_1`. */
export interface VideoEditRequest {
  /** Defaults to Kling 3.0 Omni. */
  model?: EditModel;
  /** Publicly reachable URL of the clip to edit (3–15.5 s). */
  videoUrl: string;
  /** URLs or raw base64 images, referred to in the prompt as `@image_1`, `@image_2`, … (max 4). */
  referenceImages?: string[];
  prompt: string;
  resolution: OutputResolution;
  externalTaskId?: string;
}

/** Replace one person in an existing clip, keeping everything else (Omni "base video" edit). */
export interface PersonSwapRequest {
  /** Publicly reachable URL of the clip to edit (3–15.5 s). */
  videoUrl: string;
  /** URL or raw base64 of the character who takes the person's place. */
  characterImage: string;
  /** URL or raw base64 of a crop showing which person to replace. */
  targetImage: string;
  prompt: string;
  resolution: OutputResolution;
  externalTaskId?: string;
}

/** Input limits published by Kling for Motion Control 3.0. */
export const KlingLimits = {
  image: {
    formats: ['.jpg', '.jpeg', '.png'],
    maxBytes: 50 * 1024 * 1024,
    minSide: 300,
    /** width / height must be within [1/2.5, 2.5]. */
    minAspect: 1 / 2.5,
    maxAspect: 2.5,
  },
  video: {
    formats: ['.mp4', '.mov'],
    maxBytes: 100 * 1024 * 1024,
    minDurationSec: 3,
    maxDurationSec: { image: 10, video: 30 } satisfies Record<CharacterOrientation, number>,
    minSide: 340,
    maxSide: 3850,
  },
  prompt: { maxLength: 2500 },
  /** Omni 3.0 base-video edit. */
  omniVideo: {
    minDurationSec: 3,
    maxDurationSec: 15.5,
    /** Longer clips are split into parts of at most this length. */
    segmentSec: 15,
    minSide: 700,
    maxSide: 4553,
    maxPixels: 8_294_400,
    /** width / height */
    minAspect: 0.4,
    maxAspect: 2,
    minFps: 24,
    maxFps: 60,
    maxBytes: 200 * 1024 * 1024,
  },
} as const;

/** One prepaid resource pack from `GET /account/costs`. Quantities are Kling "units". */
export interface KlingResourcePack {
  resource_pack_name: string;
  resource_pack_id: string;
  resource_pack_type: string;
  total_quantity: number;
  remaining_quantity: number;
  purchase_time: number;
  effective_time: number;
  invalid_time: number;
  /** e.g. `online`, `runOut`, `expired`, `toBeOnline`. */
  status: string;
  /** e.g. `general`, `flagship`. */
  resource_pack_tier?: string;
  resource_pack_applicable_models?: string;
}

/** One charge from `POST /account/billing/package` (real time, unlike pack balances). */
export interface KlingDeduction {
  package_id: string;
  /** `video`, `image` or `try-on`. */
  product_type: string;
  task_id: string;
  product_function?: string;
  model_name?: string;
  resolution?: string;
  duration?: string | null;
  /** Epoch ms, as a string. */
  deduction_time: string;
  unit_before_deduction: number;
  deduction_amount: number;
  unit_after_deduction: number;
}

export interface KlingDeductionPage {
  result?: { detail?: KlingDeduction[]; count?: number };
  next_cursor?: string;
  has_more?: boolean;
}

/* ---------- Image generation (`/v1/images/generations`) ---------- */

export type KlingImageAspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '3:4' | '3:2' | '2:3' | '21:9';
export type KlingImageResolution = '1k' | '2k';
export type KlingImageTaskStatus = 'submitted' | 'processing' | 'succeed' | 'failed';

export interface KlingImageRequest {
  prompt: string;
  negativePrompt?: string;
  /** Raw base64 (no data: prefix) or a public URL. */
  image?: string;
  /** `subject` keeps the character's features, `face` only the face. */
  imageReference?: 'subject' | 'face';
  aspectRatio: KlingImageAspectRatio;
  resolution: KlingImageResolution;
  modelName?: string;
  externalTaskId?: string;
}

export interface KlingImageTask {
  task_id: string;
  task_status: KlingImageTaskStatus;
  task_status_msg?: string;
  /** Units charged, as a string. */
  final_unit_deduction?: string;
  created_at: number;
  updated_at: number;
  task_info?: { external_task_id?: string };
  task_result?: { images?: Array<{ index: number; url: string }> };
}

/**
 * Motion Control 3.0 list prices in units per started second of output,
 * as observed on the account's deduction history (e.g. 19 s at 1080p = 22.8).
 */
export const KlingPricing = {
  motionControl: { '720p': 0.9, '1080p': 1.2 } satisfies Record<OutputResolution, number>,
  /** Omni 3.0 with a reference video and no native audio (kling.ai/dev/pricing). */
  omniEdit: { '720p': 0.9, '1080p': 1.2 } satisfies Record<OutputResolution, number>,
} as const;
