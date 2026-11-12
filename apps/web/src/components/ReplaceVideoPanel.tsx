import { useEffect, useMemo, useRef, useState } from 'react';
import type { JobSnapshot } from '@vmc/core';
import { api, type CreateJobForm } from '../api/ApiClient';
import { useDraft, Drafts } from '../state/drafts';
import { store, useAppStore, type StudioPrefill } from '../state/AppStore';
import { navigate, navigateToJob } from '../state/router';
import { Card, Field, Icon, Segmented } from './ui';

const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v'];
const BACKGROUND_LABEL: Record<CreateJobForm['background'], string> = {
  video: 'Keep the video’s background',
  character: 'Use the character’s background',
  location: '3D location',
};

/** The settings a job ran with, as a Studio form (minus the video). */
export function prefillFromJob(job: JobSnapshot): StudioPrefill {
  const i = job.input;
  return {
    characterId: i.characterId,
    prompt: i.prompt,
    orientation: i.orientation,
    resolution: i.resolution,
    audio: i.audio,
    background: i.background ?? 'character',
    locationId: i.location?.locationId,
    replaceOne: Boolean(i.target),
  };
}

/**
 * Runs a finished (or failed) job again with another input video: same
 * character, background, location and settings. The result is a new job, so
 * the original stays as it is.
 */
