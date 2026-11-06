import { useState } from 'react';
import type { JobSnapshot } from '@vmc/core';
import { api } from '../api/ApiClient';
import { Card, EmptyState, Icon, ProgressBar, StatusBadge } from '../components/ui';
import { desktop } from '../desktop';
import { STATUS_LABEL, duration, isTerminalStatus, statusTone } from '../format';
import { store, useAppStore } from '../state/AppStore';
import { navigate } from '../state/router';

export function JobDetailPage({ id }: { id: string }) {
  const job = useAppStore((s) => s.jobs.find((j) => j.id === id));
  const loaded = useAppStore((s) => s.loaded);
  const [busy, setBusy] = useState(false);

  if (!job) {
    return loaded ? (
      <div className="page">
        <EmptyState icon={Icon.jobs} title="Job not found">
          <a className="btn" href="#/jobs">Back to jobs</a>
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
  const sourceUrl = job.input.video.kind === 'url' && !job.artifacts.motionVideoPath ? job.input.video.url : api.jobMediaUrl(job.id, job.artifacts.motionVideoPath ? 'motion' : 'source');
  const elapsed = (job.completedAt ?? Date.now()) - (job.startedAt ?? job.createdAt);

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <a className="back" href="#/jobs">{Icon.back} Jobs</a>
          <h1 className="row">
            {job.input.title} <StatusBadge status={job.status} />
          </h1>
          <p className="muted small">
            {job.input.resolution} · orientation: {job.input.orientation} · audio: {job.input.audio} · attempt {job.attempt}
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
                  navigate({ name: 'jobs' });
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
          <strong>Failed during “{STATUS_LABEL[job.error.stage]}”</strong>
          <p>{job.error.message}</p>
        </div>
      )}

      <div className="compare">
        <figure>
          <figcaption>Motion reference</figcaption>
          <video src={sourceUrl} controls muted playsInline preload="metadata" />
        </figure>
        <figure>
          <figcaption>{job.artifacts.sceneImagePath ? 'Character in the video’s scene' : 'Character'}</figcaption>
          <img src={api.jobMediaUrl(job.id, job.artifacts.sceneImagePath ? 'scene' : 'character', job.artifacts.sceneImagePath ? job.updatedAt : undefined)} alt="Character" />
        </figure>
        <figure className="compare__result">
          <figcaption>Result</figcaption>
          {job.status === 'succeeded' ? (
            <video src={api.jobMediaUrl(job.id, 'output', job.updatedAt)} poster={api.jobMediaUrl(job.id, 'poster', job.updatedAt)} controls playsInline autoPlay loop />
          ) : (
            <div className={`compare__pending compare__pending--${statusTone(job.status)}`}>{terminal ? 'No result' : `${STATUS_LABEL[job.status]}…`}</div>
          )}
        </figure>
      </div>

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
            {job.input.prompt && (<><dt>Prompt</dt><dd>{job.input.prompt}</dd></>)}
            <dt>Source</dt>
            <dd className="ellipsis">{job.input.video.kind === 'file' ? job.input.video.originalName : job.input.video.url}</dd>
            {job.artifacts.motionVideoInfo && (<><dt>Motion clip</dt><dd>{job.artifacts.motionVideoInfo.width}×{job.artifacts.motionVideoInfo.height} · {job.artifacts.motionVideoInfo.durationSec.toFixed(1)} s</dd></>)}
            {job.artifacts.outputInfo && (<><dt>Result</dt><dd>{job.artifacts.outputInfo.width}×{job.artifacts.outputInfo.height} · {job.artifacts.outputInfo.durationSec.toFixed(1)} s</dd></>)}
            {job.artifacts.klingTaskId && (<><dt>Kling task</dt><dd className="mono">{job.artifacts.klingTaskId}</dd></>)}
            <dt>Job ID</dt>
            <dd className="mono">{job.id}</dd>
          </dl>
        </Card>
      </div>
    </div>
  );
}

const STAGES: JobSnapshot['status'][] = ['preparing_character', 'preparing_video', 'composing_scene', 'uploading_assets', 'submitting', 'generating', 'downloading', 'finalizing'];

function Stages({ job }: { job: JobSnapshot }) {
  // The scene stage only runs when the job keeps the video's background.
  const stages = STAGES.filter((s) => s !== 'composing_scene' || job.input.background === 'video');
  const current = stages.indexOf(job.status);
  return (
    <ol className="stages">
      {stages.map((stage, i) => (
        <li key={stage} className={i < current ? 'is-done' : i === current ? 'is-current' : ''}>
          {STATUS_LABEL[stage]}
        </li>
      ))}
    </ol>
  );
}
