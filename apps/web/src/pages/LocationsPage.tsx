import { useRef, useState } from 'react';
import type { LocationSnapshot, Meshy3DModel } from '@vmc/core';
import { api } from '../api/ApiClient';
import { GptWriter } from '../components/GptWriter';
import { Card, EmptyState, Field, Icon, Segmented, Spinner } from '../components/ui';
import { LOCATION_IDEAS, SOURCE_LABEL } from '../locations';
import { store, useAppStore } from '../state/AppStore';
import { useDraft } from '../state/drafts';
import { navigate } from '../state/router';

type Mode = 'text' | 'photos' | 'import';
export const MODEL_ORDER: Meshy3DModel[] = ['meshy-7.1', 'meshy-6', 'meshy-6-lite'];
/** Meshy's 800-character limit minus the words the engine wraps around the description. */
export const MAX_PROMPT = 470;
/** Words that describe a video or its people rather than the place; Meshy would model them into the location. */
export const NOT_A_PLACE = /\b(persons?|people|man|woman|men|women|girl|boy|guy|someone|character|talking|speaking|walking|dancing|video|minutes?|seconds?|generate|animation|animate)\b/i;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/** The 3D location library: build places with Meshy, import .glb models, open one to light and frame it. */
export function LocationsPage() {
  const locations = useAppStore((s) => s.locations);
  const loaded = useAppStore((s) => s.loaded);

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <h1>3D Locations</h1>
          <p className="muted">
            Build a place once in 3D, then use it in any video. Every shot sees the same walls, goods, stones and light, because they all come
            from the same model.
          </p>
        </div>
      </header>

      <div className="locations-top">
        <Card title="New location" subtitle="Meshy builds a textured 3D model of the place. It usually takes 2–5 minutes.">
          <LocationCreator />
        </Card>
        <Card title="How it works">
          <ol className="steps-list">
            <li><strong>Build</strong> the place from a description or photos, or import your own .glb.</li>
            <li><strong>Light and frame it</strong>: pick the light, list what must never change, and capture camera views.</li>
            <li>
              <strong>Use it</strong>: on a finished video choose <em>Edit this video → 3D location</em>, or in Studio set <em>Background → 3D location</em>.
            </li>
          </ol>
        </Card>
      </div>

      {loaded && !locations.length ? (
        <EmptyState icon={Icon.cube} title="No locations yet">
          <p className="muted">Describe a place above to build your first one.</p>
        </EmptyState>
      ) : (
        <div className="tiles tiles--wide">
          {locations.map((l) => (
            <LocationTile key={l.id} location={l} onSelect={() => navigate({ name: 'location', id: l.id })} />
          ))}
        </div>
      )}
    </div>
  );
}

export function LocationTile({ location, selected, onSelect, children }: { location: LocationSnapshot; selected?: boolean; onSelect?: () => void; children?: React.ReactNode }) {
  const videos = useAppStore((s) => s.jobs.filter((j) => j.input.location?.locationId === location.id).length);
  const running = useAppStore((s) => s.jobs.filter((j) => j.input.location?.locationId === location.id && !['succeeded', 'failed', 'cancelled'].includes(j.status)).length);
  const hasCover = location.views.length > 0 || Boolean(location.thumbnailPath);
  return (
    <div className={`tile ${selected ? 'is-selected' : ''} ${onSelect ? 'is-clickable' : ''}`} onClick={onSelect} role={onSelect ? 'button' : undefined} aria-pressed={onSelect ? selected : undefined}>
      <div className="tile__media tile__media--wide">
        {location.status === 'generating' ? (
          <div className="tile__placeholder">
            <Spinner />
            <span>Building in 3D · {location.progress}%</span>
          </div>
        ) : location.status === 'failed' ? (
          <div className="tile__placeholder tile__placeholder--bad">
            {Icon.x}
            <span>Failed</span>
          </div>
        ) : hasCover ? (
          <img src={api.locationCoverUrl(location)} alt={location.name} loading="lazy" />
        ) : (
          <div className="tile__placeholder">
            {Icon.cube}
            <span>Open to capture views</span>
          </div>
        )}
        {selected && <span className="tile__check">{Icon.check}</span>}
        <span className="tile__tag">{location.source === 'import' ? '.glb' : 'Meshy'}</span>
      </div>
      <div className="tile__footer">
        <span className="tile__name" title={location.name}>{location.name}</span>
        <span className="muted small">
          {location.status === 'ready' ? `${location.views.length} view${location.views.length === 1 ? '' : 's'}` : SOURCE_LABEL[location.source]}
          {videos > 0 && ` · ${videos} video${videos === 1 ? '' : 's'}`}
          {running > 0 && <span className="tile__running"> · {running} running</span>}
        </span>
        {children}
      </div>
      {location.status === 'failed' && location.error && <p className="tile__error">{location.error.message}</p>}
    </div>
  );
}

