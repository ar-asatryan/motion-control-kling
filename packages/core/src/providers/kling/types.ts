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
} as const;
