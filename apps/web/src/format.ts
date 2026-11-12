import type { JobStatus } from '@vmc/core';

export const STATUS_LABEL: Record<JobStatus, string> = {
  queued: 'Queued',
  preparing_character: 'Preparing character',
  preparing_video: 'Preparing video',
  composing_scene: 'Placing in scene',
  uploading_assets: 'Uploading',
  submitting: 'Submitting',
  generating: 'Generating',
  downloading: 'Downloading',
  finalizing: 'Finalizing',
  succeeded: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** Stage names for jobs that replace one person (Kling video edit) where they differ. */
const REPLACE_LABEL: Partial<Record<JobStatus, string>> = {
  composing_scene: 'Marking the person',
  generating: 'Editing',
  downloading: 'Downloading & joining',
};

/** Stage names for prompt edits of a finished result. */
const EDIT_LABEL: Partial<Record<JobStatus, string>> = {
  preparing_character: 'Preparing attachments',
  generating: 'Editing',
  downloading: 'Downloading & joining',
};

export function stageLabel(status: JobStatus, input?: { target?: unknown; editOf?: unknown; attachments?: unknown[]; location?: unknown; background?: string; cut?: unknown }): string {
  if (input?.cut) return status === 'generating' ? 'Rendering the edit' : STATUS_LABEL[status];
  if (input?.editOf && status === 'preparing_character' && input.location && !input.attachments?.length) return 'Preparing location views';
  if (!input?.editOf && !input?.target && input?.background === 'location' && status === 'composing_scene') return 'Placing in 3D location';
  const labels = input?.editOf ? EDIT_LABEL : input?.target ? REPLACE_LABEL : undefined;
  return labels?.[status] ?? STATUS_LABEL[status];
}

export function statusTone(status: JobStatus): 'ok' | 'bad' | 'muted' | 'busy' {
  if (status === 'succeeded') return 'ok';
  if (status === 'failed') return 'bad';
  if (status === 'cancelled' || status === 'queued') return 'muted';
  return 'busy';
}

export function isTerminalStatus(status: JobStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

export function timeAgo(epochMs: number): string {
  const s = Math.round((Date.now() - epochMs) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(epochMs).toLocaleDateString();
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

export function bytes(n?: number): string {
  if (!n) return '—';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