function LocationCreator() {
  const costs = useAppStore((s) => s.locationCosts);
  const meshyReady = useAppStore((s) => s.settings?.meshy.apiKey.isSet ?? false);
  // A half-written location survives leaving the page; the text even survives a restart.
  const [mode, setMode] = useDraft<Mode>('location-new:mode', 'text', { persist: true });
  const [name, setName] = useDraft('location-new:name', '', { persist: true });
  const [prompt, setPrompt] = useDraft('location-new:prompt', '', { persist: true });
  const [model, setModel] = useDraft<Meshy3DModel>('location-new:model', 'meshy-7.1', { persist: true });
  const [photos, setPhotos] = useDraft<Array<{ file: File; url: string }>>('location-new:photos', []);
  const [glb, setGlb] = useDraft<File | undefined>('location-new:glb', undefined);
  const [busy, setBusy] = useState<number>();
  const [error, setError] = useState<string>();
  const photoInput = useRef<HTMLInputElement>(null);
  const glbInput = useRef<HTMLInputElement>(null);

  const cost = costs?.[model]?.[mode === 'photos' ? 'image' : 'text'];
  const notAPlace = mode === 'text' ? prompt.match(NOT_A_PLACE)?.[0] : undefined;

  const addPhotos = (files: Iterable<File>) => {
    const images = [...files].filter((f) => PHOTO_TYPES.includes(f.type));
    if (images.length < [...files].length) store.toast('error', 'Only JPG, PNG and WebP photos can be used.');
    setPhotos((current) => {
      const room = 4 - current.length;
      if (images.length > room) store.toast('error', 'Meshy uses up to 4 photos of the same place.');
      return [...current, ...images.slice(0, Math.max(0, room)).map((file) => ({ file, url: URL.createObjectURL(file) }))];
    });
  };

  const reset = () => {
    setPrompt('');
    setName('');
    photos.forEach((p) => URL.revokeObjectURL(p.url));
    setPhotos([]);
    setGlb(undefined);
  };

  const submit = async () => {
    setError(undefined);
    const finalName = name.trim() || (mode === 'import' ? glb?.name.replace(/\.glb$/i, '') ?? '' : '');
    if (!finalName) return setError('Give the location a name.');
    if (mode === 'text' && prompt.trim().length < 3) return setError('Describe the place.');
    if (mode === 'photos' && !photos.length) return setError('Add 1 to 4 photos of the same place.');
    if (mode === 'import' && !glb) return setError('Choose a .glb file.');
    setBusy(0);
    try {
      let created: LocationSnapshot;
      if (mode === 'text') created = await api.generateLocation({ name: finalName, prompt: prompt.trim(), model });
      else if (mode === 'photos') created = await api.locationFromImages({ name: finalName, description: prompt.trim() || undefined, model, images: photos.map((p) => p.file) }, setBusy);
      else created = await api.importLocation(finalName, glb!, setBusy);
      store.upsert('locations', created);
      store.toast('success', mode === 'import' ? 'Location imported' : 'Meshy is building the location');
      reset();
      navigate({ name: 'location', id: created.id });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="creator">
      <Segmented
        value={mode}
        onChange={(m) => {
          setMode(m);
          setError(undefined);
        }}
        options={[
          { value: 'text', label: 'Describe' },
          { value: 'photos', label: 'From photos' },
          { value: 'import', label: 'Import .glb' },
        ]}
      />

      <Field label="Name">
        <input value={name} onChange={(e) => setName(e.target.value.slice(0, 80))} placeholder="Old town shop" />
      </Field>

      {mode !== 'import' && (
        <Field
          label={mode === 'text' ? 'What does the place look like?' : 'Description (optional)'}
          hint={mode === 'text' ? `${prompt.length}/${MAX_PROMPT} · only the place, no people: name the walls, floor, objects and materials` : 'Helps Meshy texture it and is used in prompts later'}
        >
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value.slice(0, MAX_PROMPT))} rows={3} placeholder={LOCATION_IDEAS[0]!.text} />
        </Field>
      )}
      {mode === 'text' && (
        <GptWriter
          kind="location"
          value={prompt}
          onApply={(t) => setPrompt(t.slice(0, MAX_PROMPT))}
          maxLength={MAX_PROMPT}
          context={{ name: name.trim() || undefined }}
          onName={(n) => {
            if (!name.trim()) setName(n.slice(0, 80));
          }}
        />
      )}

      {notAPlace && (
        <p className="warn">
          Describe only the place: walls, floor, furniture, objects, materials. “{notAPlace}” sounds like the video or its people; Meshy would build
          them into the location. People come from your video or character.
        </p>
      )}

      {mode === 'text' && (
        <div className="creator__ideas">
          <span className="muted">Ideas</span>
          {LOCATION_IDEAS.map((idea) => (
            <button key={idea.label} type="button" className="chip-btn" onClick={() => {
              setPrompt(idea.text);
              if (!name.trim()) setName(idea.label);
            }}>
              {idea.label}
            </button>
          ))}
        </div>
      )}

      {mode === 'photos' && (
        <div className="attachments" onDragOver={(e) => e.preventDefault()} onDrop={(e) => {
          e.preventDefault();
          addPhotos(e.dataTransfer.files);
        }}>
          {photos.map((p, i) => (
            <figure key={p.url} className="attachment">
              <img src={p.url} alt={p.file.name} />
              {i === 0 && <span className="attachment__tag">front</span>}
              <button type="button" className="attachment__remove" aria-label={`Remove ${p.file.name}`} onClick={() => {
                URL.revokeObjectURL(p.url);
                setPhotos((c) => c.filter((x) => x !== p));
              }}>×</button>
            </figure>
          ))}
          {photos.length < 4 && (
            <button type="button" className="attachment attachment--add" onClick={() => photoInput.current?.click()}>
              <span aria-hidden>+</span>
              <span className="small">Add photo</span>
            </button>
          )}
          <input ref={photoInput} type="file" accept={PHOTO_TYPES.join(',')} multiple hidden onChange={(e) => {
            if (e.target.files) addPhotos(e.target.files);
            e.target.value = '';
          }} />
          <span className="muted small attachments__hint">1–4 photos of the same place from different angles; the first is the front. Under 20 MB each.</span>
        </div>
      )}

      {mode === 'import' && (
        <div className="file-chip">
          {Icon.cube}
          <div>{glb ? `${glb.name} · ${(glb.size / 1024 / 1024).toFixed(1)} MB` : <span className="muted">A self-contained .glb (textures inside). Free, no AI.</span>}</div>
          <button type="button" className="btn btn--sm" onClick={() => glbInput.current?.click()}>{glb ? 'Change' : 'Choose file'}</button>
          <input ref={glbInput} type="file" accept=".glb,model/gltf-binary" hidden onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) setGlb(file);
            e.target.value = '';
          }} />
        </div>
      )}

      {mode !== 'import' && (
        <div className="field">
          <span className="field__label">Meshy model</span>
          <div className="model-cards" role="radiogroup" aria-label="Meshy model">
            {MODEL_ORDER.map((id) => {
              const c = costs?.[id];
              return (
                <button key={id} type="button" role="radio" aria-checked={model === id} className={`model-card ${model === id ? 'is-active' : ''}`} onClick={() => setModel(id)}>
                  <strong>{c?.label ?? id}</strong>
                  <span className="muted small">{c?.note}</span>
                  <span className="model-card__meta">{c ? `${mode === 'photos' ? c.image : c.text} Meshy credits` : ''}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="edit-panel__row">
        {mode !== 'import' && !meshyReady && <p className="warn">Add a Meshy API key in Settings to build locations.</p>}
        <div className="edit-panel__go">
          <button className="btn btn--primary" disabled={busy !== undefined || (mode !== 'import' && !meshyReady)} onClick={() => void submit()}>
            {mode === 'import' ? Icon.upload : Icon.cube}{' '}
            {busy !== undefined
              ? busy > 0 && busy < 1 ? `Uploading ${Math.round(busy * 100)}%…` : 'Starting…'
              : mode === 'import' ? 'Import' : `Build location${cost ? ` · ${cost} credits` : ''}`}
          </button>
        </div>
      </div>
      {error && (
        <div className="form-errors" role="alert">
          <p>{error}</p>
        </div>
      )}
    </div>
  );
}
