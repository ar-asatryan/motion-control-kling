import type { SerializedError } from '../../common/errors.js';
import type { AudioMode, CharacterOrientation, OutputResolution } from '../../providers/kling/types.js';
import type { VideoInfo } from '../../media/MediaProcessor.js';
import type { ActiveStage, JobStatus } from './JobStatus.js';

export type VideoSource =
  | { kind: 'file'; path: string; originalName: string }
  | { kind: 'url'; url: string };

/**
 * Where the output's background comes from. Kling keeps the scene of its
 * reference image, so `video` first re-renders the video's opening frame with
 * the character in it (Meshy) and sends that as the reference instead.
 */
export type BackgroundSource = 'video' | 'character';

export interface JobInput {
  title: string;
  video: VideoSource;
  characterId: string;
  prompt?: string;
  orientation: CharacterOrientation;
  resolution: OutputResolution;
  audio: AudioMode;
  /** Absent on jobs created before this option existed (= `character`). */
  background?: BackgroundSource;
}

/** Checkpointed outputs of each stage. Their presence lets a job resume where it stopped. */
export interface JobArtifacts {
  characterImagePath?: string;
  sourceVideoInfo?: VideoInfo;
  /** Opening frame of the motion video (scene to place the character in). */
  firstFramePath?: string;
  /** In-flight Meshy task, so a restart resumes instead of paying twice. */
  sceneTaskId?: string;
  /** Character re-rendered into the video's first frame; sent to Kling instead of the raw character image. */
  sceneImagePath?: string;
  motionVideoPath?: string;
  motionVideoInfo?: VideoInfo;
  /** URL Kling fetches the motion video from. */
  motionVideoUrl?: string;
  motionVideoUrlExpiresAt?: number;
  /** URL of the character image, or `base64` when it is sent inline. */
  characterImageRef?: string;
  remoteKeys?: string[];
  klingTaskId?: string;
  klingExternalId?: string;
  resultUrl?: string;
  outputPath?: string;
  posterPath?: string;
  outputInfo?: VideoInfo;
}

export interface JobLogEntry {
  at: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface JobHistoryEntry {
  status: JobStatus;
  at: number;
  note?: string;
}

export interface JobError extends SerializedError {
  stage: ActiveStage | 'queued';
  retryable: boolean;
}

export interface JobSnapshot {
  id: string;
  status: JobStatus;
  input: JobInput;
  artifacts: JobArtifacts;
  progress: number;
  stageMessage?: string;
  attempt: number;
  error?: JobError;
  history: JobHistoryEntry[];
  logs: JobLogEntry[];
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
}