export function ReplaceVideoPanel({ job, onClose }: { job: JobSnapshot; onClose: () => void }) {
  const draft = `replace:${job.id}:`;
  const [mode, setMode] = useDraft<'file' | 'url'>(`${draft}mode`, 'file');
  const [file, setFile] = useDraft<File | undefined>(`${draft}file`, undefined);
  const [url, setUrl] = useDraft(`${draft}url`, '');
  const [resolution, setResolution] = useDraft(`${draft}resolution`, job.input.resolution);
  const [audio, setAudio] = useDraft(`${draft}audio`, job.input.audio);
  const [busy, setBusy] = useState<number>();
  const [error, setError] = useState<string>();
  const [duration, setDuration] = useState<number>();
  const picker = useRef<HTMLInputElement>(null);

  const settings = useAppStore((s) => s.settings);
  const character = useAppStore((s) => s.characters.find((c) => c.id === job.input.characterId));
  const frozen = job.input.location;
  const location = useAppStore((s) => (frozen ? s.locations.find((l) => l.id === frozen.locationId && l.status === 'ready') : undefined));
  const background = job.input.background ?? 'character';

  const preview = useMemo(() => (mode === 'file' && file ? URL.createObjectURL(file) : mode === 'url' && /^https?:\/\/\S+$/.test(url.trim()) ? url.trim() : undefined), [mode, file, url]);
  useEffect(() => () => (mode === 'file' && preview ? URL.revokeObjectURL(preview) : undefined), [mode, preview]);
  useEffect(() => setError(undefined), [mode, file, url]);
  useEffect(() => {
    document.getElementById('replace-video')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  // What stops a direct re-run; each has the Studio as the way forward.
  const studioOnly: string[] = [];
  if (job.input.target) studioOnly.push('This job replaced one person, picked in the old video. Pick the person again in the new video, in Studio.');
  if (!character) studioOnly.push('The character this job used has been deleted. Choose another one in Studio.');
  if (background === 'location' && !location) studioOnly.push(`The 3D location “${frozen?.name ?? ''}” is gone or not ready. Choose another background in Studio.`);

  const hasVideo = mode === 'file' ? Boolean(file) : /^https?:\/\/\S+$/.test(url.trim());
  const needsStorage = mode === 'file' && (settings?.uploads.via ?? 'none') === 'none';
  const klingReady = settings?.kling.apiKey.isSet ?? false;

  const pick = (f?: File) => {
    if (!f) return;
    if (!VIDEO_TYPES.includes(f.type) && !/\.(mp4|mov|m4v|webm)$/i.test(f.name)) return setError('Use an MP4, MOV or WebM video.');
    setFile(f);
  };

  const openInStudio = () => {
    store.pendingStudio = { ...prefillFromJob(job), resolution, audio, video: mode === 'file' ? file : undefined, videoUrl: mode === 'url' ? url.trim() : undefined };
    navigate({ name: 'studio' });
  };

  const run = async () => {
    if (!hasVideo) return setError(mode === 'file' ? 'Choose the new video.' : 'Paste a link to the new video (http or https).');
    setError(undefined);
    setBusy(0);
    try {
      // Same camera angle as before: the location view whose name the job froze first.
      const viewId = location?.views.find((v) => v.name === frozen?.views[0]?.name)?.id;
      const created = await api.createJob(
        {
          characterId: job.input.characterId,
          video: mode === 'file' ? file : undefined,
          videoUrl: mode === 'url' ? url.trim() : undefined,
          prompt: job.input.prompt,
          orientation: job.input.orientation,
          resolution,
          audio,
          background,
          locationId: background === 'location' ? location?.id : undefined,
          locationViewId: background === 'location' ? viewId : undefined,
        },
        mode === 'file' ? (f) => setBusy(f) : undefined,
      );
      store.upsert('jobs', created);
      store.toast('success', 'Started with the new video');
      Drafts.clear(draft);
      navigateToJob(created.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Card id="replace-video" title="Replace the input video" subtitle="Runs this job again with another video: same character and settings. It becomes a new job; this one stays as it is." actions={<button className="btn btn--sm btn--ghost" onClick={onClose}>Close</button>}>
      <div className="replace-video">
        <div className="replace-video__source">
          <Segmented value={mode} onChange={setMode} options={[{ value: 'file', label: 'Video file' }, { value: 'url', label: 'Link' }]} />
          {mode === 'file' ? (
            <div
              className={`dropzone ${file ? 'has-file' : ''}`}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                pick(e.dataTransfer.files[0]);
              }}
            >
              {preview ? (
                <video src={preview} controls muted playsInline preload="metadata" onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)} />
              ) : (
                <p className="muted">Drop a video here</p>
              )}
              <div className="row">
                {file && <span className="muted small ellipsis">{file.name}{duration ? ` · ${Math.round(duration)} s` : ''}</span>}
                <button type="button" className="btn btn--sm" onClick={() => picker.current?.click()}>{Icon.upload} {file ? 'Change' : 'Choose video'}</button>
              </div>
              <input ref={picker} type="file" accept="video/*" hidden onChange={(e) => {
                pick(e.target.files?.[0]);
                e.target.value = '';
              }} />
            </div>
          ) : (
            <Field label="Video link" hint="A direct link to an MP4 or MOV file">
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/video.mp4" />
            </Field>
          )}
        </div>

        <div className="replace-video__settings">
          <span className="field__label">Kept from this job</span>
          <dl className="details details--compact">
            <dt>Character</dt>
            <dd>{character ? character.name : <span className="warn">deleted</span>}</dd>
            <dt>Background</dt>
            <dd>{BACKGROUND_LABEL[background]}{background === 'location' && frozen ? ` · ${frozen.name}` : ''}</dd>
            <dt>Orientation</dt>
            <dd>{job.input.orientation === 'video' ? 'From the video' : 'From the character image'}</dd>
            {job.input.prompt && (
              <>
                <dt>Prompt</dt>
                <dd className="ellipsis" title={job.input.prompt}>{job.input.prompt}</dd>
              </>
            )}
          </dl>
          <div className="row">
            <Field label="Resolution">
              <Segmented value={resolution} onChange={setResolution} options={[{ value: '720p', label: '720p' }, { value: '1080p', label: '1080p' }]} />
            </Field>
            <Field label="Audio">
              <Segmented value={audio} onChange={setAudio} options={[{ value: 'original', label: 'Keep' }, { value: 'off', label: 'Mute' }]} />
            </Field>
          </div>
        </div>
      </div>

      {studioOnly.map((m) => <p key={m} className="warn">{m}</p>)}
      {needsStorage && <p className="warn">Uploaded videos need cloudflared (run “brew install cloudflared” in Terminal) or a storage bucket in Settings. Or paste a link instead.</p>}
      {!klingReady && <p className="warn">Add a Kling API key in Settings.</p>}

      <div className="edit-panel__row">
        <div className="edit-panel__go">
          <button className="btn" onClick={openInStudio} title="Change anything else before starting">{Icon.studio} Open in Studio with these settings</button>
          {!studioOnly.length && (
            <button className="btn btn--primary" disabled={busy !== undefined || !klingReady || needsStorage} onClick={() => void run()}>
              {Icon.retry} {busy !== undefined ? (busy > 0 && busy < 1 ? `Uploading ${Math.round(busy * 100)}%…` : 'Starting…') : 'Run with the new video'}
            </button>
          )}
        </div>
      </div>
      {error && (
        <div className="form-errors" role="alert">
          <p>{error}</p>
        </div>
      )}
    </Card>
  );
}
