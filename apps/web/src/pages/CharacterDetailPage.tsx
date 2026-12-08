import { useEffect, useRef, useState } from 'react';
import type { CharacterImageKind, CharacterSnapshot, ImageProvider, ImageResolution } from '@vmc/core';
import { api } from '../api/ApiClient';
import { GptWriter } from '../components/GptWriter';
import { Card, DropZone, EmptyState, Field, Icon, ProgressBar, Segmented, Spinner } from '../components/ui';
import { timeAgo } from '../format';
import { useDraft, Drafts } from '../state/drafts';
import { store, useAppStore } from '../state/AppStore';
import { href, navigate } from '../state/router';
import { JobRow } from './JobsPage';

const ENGINE: Record<ImageProvider, string> = { kling: 'Kling', meshy: 'Meshy' };
const KIND_LABEL: Record<CharacterImageKind, string> = { original: 'Original', upload: 'Uploaded', adjusted: 'Cropped / rotated', ai: 'Changed with AI' };

/** Starting points for a prompt change; the user finishes the sentence. */
const CHANGE_IDEAS = [
  { label: 'Outfit', text: 'Same person, now wearing ' },
  { label: 'Hair', text: 'Same person with a different hairstyle: ' },
  { label: 'Expression', text: 'Same person with a warm, natural smile' },
  { label: 'Plain background', text: 'Same person, plain light-grey studio background, nothing else in the picture' },
  { label: 'Full body', text: 'Same person, full body from head to feet, standing straight, arms relaxed at the sides' },
  { label: 'Lighting', text: 'Same person, soft even studio lighting, no harsh shadows' },
];

async function run(action: () => Promise<CharacterSnapshot>, success?: string): Promise<boolean> {
  try {
    store.upsert('characters', await action());
    if (success) store.toast('success', success);
    return true;
  } catch (error) {
    store.toast('error', (error as Error).message);
    return false;
  }
}

/** One character: its picture, ways to change it, earlier pictures, the videos made with it, and delete. */
export function CharacterDetailPage({ id }: { id: string }) {
  const character = useAppStore((s) => s.characters.find((c) => c.id === id));
  const loaded = useAppStore((s) => s.loaded);
  const allJobs = useAppStore((s) => s.jobs);
  const jobs = allJobs.filter((j) => j.input.characterId === id);
  const [deleting, setDeleting] = useState(false);

  if (!character) {
    return (
      <div className="page">
        {loaded ? (
          <EmptyState icon={Icon.characters} title="This character no longer exists">
            <a className="btn" href="#/characters">Back to characters</a>
          </EmptyState>
        ) : (
          <Spinner />
        )}
      </div>
    );
  }

  const ready = character.status === 'ready';
  const editing = Boolean(character.edit && !character.edit.error);
  const running = jobs.filter((j) => !['succeeded', 'failed', 'cancelled'].includes(j.status));

  const rename = async () => {
    const name = prompt('Rename character', character.name)?.trim();
    if (!name || name === character.name) return;
    await run(() => api.renameCharacter(character.id, name));
  };

  const remove = async () => {
    if (running.length) return store.toast('error', 'A job using this character is still running. Wait for it to finish (or cancel it) first.');
    const made = jobs.length ? ` ${jobs.length} video${jobs.length > 1 ? 's' : ''} made with it keep their results.` : '';
    if (!confirm(`Delete “${character.name}” and all its pictures? This cannot be undone.${made}`)) return;
    setDeleting(true);
    try {
      await api.deleteCharacter(character.id);
      store.remove('characters', character.id);
      Drafts.clear(`character:${character.id}:`);
      store.toast('success', `Deleted “${character.name}”`);
      navigate({ name: 'characters' });
    } catch (error) {
      store.toast('error', (error as Error).message);
      setDeleting(false);
    }
  };

  const useInStudio = () => {
    store.pendingStudio = { characterId: character.id, source: 'character' };
    navigate({ name: 'studio' });
  };

  return (
    <div className="page">
      <a className="back-link" href="#/characters">{Icon.back} Characters</a>
      <header className="page__header">
        <div>
          <h1>{character.name}</h1>
          <p className="muted">
            {character.source === 'upload' ? 'Uploaded' : `Designed with ${ENGINE[character.source]}`} · {timeAgo(character.createdAt)}
            {character.width ? ` · ${character.width}×${character.height}` : ''}
          </p>
        </div>
        <div className="row">
          <button className="btn" onClick={() => void rename()}>✎ Rename</button>
          {ready && <button className="btn" onClick={useInStudio}>{Icon.studio} Use in Studio</button>}
          <button className="btn btn--danger" disabled={deleting} onClick={() => void remove()}>{Icon.trash} {deleting ? 'Deleting…' : 'Delete'}</button>
        </div>
      </header>

      {!ready ? (
        <Card>
          {character.status === 'generating' ? (
            <div className="stack-sm">
              <span className="muted">Generating… {character.progress}%</span>
              <ProgressBar value={character.progress} />
            </div>
          ) : (
            <p className="warn">Generation failed{character.error ? `: ${character.error.message}` : ''}. Delete it and design a new one.</p>
          )}
        </Card>
      ) : (
        <div className="character-detail">
          <ImageAdjuster character={character} disabled={editing} />
          <div className="character-detail__side">
            <AiChangeCard character={character} />
            <Card title="Upload a new picture" subtitle="Replaces the picture; the current one stays in the history below.">
              <ReplaceDrop character={character} disabled={editing} />
            </Card>
          </div>
        </div>
      )}

      <VersionList character={character} disabled={editing} />

      <Card title={`Videos with ${character.name}${jobs.length ? ` · ${jobs.length}` : ''}`} subtitle="Each video keeps the picture it was made with, so changing or deleting this character doesn’t change them.">
        {jobs.length ? (
          <div className="job-list">
            {jobs.slice(0, 8).map((j) => <JobRow key={j.id} job={j} to={href({ name: 'job', id: j.id })} />)}
          </div>
        ) : (
          <p className="muted">No videos yet.</p>
        )}
      </Card>
    </div>
  );
}

