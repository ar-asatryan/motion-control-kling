import { useEffect, useMemo, useRef, useState } from 'react';
import type { EditKeep, EditModel, EditScope, JobSnapshot, OutputResolution } from '@vmc/core';
import { api } from '../api/ApiClient';
import { store, useAppStore } from '../state/AppStore';
import { navigateToJob } from '../state/router';
import { Drafts, useDraft } from '../state/drafts';
import type { ReusedChange } from './EditThread';
import { GptWriter } from './GptWriter';
import { LocationPicker } from './LocationPicker';
import { Card, Field, Icon, Segmented } from './ui';

/** Mirrors KlingEditModels in core (the web bundle only imports core's types). */
const MODELS: Record<EditModel, {
  label: string;
  note: string;
  segmentSec: number;
  resolutions: OutputResolution[];
  maxImages: number;
  unitsPerSec: Partial<Record<OutputResolution, number>>;
  pack: string;
}> = {
  'kling-3.0-omni': {
    label: 'Kling 3.0 Omni',
    note: 'Reliable edits; clips over 15 s run in parts',
    segmentSec: 15, resolutions: ['1080p', '720p'], maxImages: 4,
    unitsPerSec: { '720p': 0.9, '1080p': 1.2 }, pack: 'General pack',
  },
  'kling-4.0': {
    label: 'Kling 4.0',
    note: 'Newest, best quality; up to 30 s in one pass',
    segmentSec: 30, resolutions: ['1080p', '720p'], maxImages: 10,
    unitsPerSec: { '720p': 1.2, '1080p': 1.8 }, pack: 'Flagship pack',
  },
  'kling-4.0-flash': {
    label: 'Kling 4.0 Flash',
    note: 'Fastest and cheapest; 720p only',
    segmentSec: 20, resolutions: ['720p'], maxImages: 10,
    unitsPerSec: { '720p': 0.8 }, pack: 'Flagship pack',
  },
};
const MODEL_ORDER: EditModel[] = ['kling-3.0-omni', 'kling-4.0', 'kling-4.0-flash'];

const MAX_SECONDS = 30;
/** Kling's prompt limit minus the rebuild wrapper and the conversation so far (the server says if it still doesn't fit). */
const MAX_PROMPT = 1400;
/** With a 3D location, its description, lighting and keep list take part of the limit. */
const MAX_PROMPT_WITH_LOCATION = 700;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/** Ready-made edits: the prompt plus what may change. */
const IDEAS: Array<{ label: string; text: string; scope: EditScope }> = [
  { label: 'Night scene', text: 'Make it night time, lit by warm street lights and neon signs.', scope: 'anything' },
  { label: 'Change outfit', text: 'Change the character’s outfit to a black leather jacket and dark jeans.', scope: 'character' },
  { label: 'Outfit from image', text: 'Dress the character in the outfit shown in @image_1.', scope: 'character' },
  { label: 'New hairstyle', text: 'Give the character short, tidy dark hair.', scope: 'character' },
  { label: 'Background from image', text: 'Replace the background with the place shown in @image_1.', scope: 'background' },
  { label: 'Snow', text: 'Add gently falling snow and a light layer of snow on the ground.', scope: 'background' },
  { label: 'Film look', text: 'Give it a cinematic film look: warm colour grade, soft contrast, subtle grain.', scope: 'style' },
  { label: 'Fix the face', text: 'Make the character’s face sharp, natural and consistent in every frame, without changing who they are.', scope: 'character' },
];

const SCOPES: Array<{ value: EditScope; label: string; hint: string }> = [
  { value: 'anything', label: 'Whatever I describe', hint: 'Kling changes what the prompt asks and keeps what you tick below' },
  { value: 'character', label: 'Only the character', hint: 'Background, other people, camera and light stay the same' },
  { value: 'background', label: 'Only the background', hint: 'Every person stays exactly as they are' },
  { value: 'style', label: 'Only the look', hint: 'Colour, grade and mood; content and motion stay' },
];

const KEEP_LABEL: Record<EditKeep, string> = {
  motion: 'Motion & timing',
  identity: 'Character’s face & body',
  outfit: 'Character’s clothing',
  camera: 'Camera & framing',
  lighting: 'Lighting',
  background: 'Background',
  others: 'Other people',
};
const KEEP_ORDER: EditKeep[] = ['motion', 'identity', 'outfit', 'camera', 'lighting', 'background', 'others'];

