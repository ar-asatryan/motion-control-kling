import { useEffect, useMemo, useState } from 'react';
import type { ReplaceTarget } from '@vmc/core';
import { api, type CreateJobForm } from '../api/ApiClient';
import { CharacterTile } from '../components/CharacterPicker';
import { LocationPicker } from '../components/LocationPicker';
import { CharacterCreator } from '../components/CharacterCreator';
import { PersonPicker, positionLabel } from '../components/PersonPicker';
import { STUDIO_PROMPT_MAX, StudioPrompt } from '../components/StudioPrompt';
import { Card, DropZone, Field, Icon, ProgressBar, Segmented } from '../components/ui';
import { bytes } from '../format';
import { store, useAppStore } from '../state/AppStore';
import { useDraft } from '../state/drafts';
import { navigate } from '../state/router';

const MAX_SECONDS = { image: 10, video: 30 } as const;
/** Replacing one person: Kling edits ≤15 s per task; the app processes up to 30 s. */
const REPLACE_MAX_SECONDS = 30;

type VideoMode = 'file' | 'url';
/** `all`: the character takes over the performer (Motion Control). `one`: swap one person, keep the others. */
type ReplaceMode = 'all' | 'one';

interface Blocker {
  key: string;
  message: string;
  /** Studio step to highlight and scroll to. */
  step?: 1 | 2 | 3 | 4;
  fix?: { label: string; href: string };
}