function ReplaceDrop({ character, disabled }: { character: CharacterSnapshot; disabled: boolean }) {
  const [progress, setProgress] = useState<number>();
  const upload = async (file: File) => {
    if (disabled) return store.toast('error', 'Wait for the AI change to finish first.');
    setProgress(0);
    await run(() => api.replaceCharacterImage(character.id, file, { fileName: file.name, kind: 'upload' }, setProgress), 'Picture replaced');
    setProgress(undefined);
  };
  return (
    <DropZone accept="image/png,image/jpeg,image/webp" onFile={(f) => void upload(f)} compact>
      <div className="dropzone__icon">{Icon.upload}</div>
      <strong>{progress !== undefined ? `Uploading ${Math.round(progress * 100)}%…` : 'Drop an image or click to browse'}</strong>
      <span className="muted">JPG, PNG or WebP · head and body clearly visible</span>
    </DropZone>
  );
}

// ── Prompt change (Kling / Meshy image-to-image) ─────────────────────────

function AiChangeCard({ character }: { character: CharacterSnapshot }) {
  const settings = useAppStore((s) => s.settings);
  const klingLimits = useAppStore((s) => s.credits?.kling.limits);
  const keys: Record<ImageProvider, boolean> = { kling: settings?.kling.apiKey.isSet ?? false, meshy: settings?.meshy.apiKey.isSet ?? false };
  const draft = `character:${character.id}:`;
  const [provider, setProvider] = useDraft<ImageProvider>(`${draft}provider`, keys.kling || !keys.meshy ? 'kling' : 'meshy');
  const [text, setText] = useDraft(`${draft}prompt`, '', { persist: true });
  const [resolution, setResolution] = useDraft<ImageResolution>(`${draft}resolution`, '1k');
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const edit = character.edit;

  useEffect(() => {
    if (!keys[provider] && (keys.kling || keys.meshy)) setProvider(keys.kling ? 'kling' : 'meshy');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys.kling, keys.meshy]);

  const packMissing = provider === 'kling' && klingLimits?.find((l) => l.label === 'Character design')?.blocking;

  const start = async () => {
    const prompt = text.trim();
    if (prompt.length < 3) return store.toast('error', 'Describe the change in a few words.');
    if (!confirm(`Change the picture with ${ENGINE[provider]}? This uses ${ENGINE[provider]} image credits. The current picture is kept in the history.`)) return;
    setBusy(true);
    if (await run(() => api.modifyCharacter(character.id, { provider, prompt, resolution }), `${ENGINE[provider]} is changing the picture…`)) Drafts.clear(`${draft}prompt`);
    setBusy(false);
  };

  if (edit && !edit.error) {
    return (
      <Card title="Changing the picture" subtitle={`${ENGINE[edit.provider]} · “${edit.prompt}”`}>
        <div className="stack-sm">
          <span className="muted">{edit.progress}% · started {timeAgo(edit.startedAt)}</span>
          <ProgressBar value={edit.progress} />
          <div className="row">
            <button className="btn btn--sm" onClick={() => confirm('Stop this change? Credits already charged are not refunded.') && void run(() => api.cancelCharacterEdit(character.id))}>{Icon.stop} Cancel</button>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card title="Change it with a prompt" subtitle="Describe what should be different. The AI starts from the current picture and keeps the person’s look; the result becomes the new picture.">
      {edit?.error && (
        <div className="form-errors" role="alert">
          <p className="form-errors__title">The last change failed</p>
          <p>{edit.error.message}</p>
          <div className="row">
            <button className="btn btn--sm" onClick={() => { setText(edit.prompt); void run(() => api.cancelCharacterEdit(character.id)); }}>Edit the prompt and retry</button>
            <button className="btn btn--sm btn--ghost" onClick={() => void run(() => api.cancelCharacterEdit(character.id))}>Dismiss</button>
          </div>
        </div>
      )}
      {!keys.kling && !keys.meshy ? (
        <p className="notice">Add a Kling or Meshy API key in <a href="#/settings">Settings</a> to change pictures with AI.</p>
      ) : (
        <div className="stack-sm">
          <Segmented<ImageProvider>
            value={provider}
            onChange={setProvider}
            options={[
              { value: 'kling', label: 'Kling AI', hint: keys.kling ? 'Keeps the face and body (subject reference)' : 'Add a Kling key in Settings' },
              { value: 'meshy', label: 'Meshy', hint: keys.meshy ? 'Meshy image-to-image' : 'Add a Meshy key in Settings' },
            ]}
          />
          {!keys[provider] && <p className="notice">{ENGINE[provider]} has no API key yet. Add it in <a href="#/settings">Settings</a>.</p>}
          {packMissing && <p className="warn">Your Kling account shows no image resource pack, so Kling may refuse this. Buy one in the Kling console, or switch to Meshy.</p>}
          <div className="creator__ideas">
            {CHANGE_IDEAS.map((idea) => (
              <button key={idea.label} type="button" className="chip-btn" onClick={() => { setText(idea.text); requestAnimationFrame(() => { area.current?.focus(); area.current?.setSelectionRange(idea.text.length, idea.text.length); }); }}>
                {idea.label}
              </button>
            ))}
          </div>
          <Field label="What should change?" hint={`${text.length}/2500 · a fictional person only, not a real or famous one`}>
            <textarea ref={area} rows={4} maxLength={2500} value={text} onChange={(e) => setText(e.target.value)} placeholder="Same person, now wearing a red hoodie and white sneakers" />
          </Field>
          <GptWriter kind="character-edit" value={text} onApply={(t) => setText(t.slice(0, 2500))} maxLength={2500} context={{ engine: ENGINE[provider], character: character.name }} />
          <div className="row row--between">
            {provider === 'kling' ? (
              <Segmented<ImageResolution> value={resolution} onChange={setResolution} options={[{ value: '1k', label: '1K' }, { value: '2k', label: '2K' }]} />
            ) : <span />}
            <button className="btn btn--primary" disabled={busy || !keys[provider] || text.trim().length < 3} onClick={() => void start()}>
              {Icon.sparkle} {busy ? 'Starting…' : `Change with ${ENGINE[provider]}`}
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}

// ── Crop / rotate / flip, done locally ───────────────────────────────────

interface Rect { x: number; y: number; w: number; h: number }
type CropShape = 'free' | '9:16' | '3:4' | '1:1' | '16:9';
const SHAPE_RATIO: Record<Exclude<CropShape, 'free'>, number> = { '9:16': 9 / 16, '3:4': 3 / 4, '1:1': 1, '16:9': 16 / 9 };
const FULL: Rect = { x: 0, y: 0, w: 1, h: 1 };

function ImageAdjuster({ character, disabled }: { character: CharacterSnapshot; disabled: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [bitmap, setBitmap] = useState<ImageBitmap>();
  const [rotation, setRotation] = useState(0);
  const [flip, setFlip] = useState(false);
  const [crop, setCrop] = useState<Rect>(FULL);
  const [shape, setShape] = useState<CropShape>('free');
  const [cropping, setCropping] = useState(false);
  const [saving, setSaving] = useState(false);
  const drag = useRef<{ mode: 'new' | 'move'; start: { x: number; y: number }; rect: Rect } | undefined>(undefined);
  const url = api.characterImageUrl(character);

  // Load the current picture (fetched as a blob so the canvas can be exported).
  useEffect(() => {
    let cancelled = false;
    void fetch(url)
      .then((r) => r.blob())
      .then((b) => createImageBitmap(b))
      .then((bmp) => {
        if (cancelled) return bmp.close();
        setBitmap((old) => {
          old?.close();
          return bmp;
        });
        setRotation(0);
        setFlip(false);
        setCrop(FULL);
        setCropping(false);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [url]);

  // Draw the rotated / flipped picture.
  useEffect(() => {
    const c = canvas.current;
    if (!c || !bitmap) return;
    const quarter = rotation % 180 !== 0;
    c.width = quarter ? bitmap.height : bitmap.width;
    c.height = quarter ? bitmap.width : bitmap.height;
    const ctx = c.getContext('2d')!;
    ctx.save();
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    if (flip) ctx.scale(-1, 1);
    ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
    ctx.restore();
  }, [bitmap, rotation, flip]);

  const changed = rotation !== 0 || flip || crop.w < 0.999 || crop.h < 0.999;

  const turn = (deg: number) => {
    setRotation((r) => (r + deg + 360) % 360);
    setCrop(FULL);
  };

  /** Normalised point on the canvas from a pointer event. */
  const point = (e: React.PointerEvent): { x: number; y: number } => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };

  /** A rect from two corners, held to the chosen shape (in pixels, not normalised units). */
  const fromCorners = (a: { x: number; y: number }, b: { x: number; y: number }): Rect => {
    let w = Math.abs(b.x - a.x);
    let h = Math.abs(b.y - a.y);
    if (shape !== 'free' && canvas.current) {
      const aspect = canvas.current.width / canvas.current.height; // normalised → pixel ratio
      const want = SHAPE_RATIO[shape] / aspect;
      if (w / Math.max(h, 1e-6) > want) w = h * want;
      else h = w / want;
      w = Math.min(w, b.x >= a.x ? 1 - a.x : a.x);
      h = Math.min(h, b.y >= a.y ? 1 - a.y : a.y);
      if (w / Math.max(h, 1e-6) > want) w = h * want;
      else h = w / want;
    }
    return { x: b.x >= a.x ? a.x : a.x - w, y: b.y >= a.y ? a.y : a.y - h, w, h };
  };

  const onDown = (e: React.PointerEvent) => {
    if (!cropping) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = point(e);
    const inside = p.x >= crop.x && p.x <= crop.x + crop.w && p.y >= crop.y && p.y <= crop.y + crop.h && (crop.w < 0.999 || crop.h < 0.999);
    drag.current = { mode: inside ? 'move' : 'new', start: p, rect: crop };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = point(e);
    if (d.mode === 'move') {
      const x = Math.min(1 - d.rect.w, Math.max(0, d.rect.x + p.x - d.start.x));
      const y = Math.min(1 - d.rect.h, Math.max(0, d.rect.y + p.y - d.start.y));
      setCrop({ ...d.rect, x, y });
    } else {
      setCrop(fromCorners(d.start, p));
    }
  };
  const onUp = () => {
    drag.current = undefined;
    setCrop((c) => (c.w < 0.03 || c.h < 0.03 ? FULL : c));
  };

  const pickShape = (s: CropShape) => {
    setShape(s);
    setCropping(true);
    if (s === 'free' || !canvas.current) return;
    // Largest centred box of that shape.
    const aspect = canvas.current.width / canvas.current.height;
    const want = SHAPE_RATIO[s] / aspect;
    const w = want > 1 ? 1 : want;
    const h = want > 1 ? 1 / want : 1;
    setCrop({ x: (1 - w) / 2, y: (1 - h) / 2, w, h });
  };

  const reset = () => {
    setRotation(0);
    setFlip(false);
    setCrop(FULL);
    setCropping(false);
  };

  const save = async () => {
    const c = canvas.current;
    if (!c) return;
    const sx = Math.round(crop.x * c.width);
    const sy = Math.round(crop.y * c.height);
    const sw = Math.max(1, Math.round(crop.w * c.width));
    const sh = Math.max(1, Math.round(crop.h * c.height));
    if (sw < 300 || sh < 300) return store.toast('error', `The cropped picture would be ${sw}×${sh}; Kling needs at least 300 px on each side. Crop less.`);
    const out = document.createElement('canvas');
    out.width = sw;
    out.height = sh;
    out.getContext('2d')!.drawImage(c, sx, sy, sw, sh, 0, 0, sw, sh);
    const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'));
    if (!blob) return store.toast('error', 'Could not export the picture.');
    const what = [rotation ? `rotated ${rotation}°` : '', flip ? 'mirrored' : '', crop.w < 0.999 || crop.h < 0.999 ? `cropped${shape !== 'free' ? ` ${shape}` : ''}` : ''].filter(Boolean).join(', ');
    setSaving(true);
    if (await run(() => api.replaceCharacterImage(character.id, blob, { fileName: 'adjusted.png', kind: 'adjusted', label: what.charAt(0).toUpperCase() + what.slice(1) }), 'Picture saved')) reset();
    setSaving(false);
  };

  return (
    <Card title="Picture" subtitle={cropping ? 'Drag on the picture to choose the area to keep; drag inside the box to move it.' : 'Crop, rotate or mirror it here, or change it with a prompt.'}>
      <div className="adjuster">
        <div className="adjuster__stage">
          {!bitmap && <img className="adjuster__fallback" src={url} alt={character.name} />}
          <div className="adjuster__frame" style={{ display: bitmap ? undefined : 'none' }}>
            <canvas ref={canvas} className={cropping ? 'is-cropping' : ''} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} />
            {cropping && (crop.w < 0.999 || crop.h < 0.999) && (
              <div className="adjuster__crop" style={{ left: `${crop.x * 100}%`, top: `${crop.y * 100}%`, width: `${crop.w * 100}%`, height: `${crop.h * 100}%` }} />
            )}
          </div>
          {disabled && <div className="adjuster__busy"><Spinner /> Changing with AI…</div>}
        </div>
        <div className="adjuster__tools">
          <button className="btn btn--sm" disabled={disabled} onClick={() => turn(-90)} title="Rotate left">↺ 90°</button>
          <button className="btn btn--sm" disabled={disabled} onClick={() => turn(90)} title="Rotate right">↻ 90°</button>
          <button className="btn btn--sm" disabled={disabled} onClick={() => setFlip((f) => !f)} title="Mirror left–right">⇋ Mirror</button>
          <span className="adjuster__sep" />
          <span className="muted small">Crop</span>
          <Segmented<CropShape>
            value={cropping ? shape : ('' as CropShape)}
            onChange={pickShape}
            options={[
              { value: 'free', label: 'Free' },
              { value: '9:16', label: '9:16', hint: 'Vertical video' },
              { value: '3:4', label: '3:4' },
              { value: '1:1', label: '1:1' },
              { value: '16:9', label: '16:9', hint: 'Horizontal video' },
            ]}
          />
          <span className="adjuster__grow" />
          {changed && <button className="btn btn--sm btn--ghost" onClick={reset}>Reset</button>}
          <button className="btn btn--sm btn--primary" disabled={!changed || saving || disabled} onClick={() => void save()}>
            {Icon.check} {saving ? 'Saving…' : 'Save as new picture'}
          </button>
        </div>
      </div>
    </Card>
  );
}

// ── Earlier pictures ─────────────────────────────────────────────────────

function VersionList({ character, disabled }: { character: CharacterSnapshot; disabled: boolean }) {
  const versions = [...(character.versions ?? [])].reverse();
  if (versions.length < 2) return null;
  const current = character.imageVersion ?? 1;
  return (
    <Card title={`Pictures · ${versions.length}`} subtitle="The last 10 are kept (the original always). New videos use the picture marked “In use”.">
      <ul className="versions versions--grid">
        {versions.map((v) => (
          <li key={v.version} className={`version ${v.version === current ? 'is-current' : ''}`}>
            <div className="version__thumb version__thumb--tall">
              <img src={api.characterVersionImageUrl(character.id, v.version)} alt="" loading="lazy" />
            </div>
            <div className="version__body">
              <strong>#{v.version} · {KIND_LABEL[v.kind]}</strong>
              <span className="muted small ellipsis" title={v.label}>{v.label}</span>
              <span className="muted small">{timeAgo(v.createdAt)} · {v.width}×{v.height}</span>
            </div>
            <div className="version__actions">
              {v.version === current ? (
                <span className="badge badge--ok">In use</span>
              ) : (
                <>
                  <button className="btn btn--sm" disabled={disabled} title={disabled ? 'Wait for the AI change to finish' : undefined} onClick={() => void run(() => api.useCharacterVersion(character.id, v.version))}>
                    Use this
                  </button>
                  {v.kind !== 'original' && (
                    <button className="icon-btn" title="Delete this picture" onClick={() => confirm(`Delete picture #${v.version}? This cannot be undone.`) && void run(() => api.deleteCharacterVersion(character.id, v.version))}>
                      {Icon.trash}
                    </button>
                  )}
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