/** What stays by default for each scope (the replacement's motion always does). */
const DEFAULT_KEEP: Record<EditScope, EditKeep[]> = {
  anything: ['motion', 'identity'],
  character: ['motion', 'identity', 'camera', 'lighting', 'background', 'others'],
  background: ['motion', 'identity', 'outfit', 'others'],
  style: ['motion', 'identity', 'outfit', 'camera'],
};

/** Keep items a scope changes on purpose, so they can't be ticked. */
const SCOPE_CHANGES: Record<EditScope, EditKeep[]> = { anything: [], character: [], background: ['background'], style: [] };

function fmt(sec: number): string {
  return `${sec.toFixed(1)} s`;
}

interface Attached {
  file: File;
  url: string;
}

/**
 * Changes a finished result with a prompt (Kling Omni video edit), with a
 * choice of model and optional reference images. The edit is a new job, so
 * the original result stays as it is and edits can be chained.
 */
export function EditVideoPanel({ job, reuse }: { job: JobSnapshot; reuse?: ReusedChange }) {
  // The draft is kept per video, so leaving the page (to check a location, say) loses nothing.
  const draft = `edit:${job.id}:`;
  // An edit can be redone from the video it edited, with this edit's settings as the starting point.
  const original = useAppStore((s) => (job.input.editOf ? s.jobs.find((j) => j.id === job.input.editOf!.jobId && j.status === 'succeeded') : undefined));
  const [from, setFrom] = useDraft<'this' | 'original'>(`${draft}from`, 'this');
  const base = from === 'original' && original ? original : job;
  const previous = job.input.editOptions;
  const [scope, setScope] = useDraft<EditScope>(`${draft}scope`, 'anything');
  const [keep, setKeep] = useDraft<EditKeep[]>(`${draft}keep`, DEFAULT_KEEP.anything);
  const [avoid, setAvoid] = useDraft(`${draft}avoid`, '');
  const [range, setRange] = useDraft<[number, number] | undefined>(`${draft}range`, undefined);
  const scrubber = useRef<HTMLVideoElement>(null);
  const [model, setModel] = useDraft<EditModel>(`${draft}model`, 'kling-3.0-omni');
  const [prompt, setPrompt] = useDraft(`${draft}prompt`, '', { persist: true });
  const [resolution, setResolution] = useDraft(`${draft}resolution`, job.input.resolution);
  const [audio, setAudio] = useDraft(`${draft}audio`, job.input.audio);
  const [attached, setAttached] = useDraft<Attached[]>(`${draft}attached`, []);
  const [dragging, setDragging] = useState(false);
  // A location picked on the 3D Locations page ("Move a finished video here") arrives preselected.
  const [locationId, setLocationId] = useDraft<string | undefined>(`${draft}location`, () => store.pendingLocationId);
  const [viewIds, setViewIds] = useDraft<string[]>(`${draft}views`, []);
  const [busy, setBusy] = useState<number>();
  const [error, setError] = useState<string>();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  const spec = MODELS[model];
  const effectiveResolution = spec.resolutions.includes(resolution) ? resolution : spec.resolutions[0]!;
  const fullSeconds = base.artifacts.outputInfo?.durationSec ?? 0;
  const total = Math.min(fullSeconds, MAX_SECONDS);
  const [rangeStart, rangeEnd] = range ?? [0, total];
  const partial = Boolean(range) && (rangeStart > 0.05 || rangeEnd < total - 0.05);
  const seconds = partial ? rangeEnd - rangeStart : total;
  // Always sent with a rebuild: the character picture, a frame of this version, and who to replace (one-person swaps).
  const swapsOne = base.input.rebuild ? base.input.rebuild.mode === 'replace' : !base.input.editOf && Boolean(base.input.target);
  const characterSlots = swapsOne ? 3 : 2;
  const parts = Math.max(1, Math.ceil(seconds / spec.segmentSec - 1e-6));
  const units = seconds * (spec.unitsPerSec[effectiveResolution] ?? 0);
  const tooShort = seconds > 0 && seconds < 3;
  const tooManyImages = attached.length + characterSlots > spec.maxImages;
  const location = useAppStore((s) => s.locations.find((l) => l.id === locationId && l.status === 'ready'));
  const usingLocation = Boolean(location && viewIds.length);
  const roomForViews = Math.max(0, spec.maxImages - attached.length - characterSlots);
  const maxPrompt = usingLocation ? MAX_PROMPT_WITH_LOCATION : MAX_PROMPT;

  useEffect(() => {
    if (!store.pendingLocationId) return;
    if (store.pendingLocationId !== locationId) {
      setLocationId(store.pendingLocationId);
      setViewIds([]);
    }
    store.pendingLocationId = undefined;
    document.getElementById('edit-video')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  // Preview URLs stay alive with the draft; they are released when an image is removed or the edit is sent.

  const addFiles = (files: Iterable<File>) => {
    const images = [...files].filter((f) => IMAGE_TYPES.includes(f.type));
    const rejected = [...files].length - images.length;
    if (rejected) store.toast('error', 'Only JPG, PNG and WebP images can be attached.');
    if (!images.length) return;
    setAttached((current) => {
      const room = MODELS[model].maxImages - current.length - characterSlots;
      if (images.length > room) store.toast('error', `${MODELS[model].label} takes up to ${MODELS[model].maxImages} images.`);
      return [...current, ...images.slice(0, Math.max(0, room)).map((file) => ({ file, url: URL.createObjectURL(file) }))];
    });
  };

  const remove = (index: number) => {
    setAttached((current) => {
      URL.revokeObjectURL(current[index]!.url);
      return current.filter((_, i) => i !== index);
    });
    // Later images move up one number; keep the prompt's @image_N references pointing at the same pictures.
    setPrompt((p) =>
      p.replace(/@image_(\d+)(?!\d)/g, (tag, n: string) => {
        const k = Number(n) - 1;
        return k === index ? '' : k > index ? `@image_${k}` : tag;
      }),
    );
  };

  const insertTag = (index: number) => {
    const tag = `@image_${index + 1}`;
    const el = textarea.current;
    const at = el ? el.selectionStart : prompt.length;
    const before = prompt.slice(0, at);
    const after = prompt.slice(el ? el.selectionEnd : prompt.length);
    const spaced = `${before && !/\s$/.test(before) ? ' ' : ''}${tag}${after && !/^\s/.test(after) ? ' ' : ''}`;
    setPrompt((before + spaced + after).slice(0, maxPrompt));
    requestAnimationFrame(() => {
      el?.focus();
      const caret = before.length + spaced.length;
      el?.setSelectionRange(caret, caret);
    });
  };

  // Tags in the prompt that point at no attachment.
  const danglingTags = useMemo(() => {
    const found = [...prompt.matchAll(/@image_(\d+)(?!\d)/g)].map((m) => Number(m[1]));
    const images = attached.length + characterSlots + (usingLocation ? viewIds.length : 0);
    return [...new Set(found.filter((n) => n < 1 || n > images))].map((n) => `@image_${n}`);
  }, [prompt, attached.length, characterSlots, usingLocation, viewIds.length]);

  const pickScope = (next: EditScope) => {
    setScope(next);
    setKeep(DEFAULT_KEEP[next]);
  };
  const toggleKeep = (k: EditKeep) => setKeep((current) => (current.includes(k) ? current.filter((x) => x !== k) : KEEP_ORDER.filter((x) => x === k || current.includes(x))));

  /** Start over from the video this edit changed, with this edit's prompt and options. */
  const useOriginal = (yes: boolean) => {
    setFrom(yes ? 'original' : 'this');
    setRange(undefined);
    if (yes && job.input.prompt && !prompt.trim()) setPrompt(job.input.prompt);
    if (yes && previous) {
      setScope(previous.scope);
      setKeep(previous.keep);
      setAvoid(previous.avoid ?? '');
      if (previous.range) setRange([previous.range.startSec, previous.range.endSec]);
    }
  };

  const setRangePart = (which: 0 | 1, value: number) => {
    const v = Math.round(Math.min(total, Math.max(0, value)) * 10) / 10;
    const next: [number, number] = which === 0 ? [Math.min(v, rangeEnd - 3), rangeEnd] : [rangeStart, Math.max(v, rangeStart + 3)];
    next[0] = Math.max(0, next[0]);
    next[1] = Math.min(total, next[1]);
    setRange(next);
    if (scrubber.current) scrubber.current.currentTime = next[which];
  };

  // "Ask again" in the conversation: that change, with its options, becomes the next message.
  useEffect(() => {
    if (!reuse) return;
    setFrom('this');
    setPrompt(reuse.prompt.slice(0, maxPrompt));
    if (reuse.options) {
      setScope(reuse.options.scope);
      setKeep(reuse.options.keep);
      setAvoid(reuse.options.avoid ?? '');
    }
    setRange(undefined);
    document.getElementById('edit-video')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    requestAnimationFrame(() => textarea.current?.focus());
  }, [reuse?.at]);

  // A complaint about the form goes away as soon as the user changes what it was about.
  useEffect(() => setError(undefined), [prompt, attached.length, locationId, viewIds.length, model, scope, keep.length, range, from]);

  const submit = async () => {
    if (!prompt.trim() && !usingLocation) {
      setError(location ? 'Pick at least one view of the location, or describe a change.' : 'Describe what to change, or pick a 3D location.');
      return;
    }
    if (prompt.length > maxPrompt) {
      setError(`With a 3D location the change can be up to ${maxPrompt} characters; shorten it by ${prompt.length - maxPrompt}.`);
      return;
    }
    if (danglingTags.length) {
      setError(`${danglingTags.join(', ')} ${danglingTags.length > 1 ? 'have' : 'has'} no attached image. Attach one or remove the tag.`);
      return;
    }
    setBusy(0);
    setError(undefined);
    try {
      const edit = await api.editJob(
        base.id,
        {
          prompt: prompt.trim(),
          model,
          resolution: effectiveResolution,
          audio,
          scope,
          keep,
          avoid: avoid.trim() || undefined,
          ...(partial ? { rangeStart, rangeEnd } : {}),
          attachments: attached.map((a) => a.file),
          ...(usingLocation ? { locationId: location!.id, locationViewIds: viewIds } : {}),
        },
        attached.length ? (f) => setBusy(f) : undefined,
      );
      store.upsert('jobs', edit);
      store.toast('success', 'Edit started');
      attached.forEach((a) => URL.revokeObjectURL(a.url));
      Drafts.clear(draft);
      navigateToJob(edit.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Card id="edit-video" title="Edit this video" subtitle="Describe a change, or move the video into one of your 3D locations. The edit is saved as a new job; this one stays as it is.">
      <div
        className={`edit-panel ${dragging ? 'is-dragging' : ''}`}
        onDragOver={(e) => {
          if (![...e.dataTransfer.types].includes('Files')) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          addFiles(e.dataTransfer.files);
        }}
      >
        <div className="edit-basis">
          <span className="badge badge--muted">Always</span>
          <span className="small">
            Rebuilt from the <strong>original input video</strong>, so every move comes from the real performer. Kling also gets your character (@image_{attached.length + 1}), a frame of {from === 'original' && original ? 'the version before this edit' : 'this version'} (@image_{attached.length + 2}) so earlier changes stay
            {swapsOne ? `, who to replace (@image_${attached.length + 3})` : ''}, and everything asked so far in this conversation.
          </span>
        </div>

        {original && (
          <div className="field">
            <span className="field__label">Build on</span>
            <Segmented<'this' | 'original'>
              value={from}
              onChange={(v) => useOriginal(v === 'original')}
              options={[
                { value: 'this', label: 'This version', hint: 'Keep this edit’s changes and add another' },
                { value: 'original', label: 'The version before this edit', hint: `Drop this edit and redo it from “${original.input.title}”, with its settings as a start` },
              ]}
            />
          </div>
        )}

        <div className="field">
          <span className="field__label">Model</span>
          <div className="model-cards" role="radiogroup" aria-label="Model">
            {MODEL_ORDER.map((id) => {
              const m = MODELS[id];
              const rate = m.unitsPerSec[m.resolutions.includes(resolution) ? resolution : m.resolutions[0]!];
              return (
                <button key={id} type="button" role="radio" aria-checked={model === id} className={`model-card ${model === id ? 'is-active' : ''}`} onClick={() => setModel(id)}>
                  <strong>{m.label}</strong>
                  <span className="muted small">{m.note}</span>
                  <span className="model-card__meta">
                    {rate} units/s · up to {m.maxImages} images · {m.pack}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <Field label={usingLocation ? 'Anything else to change? (optional)' : 'What should change?'} hint={`${prompt.length}/${maxPrompt} · one clear change works best; edit again to stack changes${attached.length ? ' · click an image’s tag to mention it' : ''}`}>
          <textarea
            ref={textarea}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value.slice(0, maxPrompt))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit();
            }}
            onPaste={(e) => {
              const files = [...e.clipboardData.files];
              if (files.length) {
                e.preventDefault();
                addFiles(files);
              }
            }}
            rows={3}
            placeholder={usingLocation ? `Leave empty to just move the video into ${location!.name}` : attached.length ? 'Dress the character in the outfit from @image_1' : 'Make it rain and add reflections on the street'}
          />
        </Field>
        <GptWriter
          kind="video-edit"
          value={prompt}
          onApply={(t) => setPrompt(t.slice(0, maxPrompt))}
          maxLength={maxPrompt}
          context={{
            scope,
            keepUnchanged: keep.map((k) => KEEP_LABEL[k]),
            attachedImages: attached.length,
            movingIntoLocation: usingLocation ? location!.name : undefined,
          }}
        />

        <div className="attachments">
          {attached.map((a, i) => (
            <figure key={a.url} className="attachment">
              <img src={a.url} alt={a.file.name} />
              <button type="button" className="attachment__tag" title="Mention this image in the prompt" onClick={() => insertTag(i)}>
                @image_{i + 1}
              </button>
              <button type="button" className="attachment__remove" aria-label={`Remove ${a.file.name}`} onClick={() => remove(i)}>
                ×
              </button>
            </figure>
          ))}
          {attached.length + characterSlots < spec.maxImages && (
            <button type="button" className="attachment attachment--add" onClick={() => picker.current?.click()}>
              <span aria-hidden>+</span>
              <span className="small">Attach image</span>
            </button>
          )}
          <input
            ref={picker}
            type="file"
            accept={IMAGE_TYPES.join(',')}
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <span className="muted small attachments__hint">
            {attached.length
              ? `${attached.length}/${spec.maxImages - characterSlots} · e.g. an outfit, a place, a style or an object to add`
              : `Optional: up to ${spec.maxImages - characterSlots} reference images for the change (outfit, place, style, object). Drop or paste them here.`}
          </span>
        </div>

        <div className="edit-controls">
          <div className="field">
            <span className="field__label">What can change</span>
            <div className="scope-cards" role="radiogroup" aria-label="What can change">
              {SCOPES.map((o) => (
                <button key={o.value} type="button" role="radio" aria-checked={scope === o.value} className={`scope-card ${scope === o.value ? 'is-active' : ''}`} onClick={() => pickScope(o.value)}>
                  <strong>{o.label}</strong>
                  <span className="muted small">{o.hint}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <span className="field__label">Keep exactly as it is</span>
            <div className="keep-chips">
              {KEEP_ORDER.filter((k) => !SCOPE_CHANGES[scope].includes(k)).map((k) => (
                <label key={k} className={`keep-chip ${keep.includes(k) ? 'is-on' : ''}`}>
                  <input type="checkbox" checked={keep.includes(k)} onChange={() => toggleKeep(k)} />
                  {KEEP_LABEL[k]}
                </label>
              ))}
            </div>
            {!keep.includes('motion') && <p className="warn small">Without “Motion & timing”, Kling may change how the character moves; the motion transfer is what this video is about.</p>}
          </div>

          <Field label="Avoid (optional)" hint="Things that must not appear, e.g. “extra people, text, blur, distorted hands”">
            <input value={avoid} maxLength={300} onChange={(e) => setAvoid(e.target.value)} placeholder="extra people, text, distorted hands" />
          </Field>

          {total >= 3 && (
            <div className="field">
              <span className="field__label">
                Which part to edit <span className="muted">· {partial ? `${fmt(rangeStart)} – ${fmt(rangeEnd)} (${fmt(seconds)}); the rest stays untouched` : `the whole video (${fmt(total)})`}</span>
              </span>
              <div className="range-edit">
                <video ref={scrubber} src={api.jobMediaUrl(base.id, 'output')} muted playsInline preload="metadata" controls />
                <div className="range-edit__bar">
                  <div className="range-edit__fill" style={{ left: `${(rangeStart / total) * 100}%`, width: `${((rangeEnd - rangeStart) / total) * 100}%` }} />
                  <input type="range" min={0} max={total} step={0.1} value={rangeStart} aria-label="Start" onChange={(e) => setRangePart(0, Number(e.target.value))} />
                  <input type="range" min={0} max={total} step={0.1} value={rangeEnd} aria-label="End" onChange={(e) => setRangePart(1, Number(e.target.value))} />
                </div>
                <div className="row">
                  <button type="button" className="btn btn--sm" onClick={() => setRangePart(0, scrubber.current?.currentTime ?? 0)}>Start here</button>
                  <button type="button" className="btn btn--sm" onClick={() => setRangePart(1, scrubber.current?.currentTime ?? total)}>End here</button>
                  {partial && <button type="button" className="btn btn--sm btn--ghost" onClick={() => setRange(undefined)}>Whole video</button>}
                  <span className="muted small">At least 3 s. Only this part goes to Kling, so it costs less.</span>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="field">
          <span className="field__label">3D location <span className="muted">· optional</span></span>
          <LocationPicker
            allowNone
            multiple
            locationId={locationId}
            onLocationChange={setLocationId}
            viewIds={viewIds}
            onViewIdsChange={setViewIds}
            maxViews={roomForViews}
            tagOffset={attached.length + characterSlots}
          />
          {location && roomForViews === 0 && <p className="warn">{spec.label} has no room left for location views; remove an attached image or pick Kling 4.0 (up to 10 images).</p>}
          {usingLocation && parts > 1 && (
            <p className="muted small">
              {spec.label} edits this video in {parts} parts. Every part gets the same location views and description, but{' '}
              {model === 'kling-3.0-omni' ? 'Kling 4.0 edits up to 30 s in one pass, which keeps the location most consistent.' : 'a single pass would keep it even more consistent.'}
            </p>
          )}
        </div>

        <div className="creator__ideas">
          <span className="muted">Ideas</span>
          {IDEAS.map((idea) => (
            <button key={idea.label} type="button" className="chip-btn" onClick={() => { setPrompt(idea.text); pickScope(idea.scope); }}>
              {idea.label}
            </button>
          ))}
        </div>

        <div className="edit-panel__row">
          <Field label="Resolution" hint={spec.resolutions.length === 1 ? `${spec.label} renders ${spec.resolutions[0]} only` : undefined}>
            <Segmented
              value={effectiveResolution}
              onChange={setResolution}
              options={spec.resolutions.map((r) => ({ value: r, label: r }))}
            />
          </Field>
          <Field label="Audio">
            <Segmented value={audio} onChange={setAudio} options={[{ value: 'original', label: 'Keep' }, { value: 'off', label: 'Mute' }]} />
          </Field>
          <div className="edit-panel__go">
            {seconds > 0 && (
              <span className="muted small">
                ≈ {units.toFixed(1)} units ({spec.pack}) · {seconds.toFixed(1)} s{parts > 1 ? ` in ${parts} parts` : ''}
                {partial ? ' of the video' : fullSeconds > MAX_SECONDS ? ` (first ${MAX_SECONDS} s)` : ''}
              </span>
            )}
            <button className="btn btn--primary" disabled={busy !== undefined || tooShort || tooManyImages} onClick={() => void submit()}>
              {usingLocation ? Icon.cube : Icon.sparkle}{' '}
              {busy !== undefined ? (attached.length ? `Uploading ${Math.round(busy * 100)}%…` : 'Starting…') : usingLocation && !prompt.trim() ? `Move to ${location!.name}` : 'Apply edit'}
            </button>
          </div>
        </div>
        {tooShort && <p className="warn">Kling edits videos of at least 3 s; this one is {seconds.toFixed(1)} s.</p>}
        {tooManyImages && <p className="warn">{spec.label} takes up to {spec.maxImages} images and {characterSlots} are always used (character, this version{swapsOne ? ', who to replace' : ''}); remove {attached.length + characterSlots - spec.maxImages}.</p>}
        {error && (
          <div className="form-errors" role="alert">
            <p>{error}</p>
          </div>
        )}
      </div>
    </Card>
  );
}