function scrollToStep(step: number): void {
  document.getElementById(`step-${step}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
type CharacterMode = 'library' | 'upload' | 'generate';

export function StudioPage() {
  const characters = useAppStore((s) => s.characters);
  const settings = useAppStore((s) => s.settings);

  // Settings handed over from elsewhere: a job's "Open in Studio with these settings", or a location's "Use in Studio".
  const [pre] = useState(() => store.pendingStudio);
  const [videoMode, setVideoMode] = useState<VideoMode>(pre?.videoUrl ? 'url' : 'file');
  const [videoFile, setVideoFile] = useState<File | undefined>(pre?.video);
  const [videoUrl, setVideoUrl] = useState(pre?.videoUrl ?? '');
  const [videoDuration, setVideoDuration] = useState<number>();
  const [characterMode, setCharacterMode] = useState<CharacterMode>('library');
  const [characterId, setCharacterId] = useState<string | undefined>(() => (pre?.characterId && characters.some((c) => c.id === pre.characterId) ? pre.characterId : undefined));
  // The prompt is the heart of the page: kept while the user looks elsewhere, and across restarts.
  const [prompt, setPrompt] = useDraft('studio:prompt', '', { persist: true });
  const [orientation, setOrientation] = useState<CreateJobForm['orientation']>(pre?.orientation ?? 'video');
  const [resolution, setResolution] = useState<CreateJobForm['resolution']>(pre?.resolution ?? '1080p');
  const [audio, setAudio] = useState<CreateJobForm['audio']>(pre?.audio ?? 'original');
  const [background, setBackground] = useState<CreateJobForm['background']>(() => (store.pendingLocationId ? 'location' : pre?.background ?? 'video'));
  const [locationId, setLocationId] = useState<string | undefined>(() => store.pendingLocationId ?? pre?.locationId);
  const [locationViewIds, setLocationViewIds] = useState<string[]>([]);
  useEffect(() => {
    if (pre?.prompt !== undefined) setPrompt(pre.prompt);
    store.pendingLocationId = undefined;
    store.pendingStudio = undefined;
    if (pre?.source === 'character') store.toast('info', 'Character selected. Add a video and describe the result.');
    else if (pre) store.toast('info', pre.replaceOne ? 'Settings copied from the job. Pick the person to replace in the new video.' : 'Settings copied from the job.');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const location = useAppStore((s) => s.locations.find((l) => l.id === locationId && l.status === 'ready'));
  const locationView = location?.views.find((v) => v.id === locationViewIds[0]);
  const [replaceMode, setReplaceMode] = useState<ReplaceMode>(pre?.replaceOne ? 'one' : 'all');
  const [target, setTarget] = useState<ReplaceTarget>();
  const pickOne = replaceMode === 'one';
  const meshyReady = settings?.meshy.apiKey.isSet ?? false;
  const [uploadProgress, setUploadProgress] = useState<number>();
  const [uploadingCharacter, setUploadingCharacter] = useState(false);

  const previewUrl = useMemo(() => (videoFile ? URL.createObjectURL(videoFile) : videoMode === 'url' && /^https?:\/\//.test(videoUrl) ? videoUrl : undefined), [videoFile, videoUrl, videoMode]);
  useEffect(() => () => (videoFile && previewUrl ? URL.revokeObjectURL(previewUrl) : undefined), [videoFile, previewUrl]);

  const selected = characters.find((c) => c.id === characterId);
  const hasVideo = videoMode === 'file' ? Boolean(videoFile) : /^https?:\/\/.+/.test(videoUrl);
  const klingReady = settings?.kling.apiKey.isSet ?? false;
  const uploadsVia = settings?.uploads.via ?? 'none';
  const needsStorage = videoMode === 'file' && uploadsVia === 'none';
  const [recheckingUploads, setRecheckingUploads] = useState(false);

  const recheckUploads = async () => {
    setRecheckingUploads(true);
    const next = await store.refreshSettings();
    setRecheckingUploads(false);
    if (!next) store.toast('error', 'Could not reach the engine.');
    else if (next.uploads.via === 'none') store.toast('error', 'Still not found. Install cloudflared, then check again.');
    else store.toast('success', 'Uploads are ready');
  };

  // While uploads are blocked, keep checking so installing cloudflared unblocks the button by itself.
  const uploadsBlocked = uploadsVia === 'none';
  useEffect(() => {
    if (!uploadsBlocked) return;
    const timer = setInterval(() => void store.refreshSettings(), 4_000);
    return () => clearInterval(timer);
  }, [uploadsBlocked]);
  const maxSeconds = pickOne ? REPLACE_MAX_SECONDS : MAX_SECONDS[orientation];
  const trimmedWarning = videoDuration !== undefined && videoDuration > maxSeconds;
  const parts = pickOne && videoDuration ? Math.ceil(Math.min(videoDuration, REPLACE_MAX_SECONDS) / 15 - 1e-6) : 1;
  const tooShort = videoDuration !== undefined && videoDuration < 3;
  const uploading = uploadProgress !== undefined;

  // Everything still missing before a job can start. The button stays clickable
  // and, when pressed, lists these instead of silently doing nothing.
  const blockers: Blocker[] = [];
  if (!klingReady) blockers.push({ key: 'kling', message: 'Your Kling API key is missing.', fix: { label: 'Open Settings', href: '#/settings' } });
  if (videoMode === 'file' && !videoFile) blockers.push({ key: 'video', step: 1, message: 'Add a motion video.' });
  if (videoMode === 'url' && !hasVideo) blockers.push({ key: 'video', step: 1, message: 'Enter a video URL that starts with http:// or https://.' });
  if (hasVideo && tooShort) blockers.push({ key: 'short', step: 1, message: `The video is ${videoDuration!.toFixed(1)} s long; Kling needs at least 3 s.` });
  if (needsStorage) blockers.push({ key: 'uploads', step: 1, message: 'Uploaded videos need cloudflared (run “brew install cloudflared” in Terminal), a storage bucket in Settings, or a video URL instead.' });
  if (pickOne && hasVideo && !target) blockers.push({ key: 'target', step: 1, message: 'Mark the person to replace: drag a box around them on the video.' });
  if (!pickOne && background === 'location' && !meshyReady) blockers.push({ key: 'background', step: 4, message: 'Placing your character into a 3D location uses Meshy. Add a Meshy API key in Settings.', fix: { label: 'Open Settings', href: '#/settings' } });
  if (!pickOne && background === 'location' && !locationView) blockers.push({ key: 'location', step: 4, message: 'Choose the 3D location (and the view) to set the video in.' });
  if (!pickOne && background === 'video' && !meshyReady) blockers.push({ key: 'background', step: 4, message: 'Keeping the video’s background needs a Meshy API key (it places your character into the scene). Add it in Settings, or set Background to “Character photo”.', fix: { label: 'Open Settings', href: '#/settings' } });
  if (prompt.length > STUDIO_PROMPT_MAX) blockers.push({ key: 'prompt', step: 3, message: `The prompt is ${prompt.length - STUDIO_PROMPT_MAX} characters too long; shorten it.` });
  if (!selected) blockers.push({ key: 'character', step: 2, message: 'Choose a character.' });
  else if (selected.status === 'generating') blockers.push({ key: 'character', step: 2, message: `“${selected.name}” is still being generated; wait for it to finish.` });
  else if (selected.status !== 'ready') blockers.push({ key: 'character', step: 2, message: `“${selected.name}” is not usable (generation failed); pick another character.` });

  const [showBlockers, setShowBlockers] = useState(false);
  const [submitError, setSubmitError] = useState<string>();
  const visibleBlockers = showBlockers ? blockers : [];
  const stepInvalid = (step: number) => visibleBlockers.some((b) => b.step === step);

  const uploadCharacter = async (file: File) => {
    setUploadingCharacter(true);
    try {
      const character = await api.uploadCharacter(file.name.replace(/\.[^.]+$/, ''), file);
      store.upsert('characters', character);
      setCharacterId(character.id);
      setCharacterMode('library');
      store.toast('success', `Character “${character.name}” added`);
    } catch (error) {
      store.toast('error', (error as Error).message);
    } finally {
      setUploadingCharacter(false);
    }
  };

  const submit = async () => {
    if (uploading) return;
    setSubmitError(undefined);
    if (blockers.length || !characterId) {
      setShowBlockers(true);
      const first = blockers.find((b) => b.step);
      if (first) scrollToStep(first.step!);
      return;
    }
    setShowBlockers(false);
    setUploadProgress(0);
    try {
      const job = await api.createJob(
        {
          characterId,
          video: videoMode === 'file' ? videoFile : undefined,
          videoUrl: videoMode === 'url' ? videoUrl.trim() : undefined,
          prompt: prompt.trim() || undefined,
          orientation,
          resolution,
          audio,
          background,
          target: pickOne ? target : undefined,
          ...(!pickOne && background === 'location' && locationView ? { locationId: location!.id, locationViewId: locationView.id } : {}),
        },
        setUploadProgress,
      );
      store.upsert('jobs', job);
      store.toast('success', 'Job started');
      setPrompt('');
      navigate({ name: 'job', id: job.id });
    } catch (error) {
      setSubmitError((error as Error).message);
    } finally {
      setUploadProgress(undefined);
    }
  };

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <h1>New video</h1>
          <p className="muted">Your character replaces the person in a video and keeps every move. Three things shape the result: the motion video, the character, and your prompt.</p>
        </div>
      </header>

      {settings && (!klingReady || needsStorage) && (
        <div className="banner">
          {!klingReady && <p>Kling API key is missing — add it in <a href="#/settings">Settings</a>.</p>}
          {needsStorage && (
            <div className="banner__row">
              <p>
                Kling downloads the video from a link, so uploads need a way to share it. Easiest: install <code>cloudflared</code> by running{' '}
                <code>brew install cloudflared</code> in Terminal — no account needed. Alternatively configure a bucket in <a href="#/settings">Settings</a>, or use a video URL.
              </p>
              <button className="btn btn--sm" onClick={recheckUploads} disabled={recheckingUploads}>
                {recheckingUploads ? 'Checking…' : 'Check again'}
              </button>
            </div>
          )}
        </div>
      )}

      <div className="studio-trio">

          <Card step={1} id="step-1" invalid={stepInvalid(1)} title="Input video" subtitle={pickOne ? 'Any number of people · single continuous shot · 3–30 s' : 'One person, full body visible, single continuous shot, 3–30 s.'} actions={
            <Segmented<VideoMode> value={videoMode} onChange={(m) => { setVideoMode(m); setVideoDuration(undefined); }} options={[{ value: 'file', label: 'Upload' }, { value: 'url', label: 'URL' }]} />
          }>
            {videoMode === 'file' ? (
              videoFile ? (
                <div className="file-chip">
                  {Icon.film}
                  <div>
                    <strong>{videoFile.name}</strong>
                    <span className="muted"> · {bytes(videoFile.size)}{videoDuration ? ` · ${videoDuration.toFixed(1)} s` : ''}</span>
                  </div>
                  <button className="btn btn--ghost btn--sm" onClick={() => { setVideoFile(undefined); setVideoDuration(undefined); }}>Change</button>
                </div>
              ) : (
                <DropZone accept="video/*,.mkv,.mov,.mp4,.webm" onFile={setVideoFile}>
                  <div className="dropzone__icon">{Icon.upload}</div>
                  <strong>Drop a video or click to browse</strong>
                  <span className="muted">MP4, MOV, MKV, WebM — auto-converted, trimmed and resized to Kling’s limits</span>
                </DropZone>
              )
            ) : (
              <Field label="Public video URL" hint="If it already meets Kling’s limits it is passed through directly; otherwise it is downloaded and converted (requires storage).">
                <input type="url" value={videoUrl} onChange={(e) => setVideoUrl(e.target.value)} placeholder="https://…/dance.mp4" />
              </Field>
            )}
            {hasVideo && (
              <div className="replace-mode">
                <span className="field__label">Who to replace</span>
                <Segmented<ReplaceMode>
                  value={replaceMode}
                  onChange={setReplaceMode}
                  options={[
                    { value: 'all', label: 'The performer', hint: 'Kling Motion Control: the character takes over the main person' },
                    { value: 'one', label: 'One person I pick', hint: 'Kling video edit: swap one person, everyone else stays as they are' },
                  ]}
                />
                <span className="muted replace-mode__hint">
                  {pickOne
                    ? 'Only the person you mark is swapped for your character; everyone else, their movements and the scene stay untouched.'
                    : 'Best for single-person videos. With several people, Kling follows the largest one and re-renders the scene.'}
                </span>
              </div>
            )}
            {previewUrl && pickOne && <PersonPicker src={previewUrl} value={target} onChange={setTarget} onDuration={setVideoDuration} />}
            {previewUrl && pickOne && target && (
              <Field label="Describe them (optional)" hint="Helps Kling tell people apart, e.g. “man in the red jacket”">
                <input value={target.description ?? ''} maxLength={200} onChange={(e) => setTarget({ ...target, description: e.target.value })} placeholder="woman in the white dress" />
              </Field>
            )}
            {previewUrl && !pickOne && (
              <video className="preview" src={previewUrl} controls muted playsInline onLoadedMetadata={(e) => setVideoDuration(e.currentTarget.duration)} />
            )}
            {pickOne && !previewUrl && hasVideo && <p className="warn">This URL can’t be previewed here, so a person can’t be marked on it. Download the video and upload it instead.</p>}
            {tooShort && <p className="warn">This clip is shorter than 3 s — Kling needs at least 3 s of continuous motion.</p>}
            {trimmedWarning && !tooShort && (
              <p className="warn">
                {pickOne
                  ? `Clip is ${videoDuration!.toFixed(1)} s; replacing one person handles up to ${REPLACE_MAX_SECONDS} s, so it will be trimmed.`
                  : `Clip is ${videoDuration!.toFixed(1)} s; with “${orientation === 'image' ? 'Match image' : 'Match video'}” orientation the limit is ${MAX_SECONDS[orientation]} s, so it will be trimmed.`}
              </p>
            )}
            {pickOne && parts > 1 && !tooShort && (
              <p className="muted">Kling edits up to 15 s at a time, so this video is processed in {parts} parts and joined back together.</p>
            )}
          </Card>

          <Card step={2} id="step-2" invalid={stepInvalid(2)} title="Character" subtitle="Who should perform the motion. Proportions should match the performer (full body ↔ full body)." actions={
            <Segmented<CharacterMode> value={characterMode} onChange={setCharacterMode} options={[{ value: 'library', label: 'Library' }, { value: 'upload', label: 'Upload' }, { value: 'generate', label: 'Design with AI' }]} />
          }>
            {characterMode === 'library' && (
              characters.length ? (
                <div className="tiles">
                  {characters.map((c) => (
                    <CharacterTile key={c.id} character={c} selected={c.id === characterId} onSelect={() => setCharacterId(c.id)}>
                      <span className="tile__actions" onClick={(e) => e.stopPropagation()}>
                        <a className="icon-btn" title="Edit or delete this character" href={`#/characters/${c.id}`}>✎</a>
                      </span>
                    </CharacterTile>
                  ))}
                </div>
              ) : (
                <p className="muted">No characters yet — upload an image or design one with AI.</p>
              )
            )}
            {characterMode === 'upload' && (
              <DropZone accept="image/png,image/jpeg,image/webp" onFile={uploadCharacter}>
                <div className="dropzone__icon">{Icon.characters}</div>
                <strong>{uploadingCharacter ? 'Uploading…' : 'Drop a character image'}</strong>
                <span className="muted">JPG, PNG or WebP · head and body clearly visible · auto-padded to Kling’s aspect limits</span>
              </DropZone>
            )}
            {characterMode === 'generate' && (
              <CharacterCreator onCreated={(c) => { setCharacterId(c.id); setCharacterMode('library'); }} />
            )}
          </Card>

          <StudioPrompt
            prompt={prompt}
            onChange={setPrompt}
            pickOne={pickOne}
            background={background}
            locationId={locationId}
            target={target}
            onSubmit={() => void submit()}
          />
      </div>

      <div className="studio">
        <div className="studio__main">
          <Card step={4} id="step-4" invalid={stepInvalid(4)} title="Generation settings">
            {pickOne && <p className="muted">The scene and everyone else come straight from your video, so there is no background or orientation to choose.</p>}
            <div className="grid-2">
              {!pickOne && <Field label="Background" hint={background === 'video'
                ? 'Keeps the scene of your video: Meshy first places the character into the video’s opening frame (uses Meshy credits)'
                : background === 'location'
                  ? 'Sets the video in one of your 3D locations: Meshy places the character into the chosen view, with its light (uses Meshy credits)'
                  : 'Uses the scene from your character photo'}>
                <Segmented value={background} onChange={setBackground} options={[{ value: 'video', label: 'From video' }, { value: 'location', label: '3D location' }, { value: 'character', label: 'Character photo' }]} />
              </Field>}
              {!pickOne && <Field label="Character orientation" hint={orientation === 'video' ? 'Follows the performer’s facing direction · up to 30 s' : 'Keeps the facing direction of your image · up to 10 s'}>
                <Segmented value={orientation} onChange={setOrientation} options={[{ value: 'video', label: 'Match video' }, { value: 'image', label: 'Match image' }]} />
              </Field>}
              <Field label="Resolution">
                <Segmented value={resolution} onChange={setResolution} options={[{ value: '1080p', label: '1080p' }, { value: '720p', label: '720p' }]} />
              </Field>
              <Field label="Audio">
                <Segmented value={audio} onChange={setAudio} options={[{ value: 'original', label: 'Keep original' }, { value: 'off', label: 'Mute' }]} />
              </Field>
            </div>
            {!pickOne && background === 'location' && (
              <div className="field">
                <span className="field__label">3D location</span>
                <LocationPicker locationId={locationId} onLocationChange={setLocationId} viewIds={locationViewIds} onViewIdsChange={setLocationViewIds} maxViews={1} />
              </div>
            )}
          </Card>
        </div>

        <aside className="studio__summary">
          <Card title="Summary">
            <dl className="summary">
              <dt>Prompt</dt>
              <dd className="summary__prompt" title={prompt}>{prompt.trim() || <span className="muted">None (optional)</span>}</dd>
              <dt>Video</dt>
              <dd>{videoMode === 'file' ? (videoFile?.name ?? '—') : videoUrl || '—'}</dd>
              <dt>Character</dt>
              <dd>{selected?.name ?? '—'}</dd>
              <dt>Output</dt>
              <dd>{resolution} · {audio === 'original' ? 'with audio' : 'muted'}</dd>
              <dt>Replace</dt>
              <dd>{pickOne ? (target ? `One person (${positionLabel(target.box)})` : 'One person — not marked yet') : 'The performer'}</dd>
              {pickOne ? (
                <>
                  <dt>Engine</dt>
                  <dd>Kling 3.0 video edit{parts > 1 ? ` · ${parts} parts` : ''}</dd>
                </>
              ) : (
                <>
                  <dt>Background</dt>
                  <dd>{background === 'video' ? 'From the video' : background === 'location' ? (location ? `3D location · ${location.name}${locationView ? ` (${locationView.name})` : ''}` : '3D location — not chosen') : 'From the character photo'}</dd>
                </>
              )}
              {videoMode === 'file' && uploadsVia !== 'none' && (
                <>
                  <dt>Sharing</dt>
                  <dd title={uploadsVia === 'tunnel' ? 'The video stays on this computer and is shared with Kling through a private, expiring link while the job runs.' : undefined}>
                    {uploadsVia === 'tunnel' ? 'Private temporary link' : 'Your bucket'}
                  </dd>
                </>
              )}
            </dl>
            {selected?.status === 'ready' && <img className="summary__image" src={api.characterImageUrl(selected)} alt="" />}
            {uploadProgress !== undefined && (
              <div className="stack-sm">
                <span className="muted">Uploading {Math.round(uploadProgress * 100)}%</span>
                <ProgressBar value={uploadProgress * 100} />
              </div>
            )}
            <button className="btn btn--primary btn--block btn--lg" disabled={uploading} onClick={submit}>
              {Icon.sparkle} {uploading ? `Uploading ${Math.round(uploadProgress! * 100)}%…` : 'Generate video'}
            </button>
            {visibleBlockers.length > 0 && (
              <div className="form-errors" role="alert">
                <p className="form-errors__title">Before generating:</p>
                <ul>
                  {visibleBlockers.map((b) => (
                    <li key={b.key}>
                      <span>{b.message}</span>
                      {b.fix ? (
                        <a href={b.fix.href}>{b.fix.label}</a>
                      ) : b.step ? (
                        <button type="button" className="link" onClick={() => scrollToStep(b.step!)}>Go to step {b.step}</button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {submitError && (
              <div className="form-errors" role="alert">
                <p className="form-errors__title">Could not start the job</p>
                <p>{submitError}</p>
              </div>
            )}
          </Card>
        </aside>
      </div>
    </div>
  );
}

