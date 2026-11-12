import type { CutProject } from './cut.js';
import type { SerializedError } from '../../common/errors.js';
import type { AudioMode, CharacterOrientation, EditModel, OutputResolution } from '../../providers/kling/types.js';
import type { VideoInfo } from '../../media/MediaProcessor.js';
import type { ActiveStage, JobStatus } from './JobStatus.js';

export type VideoSource =
  | { kind: 'file'; path: string; originalName: string }
  | { kind: 'url'; url: string };

/**
 * Where the output's background comes from. Kling keeps the scene of its
 * reference image, so `video` first re-renders the video's opening frame with
 * the character in it (Meshy) and sends that as the reference instead.
 * `location` does the same with a view of a 3D location (see `JobLocation`).
 */
export type BackgroundSource = 'video' | 'character' | 'location';

/** A rectangle in relative frame coordinates (0–1, origin top-left). */
export interface FrameBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The one person to replace when the video shows several. Everyone else keeps
 * their own look and movement (Kling Omni video edit instead of Motion Control).
 */
export interface ReplaceTarget {
  /** Second of the source video the box was drawn on. */
  time: number;
  /** Where that person is at `time`. */
  box: FrameBox;
  /** Optional words that tell the person apart ("man in the red jacket"). */
  description?: string;
}

/** The finished job whose result an `edit` job changes. */
export interface EditSource {
  jobId: string;
  /** That job's title when the edit was made (it may be renamed or deleted later). */
  title: string;
  /**
   * The conversation so far, oldest first and ending with the edited job: the
   * first video and every change asked since. Frozen here so the history
   * survives earlier jobs being deleted. Absent on edits made before it existed.
   */
  thread?: EditTurn[];
}

/**
 * An edit that goes back to the original input video (the real performer)
 * every time, so motion always comes from it and changes never pile up
 * artifacts. Kling takes one video per task, so the result being improved
 * comes along as a picture (`look` attachment) and the conversation as text.
 */
export interface EditRebuild {
  /** Copy of the result being improved: its look, and the seconds outside the edited range. */
  previousVideoPath: string;
  /** How the first video replaced the performer; the rebuild does the same. */
  mode: 'motion' | 'replace';
  background: BackgroundSource;
  target?: ReplaceTarget;
  /** The first video's Studio prompt (details about the character). */
  firstPrompt?: string;
  /** Changes asked before this one, oldest first. */
  earlier: string[];
}

/** One message of an edit conversation: what was asked, and the job that answered it. */
export interface EditTurn {
  jobId: string;
  title: string;
  mode: JobMode;
  /** The Studio prompt for the first video, the change for an edit. */
  prompt?: string;
  createdAt: number;
  editOptions?: EditOptions;
  editModel?: EditModel;
  /** Images attached to the change (the character picture not counted). */
  attachmentCount?: number;
  locationName?: string;
  /** Rebuilt from the original input video (see `EditRebuild`). */
  rebuilt?: boolean;
}

/**
 * `motion`: the character performs the video's motion (Motion Control).
 * `replace`: swap one person in place. `edit`: change a finished result as the prompt says.
 */
export type JobMode = 'motion' | 'replace' | 'edit' | 'cut';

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
  /** Set when only one person should be replaced (see `ReplaceTarget`). */
  target?: ReplaceTarget;
  /** Set when this job edits an earlier result; `prompt` then says what to change. */
  editOf?: EditSource;
  /** Model for `edit` jobs (absent = Kling 3.0 Omni). */
  editModel?: EditModel;
  /** Images attached to an edit, sent as `@image_1`, `@image_2`, … in order. */
  attachments?: Attachment[];
  /** Finer control over an edit: what may change, what must stay, and which seconds. */
  editOptions?: EditOptions;
  /** Set when an edit is rebuilt from the conversation's original input video (`video`). */
  rebuild?: EditRebuild;
  /** 3D location the video takes place in (edit jobs, and `background: 'location'`). */
  location?: JobLocation;
  /** Set when the video was made in the video editor; the timeline that renders it. */
  cut?: CutProject;
  /** The job the editor was opened from (cut jobs). */
  cutOf?: { jobId: string; title: string };
}

/**
 * A 3D location as a job uses it, frozen when the job is created: the views are
 * copied into the job's folder, so retries and every part of a long video see
 * exactly the same place even if the location is changed or deleted later.
 */
export interface JobLocation {
  locationId: string;
  name: string;
  description: string;
  /** Things that must stay the same in every frame. */
  keep: string[];
  /** The location's lighting, in words. */
  lighting: string;
  /** Rendered views, sent in this order (the first one is the main camera angle). */
  views: Array<{ name: string; path: string }>;
}

/** A file the user attached to an edit, stored in the job's inputs folder. */
export interface Attachment {
  path: string;
  name: string;
  /**
   * `character`: the job's character picture, sent so the character keeps looking like themselves.
   * `look`: the previous result (a video); a frame of it shows Kling how the video looks now.
   * `target`: who to replace, when the first video swapped one person among several.
   */
  role?: 'character' | 'look' | 'target';
}

/** What an edit is allowed to change. */
export type EditScope = 'anything' | 'character' | 'background' | 'style';
/** Things an edit must leave exactly as they are. */
export type EditKeep = 'motion' | 'identity' | 'outfit' | 'camera' | 'lighting' | 'background' | 'others';

export interface EditOptions {
  scope: EditScope;
  keep: EditKeep[];
  /** What must not appear. */
  avoid?: string;
  /** Edit only these seconds; the rest of the video stays untouched. */
  range?: { startSec: number; endSec: number };
}

export function jobMode(input: Pick<JobInput, 'target' | 'editOf' | 'cut'>): JobMode {
  return input.cut ? 'cut' : input.editOf ? 'edit' : input.target ? 'replace' : 'motion';
}

/** One ≤15 s part of the video, edited by its own Kling task (`replace` and `edit` modes). */
export interface VideoSegment {
  index: number;
  startSec: number;
  durationSec: number;
  path: string;
  url?: string;
  urlExpiresAt?: number;
  taskId?: string;
  resultUrl?: string;
  outputPath?: string;
  /** Units Kling charged for this part, when reported. */
  cost?: number;
  /** Outside the edited time range: used as it is, never sent to Kling. */
  kept?: boolean;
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
  /** Crop of the person to replace (`replace` mode). */
  targetImagePath?: string;
  /** URL of that crop, or `base64` when sent inline. */
  targetImageRef?: string;
  /** Attachments converted to Kling-ready JPEGs, in order (`edit` mode). */
  attachmentImagePaths?: string[];
  /** Their URLs, or `base64` when sent inline. */
  attachmentImageRefs?: string[];
  /** Location views converted to Kling-ready JPEGs, in order (`edit` mode). */
  locationImagePaths?: string[];
  /** Their URLs, or `base64` when sent inline. */
  locationImageRefs?: string[];
  /** Parts of the video edited separately (`replace` mode). */
  segments?: VideoSegment[];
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
