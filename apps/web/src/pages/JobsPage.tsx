import type { JobSnapshot } from '@vmc/core';
import { api } from '../api/ApiClient';
import { EmptyState, Icon, ProgressBar, StatusBadge } from '../components/ui';
import { statusTone, timeAgo } from '../format';
import { useAppStore } from '../state/AppStore';
import { href } from '../state/router';

export function JobsPage() {
  const jobs = useAppStore((s) => s.jobs);
  const loaded = useAppStore((s) => s.loaded);

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <h1>Jobs</h1>
          <p className="muted">Every generation, live. Jobs survive restarts and resume where they left off.</p>
        </div>
        <a className="btn btn--primary" href="#/studio">{Icon.sparkle} New job</a>
      </header>
      {loaded && !jobs.length ? (
        <EmptyState icon={Icon.jobs} title="No jobs yet">
          <p className="muted">Create your first motion transfer in the Studio.</p>
          <a className="btn btn--primary" href="#/studio">Open Studio</a>
        </EmptyState>
      ) : (
        <div className="job-list">
          {jobs.map((job) => (
            <JobRow key={job.id} job={job} />
          ))}
        </div>
      )}
    </div>
  );
}

/** One job in a list; `to` overrides where it opens (e.g. inside a 3D location). */
export function JobRow({ job, to }: { job: JobSnapshot; to?: string }) {
  const tone = statusTone(job.status);
  return (
    <a className="job-row" href={to ?? href({ name: 'job', id: job.id })}>
      <div className="job-row__thumb">
        {job.artifacts.posterPath ? (
          <img src={api.jobMediaUrl(job.id, 'poster', job.updatedAt)} alt="" loading="lazy" />
        ) : (
          <img src={api.jobMediaUrl(job.id, 'character')} alt="" loading="lazy" className="is-dim" />
        )}
      </div>
      <div className="job-row__body">
        <div className="row row--between">
          <strong className="ellipsis">{job.input.title}</strong>
          <StatusBadge status={job.status} />
        </div>
        <div className="row row--between muted small">
          <span className="ellipsis">{job.status === 'failed' ? job.error?.message : job.stageMessage}</span>
          <span>{timeAgo(job.createdAt)}</span>
        </div>
        {tone === 'busy' || job.status === 'queued' ? <ProgressBar value={job.progress} /> : null}
      </div>
    </a>
  );
}
