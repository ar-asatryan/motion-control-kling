import { useMemo } from 'react';
import type { EditModel, EditOptions, EditTurn, JobSnapshot } from '@vmc/core';
import { api } from '../api/ApiClient';
import { isTerminalStatus, stageLabel, timeAgo } from '../format';
import { useAppStore } from '../state/AppStore';
import { href, jobRoute } from '../state/router';
import { Card, ProgressBar, StatusBadge } from './ui';

const SCOPE_TEXT = { anything: 'Whatever the prompt asks', character: 'Only the character', background: 'Only the background', style: 'Only the look' } as const;
const KEEP_TEXT = { motion: 'motion', identity: 'face & body', outfit: 'clothing', camera: 'camera', lighting: 'lighting', background: 'background', others: 'other people' } as const;
const MODEL_TEXT: Record<EditModel, string> = { 'kling-3.0-omni': 'Kling 3.0 Omni', 'kling-4.0': 'Kling 4.0', 'kling-4.0-flash': 'Kling 4.0 Flash' };

export function editOptionsText(options: EditOptions): string {
  return [
    SCOPE_TEXT[options.scope],
    options.keep.length ? `kept: ${options.keep.map((k) => KEEP_TEXT[k]).join(', ')}` : undefined,
    options.range ? `seconds ${options.range.startSec.toFixed(1)}–${options.range.endSec.toFixed(1)}` : undefined,
    options.avoid ? `avoid: ${options.avoid}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function EditOptionsLine({ options }: { options: EditOptions }) {
  return <p className="edit-change muted small">{editOptionsText(options)}</p>;
}

/** A change from the conversation, to ask again (as is, or as a starting point). */
export interface ReusedChange {
  prompt: string;
  options?: EditOptions;
  /** Changes on every click, so asking for the same change twice still applies it. */
  at: number;
}

function turnOf(job: JobSnapshot): EditTurn {
  const i = job.input;
  const own = i.attachments?.filter((a) => a.role !== 'character').length ?? 0;
  return {
    jobId: job.id,
    title: i.title,
    mode: i.cut ? 'cut' : i.editOf ? 'edit' : i.target ? 'replace' : 'motion',
    prompt: i.prompt,
    createdAt: job.createdAt,
    editOptions: i.editOptions,
    editModel: i.editOf ? i.editModel : undefined,
    attachmentCount: own || undefined,
    locationName: i.location?.name,
    rebuilt: Boolean(i.rebuild),
  };
}

/**
 * The conversation that led to `job`, oldest first and ending with it. Saved
 * on the job when it was made; older edits are rebuilt from the jobs still here.
 */
function threadOf(job: JobSnapshot, jobs: JobSnapshot[]): EditTurn[] {
  let earlier = job.input.editOf?.thread;
  if (!earlier && job.input.editOf) {
    earlier = [];
    let current = jobs.find((j) => j.id === job.input.editOf!.jobId);
    for (let hops = 0; current && hops < 50; hops++) {
      const saved = current.input.editOf?.thread;
      earlier.unshift(...(saved ? [...saved, turnOf(current)] : [turnOf(current)]));
      if (saved) break;
      const parent = current.input.editOf?.jobId;
      current = parent ? jobs.find((j) => j.id === parent) : undefined;
    }
    // The start is gone and nothing saved it: say so rather than begin mid-conversation.
    const top = earlier[0];
    const lost = top ? (top.mode === 'edit' ? jobs.find((j) => j.id === top.jobId)?.input.editOf : undefined) : job.input.editOf;
    if (lost) earlier.unshift({ jobId: lost.jobId, title: lost.title, mode: 'motion', createdAt: 0 });
  }
  return [...(earlier ?? []), turnOf(job)];
}

/**
 * Every prompt that shaped this video, as a chat: what was asked, then the
 * video that came back. Later edits made from this result follow it.
 */
export function EditThread({ job, onReuse }: { job: JobSnapshot; onReuse?: (change: ReusedChange) => void }) {
  const jobs = useAppStore((s) => s.jobs);
  const thread = useMemo(() => threadOf(job, jobs), [job, jobs]);
  const later = useMemo(() => jobs.filter((j) => j.input.editOf?.jobId === job.id).sort((a, b) => a.createdAt - b.createdAt), [job.id, jobs]);

  if (thread.length < 2 && !later.length) return null;

  const turns: Array<{ turn: EditTurn; live?: JobSnapshot; current?: boolean; later?: boolean }> = [
    ...thread.map((turn) => ({ turn, live: jobs.find((j) => j.id === turn.jobId), current: turn.jobId === job.id })),
    ...later.map((j) => ({ turn: turnOf(j), live: j, later: true })),
  ];
  const edits = turns.filter((t) => t.turn.mode === 'edit').length;

  return (
    <Card
      id="edit-thread"
      title="Edit conversation"
      subtitle={`${edits} change${edits === 1 ? '' : 's'} asked so far. Each answer is its own job; open any of them to continue from there.`}
    >
      <ol className="chat">
        {turns.map(({ turn, live, current, later: isLater }, i) => (
          <li key={turn.jobId} className={`chat__turn ${current ? 'is-current' : ''}`}>
            {isLater && !turns[i - 1]?.later && <p className="chat__divider muted small">Edits made from this result</p>}
            <Ask turn={turn} onReuse={turn.mode === 'edit' && turn.prompt ? onReuse : undefined} />
            <Answer turn={turn} live={live} current={current} />
          </li>
        ))}
      </ol>
    </Card>
  );
}

function Ask({ turn, onReuse }: { turn: EditTurn; onReuse?: (change: ReusedChange) => void }) {
  const first = turn.mode !== 'edit';
  if (!turn.createdAt) {
    return (
      <div className="chat__ask">
        <div className="chat__bubble chat__bubble--you">
          <p className="chat__text muted">Earlier steps were deleted before this conversation was saved.</p>
        </div>
      </div>
    );
  }
  const details = [
    turn.rebuilt ? 'rebuilt from the original video' : undefined,
    turn.editModel ? MODEL_TEXT[turn.editModel] : undefined,
    turn.attachmentCount ? `${turn.attachmentCount} image${turn.attachmentCount > 1 ? 's' : ''} attached` : undefined,
    turn.locationName ? `${first ? 'scene from' : 'moved to'} ${turn.locationName}` : undefined,
  ].filter(Boolean);
  return (
    <div className="chat__ask">
      <div className="chat__bubble chat__bubble--you">
        <span className="chat__who small">
          {first ? (turn.mode === 'replace' ? 'New video · swap one person' : turn.mode === 'cut' ? 'Made in the video editor' : 'New video · motion control') : 'You asked'}
          <span className="muted"> · {timeAgo(turn.createdAt)}</span>
        </span>
        {turn.prompt ? (
          <p className="chat__text">{turn.prompt}</p>
        ) : (
          <p className="chat__text muted">{first ? 'No prompt; the character replaces the performer.' : turn.locationName ? `Move it into ${turn.locationName}` : 'No prompt'}</p>
        )}
        {turn.editOptions && <p className="muted small">{editOptionsText(turn.editOptions)}</p>}
        {details.length > 0 && <p className="muted small">{details.join(' · ')}</p>}
        {onReuse && (
          <button type="button" className="link small" onClick={() => onReuse({ prompt: turn.prompt!, options: turn.editOptions, at: Date.now() })} title="Put this change in the edit box below">
            Ask again
          </button>
        )}
      </div>
    </div>
  );
}

function Answer({ turn, live, current }: { turn: EditTurn; live?: JobSnapshot; current?: boolean }) {
  const link = live && !current ? href(jobRoute(live.id)) : undefined;
  const body = !live ? (
    <p className="muted small">“{turn.title}” was deleted.</p>
  ) : (
    <div className="chat__result">
      <div className="chat__thumb">
        {live.artifacts.posterPath ? <img src={api.jobMediaUrl(live.id, 'poster', live.updatedAt)} alt="" loading="lazy" /> : <span className="muted small">{isTerminalStatus(live.status) ? 'No video' : '…'}</span>}
      </div>
      <div className="chat__result-body">
        <span className="row">
          <strong className="ellipsis">{live.input.title}</strong>
          <StatusBadge status={live.status} />
        </span>
        {live.status === 'failed' && <span className="warn small">{live.error?.message ?? 'Failed'}</span>}
        {!isTerminalStatus(live.status) && (
          <>
            <span className="muted small">{stageLabel(live.status, live.input)}…</span>
            <ProgressBar value={live.progress} />
          </>
        )}
        {live.artifacts.outputInfo && <span className="muted small">{live.artifacts.outputInfo.durationSec.toFixed(1)} s · {live.artifacts.outputInfo.width}×{live.artifacts.outputInfo.height}</span>}
        {current ? <span className="badge small">You are here</span> : <span className="link small">Open</span>}
      </div>
    </div>
  );
  return (
    <div className="chat__answer">
      {link ? (
        <a className="chat__bubble chat__bubble--app" href={link}>
          {body}
        </a>
      ) : (
        <div className="chat__bubble chat__bubble--app">{body}</div>
      )}
    </div>
  );
}
