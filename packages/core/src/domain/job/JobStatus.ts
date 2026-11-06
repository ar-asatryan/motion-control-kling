/** Lifecycle of a motion-control job. Active stages run in this exact order. */
export const ACTIVE_STAGES = [
  'preparing_character',
  'preparing_video',
  'composing_scene',
  'uploading_assets',
  'submitting',
  'generating',
  'downloading',
  'finalizing',
] as const;

export type ActiveStage = (typeof ACTIVE_STAGES)[number];
export type TerminalStatus = 'succeeded' | 'failed' | 'cancelled';
export type JobStatus = 'queued' | ActiveStage | TerminalStatus;

export const TERMINAL_STATUSES: readonly TerminalStatus[] = ['succeeded', 'failed', 'cancelled'];

/** Share of overall progress (0–100) each stage spans: [start, end]. */
export const STAGE_PROGRESS: Record<ActiveStage, readonly [number, number]> = {
  preparing_character: [0, 4],
  preparing_video: [4, 10],
  composing_scene: [10, 22],
  uploading_assets: [22, 25],
  submitting: [25, 28],
  generating: [28, 92],
  downloading: [92, 98],
  finalizing: [98, 100],
};

export const STAGE_LABELS: Record<JobStatus, string> = {
  queued: 'Queued',
  preparing_character: 'Preparing character',
  preparing_video: 'Preparing motion video',
  composing_scene: 'Placing character in scene',
  uploading_assets: 'Uploading assets',
  submitting: 'Submitting to Kling',
  generating: 'Generating video',
  downloading: 'Downloading result',
  finalizing: 'Finalizing',
  succeeded: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export function isTerminal(status: JobStatus): status is TerminalStatus {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function isActiveStage(status: JobStatus): status is ActiveStage {
  return (ACTIVE_STAGES as readonly string[]).includes(status);
}

/**
 * Transition table. Stages may only move forward (skipping stages whose
 * checkpoint is already satisfied is allowed); any non-terminal state may fail
 * or be cancelled; failed/cancelled jobs may be re-queued for a retry; an
 * interrupted active job may be re-queued on recovery.
 */
export function canTransition(from: JobStatus, to: JobStatus): boolean {
  if (from === to) return false;
  if (from === 'succeeded') return false;
  if (from === 'failed' || from === 'cancelled') return to === 'queued';
  if (to === 'failed' || to === 'cancelled') return true;
  if (to === 'queued') return isActiveStage(from);
  if (to === 'succeeded') return from === 'finalizing';
  if (!isActiveStage(to)) return false;
  if (from === 'queued') return true;
  return ACTIVE_STAGES.indexOf(to) > ACTIVE_STAGES.indexOf(from as ActiveStage);
}
