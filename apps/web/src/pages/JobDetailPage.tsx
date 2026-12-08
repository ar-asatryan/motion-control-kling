import { useState } from 'react';
import { VideoTools } from '../components/VideoTools';
import type { EditModel, JobSnapshot } from '@vmc/core';
import { api } from '../api/ApiClient';
import { EditOptionsLine, EditThread, type ReusedChange } from '../components/EditThread';
import { EditVideoPanel } from '../components/EditVideoPanel';
import { ReplaceVideoPanel } from '../components/ReplaceVideoPanel';
import { useDraft } from '../state/drafts';
import { Card, EmptyState, Icon, ProgressBar, StatusBadge } from '../components/ui';
import { desktop } from '../desktop';
import { duration, isTerminalStatus, stageLabel, statusTone } from '../format';
import { store, useAppStore } from '../state/AppStore';
import { href, jobRoute, navigate } from '../state/router';

/** `locationId` is set when the job is opened from a 3D location: links then stay in that section. */
export function JobDetailPage({ id, locationId }: { id: string; locationId?: string }) {
  const job = useAppStore((s) => s.jobs.find((j) => j.id === id));
  const contextLocation = useAppStore((s) => (locationId ? s.locations.find((l) => l.id === locationId) : undefined));
  const back = locationId
    ? { href: href({ name: 'location', id: locationId }), label: contextLocation?.name ?? '3D location' }
    : { href: '#/jobs', label: 'Jobs' };
  const loaded = useAppStore((s) => s.loaded);
  const [busy, setBusy] = useState(false);
  const [reuse, setReuse] = useState<ReusedChange>();
  const [replacing, setReplacing] = useDraft(`replace:${id}:open`, false);
  const editSourceExists = useAppStore((s) => {
    const sourceId = s.jobs.find((j) => j.id === id)?.input.editOf?.jobId;
    return Boolean(sourceId && s.jobs.some((j) => j.id === sourceId));
  });
  const cutSourceExists = useAppStore((s) => {
    const sourceId = s.jobs.find((j) => j.id === id)?.input.cutOf?.jobId;
    return Boolean(sourceId && s.jobs.some((j) => j.id === sourceId));
  });
  const locationExists = useAppStore((s) => {
    const locationId = s.jobs.find((j) => j.id === id)?.input.location?.locationId;
    return Boolean(locationId && s.locations.some((l) => l.id === locationId));
  });

  if (!job) {
    return loaded ? (
      <div className="page">
        <EmptyState icon={Icon.jobs} title="Job not found">
          <a className="btn" href={back.href}>Back to {back.label}</a>
        </EmptyState>
      </div>
    ) : null;
  }

  const run = async (action: () => Promise<unknown>, success?: string) => {
    setBusy(true);
    try {
      await action();
      if (success) store.toast('success', success);
    } catch (error) {
      store.toast('error', (error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const terminal = isTerminalStatus(job.status);
  // A rebuilt edit's own video is the original input clip; "before" is the version it improved.
  const lookIndex = job.input.rebuild ? (job.input.attachments ?? []).findIndex((a) => a.role === 'look') : -1;
  const sourceUrl = lookIndex >= 0 ? api.jobAttachmentUrl(job.id, lookIndex) : job.input.video.kind === 'url' && !job.artifacts.motionVideoPath ? job.input.video.url : api.jobMediaUrl(job.id, job.artifacts.motionVideoPath ? 'motion' : 'source');
  const elapsed = (job.completedAt ?? Date.now()) - (job.startedAt ?? job.createdAt);
  const editOf = job.input.editOf;
  const cut = job.input.cut;
  const cutOf = job.input.cutOf;

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <a className="back" href={back.href}>{Icon.back} {back.label}</a>
          <h1 className="row">
            {job.input.title} <StatusBadge status={job.status} />
          </h1>
          <p className="muted small">
            {cutOf && (
              <>
                Made in the video editor from {cutSourceExists ? <a href={href(jobRoute(cutOf.jobId))}>{cutOf.title}</a> : `“${cutOf.title}”`} ·{' '}
              </>
            )}
            {editOf && (
              <>
                Edit of {editSourceExists ? <a href={href(jobRoute(editOf.jobId))}>{editOf.title}</a> : `“${editOf.title}”`} ·{' '}
              </>
            )}
            {job.input.resolution} · {editOf || job.input.target ? '' : `orientation: ${job.input.orientation} · `}audio: {job.input.audio} · attempt {job.attempt}
            {job.startedAt ? ` · ${duration(elapsed)}` : ''}
          </p>
        </div>
        <div className="row">
          {!terminal && (
            <button className="btn btn--danger" disabled={busy} onClick={() => run(async () => store.upsert('jobs', await api.cancelJob(job.id)), 'Job cancelled')}>
              {Icon.stop} Cancel
            </button>
          )}
          {(job.status === 'failed' || job.status === 'cancelled') && (
            <button className="btn" disabled={busy} onClick={() => run(async () => store.upsert('jobs', await api.retryJob(job.id)), 'Retrying')}>
              {Icon.retry} Retry
            </button>
          )}
          {job.status === 'succeeded' && (
            <>
              {desktop && (
                <button className="btn" onClick={() => void desktop!.revealJobOutput(job.id)}>
                  {Icon.folder} Show in Finder
                </button>
              )}
              <a className="btn" href={href({ name: 'cut', id: job.id })} title="Trim, split, add text, music, filters and more">
                {Icon.film} Edit video
              </a>
              <a className="btn btn--primary" href={api.jobDownloadUrl(job.id)} download>
                {Icon.download} Download
              </a>
            </>
          )}
          {terminal && (
            <button
              className="btn btn--ghost"
              disabled={busy}
              title="Delete job"
              onClick={() => {
                if (!confirm('Delete this job and its files?')) return;
                void run(async () => {
                  await api.deleteJob(job.id);
                  store.remove('jobs', job.id);
                  navigate(locationId ? { name: 'location', id: locationId } : { name: 'jobs' });
                });
              }}
            >
              {Icon.trash}
            </button>
          )}
        </div>
      </header>

      {!terminal && (
        <Card>
          <div className="row row--between">
            <strong>{job.stageMessage}</strong>
            <span className="muted">{Math.round(job.progress)}%</span>
          </div>
          <ProgressBar value={job.progress} />
          <Stages job={job} />
        </Card>
      )}

      {job.status === 'failed' && job.error && (
        <div className="banner banner--bad">
          <strong>Failed during “{stageLabel(job.error.stage, job.input)}”</strong>
          <p>{job.error.message}</p>
        </div>
      )}

      <div className={editOf || cut ? 'compare compare--pair' : 'compare'}>
        {cut ? (
          <figure>
            <figcaption>Timeline</figcaption>
            <ul className="cut-summary">
              <li>{cut.clips.length} clip{cut.clips.length === 1 ? '' : 's'}{cut.clips.some((c) => c.speed !== 1) ? ' · speed changes' : ''}{cut.clips.some((c) => c.filter !== 'none') ? ' · filters' : ''}</li>
              {cut.texts.length > 0 && <li>{cut.texts.length} text{cut.texts.length === 1 ? '' : 's'}</li>}
              {cut.music && <li>Music: {cut.music.name}</li>}
              <li>{cut.aspect === 'source' ? 'Original frame' : cut.aspect} · {cut.fit === 'fill' ? 'filled' : 'fitted'} · {cut.resolution}</li>
            </ul>
            {job.status === 'succeeded' && (
              <a className="btn btn--sm" href={href({ name: 'cut', id: job.id })}>{Icon.film} Change this edit</a>
            )}
          </figure>
        ) : (
        <figure>
          <figcaption>{editOf ? 'Before' : job.input.target ? 'Input video' : 'Motion reference'}</figcaption>
          <video src={sourceUrl} controls muted playsInline preload="metadata" />
          {!editOf && !cut && terminal && (
            <button className="btn btn--sm compare__action" onClick={() => setReplacing(true)} title="Run this job again with another video">
              {Icon.upload} Replace video
            </button>
          )}
          {job.input.rebuild && (
            <details className="edit-original">
              <summary className="small">Rebuilt from the original input video</summary>
              <video src={api.jobMediaUrl(job.id, 'source')} controls muted playsInline preload="metadata" />
            </details>
          )}
          {editOf && job.input.prompt && <p className="edit-change"><span className="muted">Change:</span> {job.input.prompt}</p>}
          {editOf && job.input.editOptions && <EditOptionsLine options={job.input.editOptions} />}
          {editOf && job.input.attachments?.length ? (
            <div className="attachments attachments--static">
              {job.input.attachments.map((a, i) =>
                a.role === 'look' ? null : (
                  <figure key={i} className="attachment" title={a.name}>
                    <img src={api.jobAttachmentUrl(job.id, i)} alt={a.name} />
                    <span className="attachment__tag">{a.role === 'character' ? 'character' : a.role === 'target' ? 'who to replace' : `@image_${i + 1}`}</span>
                  </figure>
                ),
              )}
            </div>
          ) : null}
          {job.input.location && <JobLocationStrip job={job} />}
        </figure>
        )}
        {editOf || cut ? null : job.input.target ? (
          <figure>
            <figcaption>{job.artifacts.targetImagePath ? 'Replacing this person with' : 'Character'}</figcaption>
            <div className="swap-pair">
              {job.artifacts.targetImagePath && <img src={api.jobMediaUrl(job.id, 'target', job.updatedAt)} alt="Person being replaced" />}
              {job.artifacts.targetImagePath && <span className="swap-pair__arrow" aria-hidden>→</span>}
              <img src={api.jobMediaUrl(job.id, 'character')} alt="Character" />
            </div>
          </figure>
        ) : (
          <figure>
            <figcaption>{job.artifacts.sceneImagePath ? 'Character in the video’s scene' : 'Character'}</figcaption>
            <img src={api.jobMediaUrl(job.id, job.artifacts.sceneImagePath ? 'scene' : 'character', job.artifacts.sceneImagePath ? job.updatedAt : undefined)} alt="Character" />
          </figure>
        )}
        <figure className="compare__result">
          <figcaption>{editOf ? 'After' : 'Result'}</figcaption>
          {job.status === 'succeeded' ? (
            <video src={api.jobMediaUrl(job.id, 'output', job.updatedAt)} poster={api.jobMediaUrl(job.id, 'poster', job.updatedAt)} controls playsInline autoPlay loop />
          ) : (
            <div className={`compare__pending compare__pending--${statusTone(job.status)}`}>{terminal ? 'No result' : `${stageLabel(job.status, job.input)}…`}</div>
          )}
        </figure>
      </div>

      {replacing && !editOf && !cut && terminal && <ReplaceVideoPanel key={job.id} job={job} onClose={() => setReplacing(false)} />}
      {job.status === 'succeeded' && <VideoTools jobId={job.id} />}
      <EditThread key={`thread:${job.id}`} job={job} onReuse={job.status === 'succeeded' ? setReuse : undefined} />
      {job.status === 'succeeded' && <EditVideoPanel key={job.id} job={job} reuse={reuse} />}

      <div className="grid-2">
        <Card title="Activity">
          <ol className="timeline">
            {[...job.logs].reverse().map((log, i) => (
              <li key={i} className={`timeline__item timeline__item--${log.level}`}>
                <time>{new Date(log.at).toLocaleTimeString()}</time>
                <span>{log.message}</span>
              </li>
            ))}
            {!job.logs.length && <li className="muted">No activity yet</li>}
          </ol>
        </Card>
        <Card title="Details">
          <dl className="summary">
            {editOf && (
              <>
                <dt>Edited from</dt>
                <dd>{editSourceExists ? <a href={href(jobRoute(editOf.jobId))}>{editOf.title}</a> : `${editOf.title} (deleted)`}</dd>
              </>
            )}
            {job.input.prompt && (<><dt>{editOf ? 'Change' : 'Prompt'}</dt><dd>{job.input.prompt}</dd></>)}
            {job.input.location && (
              <>
                <dt>3D location</dt>
                <dd>
                  {locationExists ? <a href={`#/locations/${job.input.location.locationId}`}>{job.input.location.name}</a> : job.input.location.name}
                  {` · ${job.input.location.views.length} view${job.input.location.views.length > 1 ? 's' : ''}`}
                  {job.input.location.keep.length ? ` · keeps ${job.input.location.keep.join(', ')}` : ''}
                </dd>
              </>
            )}
            {editOf && (<><dt>Model</dt><dd>{EDIT_MODEL_LABEL[job.input.editModel ?? 'kling-3.0-omni']}{(() => { const own = job.input.attachments?.filter((a) => !a.role).length ?? 0; return own ? ` · ${own} image${own > 1 ? 's' : ''} attached` : ''; })()}</dd></>)}
            <dt>Source</dt>
            <dd className="ellipsis">{job.input.video.kind === 'file' ? job.input.video.originalName : job.input.video.url}</dd>
            {job.artifacts.motionVideoInfo && (<><dt>Motion clip</dt><dd>{job.artifacts.motionVideoInfo.width}×{job.artifacts.motionVideoInfo.height} · {job.artifacts.motionVideoInfo.durationSec.toFixed(1)} s</dd></>)}
            {job.artifacts.outputInfo && (<><dt>Result</dt><dd>{job.artifacts.outputInfo.width}×{job.artifacts.outputInfo.height} · {job.artifacts.outputInfo.durationSec.toFixed(1)} s</dd></>)}
            {job.input.target && (
              <>
                <dt>Replacing</dt>
                <dd>One person{job.input.target.description ? ` — ${job.input.target.description}` : ''} · others kept as they are</dd>
              </>
            )}
            {job.artifacts.klingTaskId && (<><dt>Kling task</dt><dd className="mono">{job.artifacts.klingTaskId}</dd></>)}
            {job.artifacts.segments?.some((s) => s.taskId) && (
              <>
                <dt>Kling tasks</dt>
                <dd className="mono">{job.artifacts.segments.filter((s) => s.taskId).map((s) => s.taskId).join(', ')}</dd>
              </>
            )}
            <dt>Job ID</dt>
            <dd className="mono">{job.id}</dd>
          </dl>
        </Card>
      </div>
    </div>
  );
}

const EDIT_MODEL_LABEL: Record<EditModel, string> = { 'kling-3.0-omni': 'Kling 3.0 Omni', 'kling-4.0': 'Kling 4.0', 'kling-4.0-flash': 'Kling 4.0 Flash' };

/** The location views a job was given (frozen copies), with the tags the prompt used. */
function JobLocationStrip({ job }: { job: JobSnapshot }) {
  const location = job.input.location!;
  const offset = job.input.attachments?.length ?? 0;
  return (
    <div className="job-location">
      <span className="muted small">{Icon.cube} {job.input.editOf ? 'Set in' : 'Scene from'} <strong>{location.name}</strong></span>
      <div className="attachments attachments--static">
        {location.views.map((v, i) => (
          <figure key={i} className="attachment attachment--wide" title={v.name}>
            <img src={api.jobLocationViewUrl(job.id, i)} alt={v.name} />
            <span className="attachment__tag">{job.input.editOf ? `@image_${offset + i + 1}` : v.name}</span>
          </figure>
        ))}
      </div>
    </div>
  );
}

const STAGES: JobSnapshot['status'][] = ['preparing_character', 'preparing_video', 'composing_scene', 'uploading_assets', 'submitting', 'generating', 'downloading', 'finalizing'];

function Stages({ job }: { job: JobSnapshot }) {
  // The scene stage runs when the job keeps the video's background, or marks the person to replace.
  // A prompt edit has no character and no scene step; its first stage prepares any attached images.
  const stages = job.input.editOf
    ? STAGES.filter((s) => (s !== 'preparing_character' || job.input.attachments?.length || job.input.location) && s !== 'composing_scene')
    : STAGES.filter((s) => s !== 'composing_scene' || job.input.background === 'video' || job.input.background === 'location' || job.input.target);
  const current = stages.indexOf(job.status);
  return (
    <ol className="stages">
      {stages.map((stage, i) => (
        <li key={stage} className={i < current ? 'is-done' : i === current ? 'is-current' : ''}>
          {stageLabel(stage, job.input)}
        </li>
      ))}
    </ol>
  );
}
