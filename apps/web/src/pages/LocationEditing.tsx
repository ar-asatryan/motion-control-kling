import { useEffect, useRef, useState } from 'react';
import type { LocationModelVersion, LocationSnapshot, Meshy3DModel } from '@vmc/core';
import { api } from '../api/ApiClient';
import { GptWriter } from '../components/GptWriter';
import { Card, Field, Icon, ProgressBar, Segmented } from '../components/ui';
import { timeAgo } from '../format';
import { useDraft } from '../state/drafts';
import { store, useAppStore } from '../state/AppStore';
import type { EditTool, ModelEditor } from '../three/ModelEditor';
import { MAX_PROMPT, MODEL_ORDER, NOT_A_PLACE } from './LocationsPage';

const STYLE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const RETEXTURE_MAX = 800;

const TOOL_HINT: Record<EditTool, string> = {
  piece: 'Click a part to select everything connected to it — a person, a chair, a vase. Works best on models built from separate parts.',
  brush: 'Paint over what you want to remove. Use it where parts touch, e.g. a person sitting on a chair.',
  box: 'Move and resize the red box around something, then select what is inside it.',
};

/** Tools shown under the viewer while the model is being edited. */
export function ModelEditBar({ editor, busy, onSave, onClose }: { editor: ModelEditor; busy: boolean; onSave: () => void; onClose: () => void }) {
  const [boxMode, setBoxMode] = useState<'translate' | 'scale'>('translate');
  const [brush, setBrush] = useState(editor.brushSize);
  const selected = editor.selectedTriangles;

  // Delete erases, Cmd/Ctrl+Z undoes, Escape clears the selection.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && editor.selectedTriangles) {
        e.preventDefault();
        editor.eraseSelection();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        editor.undo();
      } else if (e.key === 'Escape') editor.clearSelection();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor]);

  return (
    <div className="edit-bar">
      <div className="edit-bar__row">
        <Field label="Select">
          <Segmented<EditTool>
            value={editor.tool}
            onChange={(t) => editor.setTool(t)}
            options={[
              { value: 'piece', label: 'Click a part' },
              { value: 'brush', label: 'Brush' },
              { value: 'box', label: 'Box' },
            ]}
          />
        </Field>
        {editor.tool === 'brush' && (
          <Field label={`Brush size · ${Math.round(brush * 100)}%`}>
            <input type="range" min={0.5} max={12} step={0.5} value={brush * 100} onChange={(e) => {
              const v = Number(e.target.value) / 100;
              setBrush(v);
              editor.brushSize = v;
            }} />
          </Field>
        )}
        {editor.tool === 'box' && (
          <>
            <Field label="Box">
              <Segmented
                value={boxMode}
                onChange={(m) => {
                  setBoxMode(m);
                  editor.setBoxMode(m);
                }}
                options={[
                  { value: 'translate', label: 'Move' },
                  { value: 'scale', label: 'Resize' },
                ]}
              />
            </Field>
            <div className="edit-bar__buttons">
              <button className="btn btn--sm" onClick={() => editor.resetBox()}>Reset box</button>
              <button className="btn btn--sm" onClick={() => editor.selectInBox()}>Select inside box</button>
            </div>
          </>
        )}
        <div className="edit-bar__buttons">
          <span className="muted small">Turn</span>
          <button className="btn btn--sm" title="Turn left 90°" onClick={() => editor.turn(-90)}>↺ 90°</button>
          <button className="btn btn--sm" title="Turn left 15°" onClick={() => editor.turn(-15)}>↺ 15°</button>
          <button className="btn btn--sm" title="Turn right 15°" onClick={() => editor.turn(15)}>↻ 15°</button>
          <button className="btn btn--sm" title="Turn right 90°" onClick={() => editor.turn(90)}>↻ 90°</button>
        </div>
      </div>
      <p className="muted small">{TOOL_HINT[editor.tool]}</p>
      <div className="edit-bar__row edit-bar__row--actions">
        <span className={selected ? 'edit-bar__count' : 'muted small'}>{selected ? `${selected.toLocaleString()} triangles selected` : 'Nothing selected'}</span>
        <button className="btn btn--sm" disabled={!selected} onClick={() => editor.clearSelection()}>Clear selection</button>
        <button className="btn btn--sm btn--danger" disabled={!selected} onClick={() => editor.eraseSelection()}>{Icon.trash} Erase selected</button>
        <button className="btn btn--sm" disabled={!editor.canUndo} title="Cmd/Ctrl+Z" onClick={() => editor.undo()}>{Icon.retry} Undo</button>
        <span className="edit-bar__spacer" />
        <button className="btn" disabled={busy} onClick={onClose}>{editor.hasChanges ? 'Discard' : 'Done'}</button>
        <button className="btn btn--primary" disabled={busy || !editor.hasChanges} title={editor.hasChanges ? editor.summary() : 'Make a change first'} onClick={onSave}>
          {Icon.check} Save as new version
        </button>
      </div>
    </div>
  );
}

/** Changes made by Meshy (credits): a new look on the same shape, or a rebuild from a new description. */
export function LocationEditCard({ location }: { location: LocationSnapshot }) {
  const edit = location.edit;
  if (edit && !edit.error) return <EditProgress location={location} />;
  return (
    <Card title="Change with Meshy" subtitle="Each change becomes a new version of the model; earlier versions stay available.">
      {edit?.error && (
        <div className="form-errors" role="alert">
          <p>Meshy could not {edit.kind === 'retexture' ? 'retexture' : 'rebuild'} the place: {edit.error.message}</p>
          <p className="muted small">Failed Meshy tasks are not charged.</p>
          <button className="btn btn--sm" onClick={() => void act(() => api.cancelLocationEdit(location.id))}>Dismiss</button>
        </div>
      )}
      <MeshyEditForm location={location} />
    </Card>
  );
}

async function act(work: () => Promise<LocationSnapshot>): Promise<boolean> {
  try {
    store.upsert('locations', await work());
    return true;
  } catch (e) {
    store.toast('error', (e as Error).message);
    return false;
  }
}

function EditProgress({ location }: { location: LocationSnapshot }) {
  const edit = location.edit!;
  const stage =
    edit.kind === 'retexture' ? 'Painting new materials' : edit.taskId ? 'Painting textures' : 'Building the new geometry';
  return (
    <Card title={edit.kind === 'retexture' ? 'Meshy is giving the place a new look' : 'Meshy is rebuilding the place'} subtitle="You can keep working and leave this page. The location stays usable; the result arrives as a new version.">
      <div className="building">
        <ProgressBar value={edit.progress} />
        <p className="muted small">{stage} · {edit.progress}% · usually 1–4 minutes</p>
        {edit.prompt && <p className="building__prompt">“{edit.prompt}”</p>}
        <button className="btn btn--sm" onClick={() => {
          if (confirm('Stop this change? Credits Meshy has already used are not refunded.')) void act(() => api.cancelLocationEdit(location.id));
        }}>{Icon.stop} Cancel</button>
      </div>
    </Card>
  );
}

function MeshyEditForm({ location }: { location: LocationSnapshot }) {
  const costs = useAppStore((s) => s.locationCosts);
  const retextureCost = useAppStore((s) => s.retextureCost) ?? 10;
  const meshyReady = useAppStore((s) => s.settings?.meshy.apiKey.isSet ?? false);
  const key = `location:${location.id}:meshy-edit:`;
  const [mode, setMode] = useDraft<'look' | 'rebuild'>(`${key}mode`, 'look');
  const [look, setLook] = useDraft(`${key}look`, '', { persist: true });
  const [style, setStyle] = useDraft<{ file: File; url: string } | undefined>(`${key}style`, undefined);
  const [rebuild, setRebuild] = useDraft(`${key}rebuild`, () => location.description.slice(0, MAX_PROMPT), { persist: true });
  const [model, setModel] = useDraft<Meshy3DModel>(`${key}model`, location.generation?.model ?? 'meshy-7.1');
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const notAPlace = mode === 'rebuild' ? rebuild.match(NOT_A_PLACE)?.[0] : undefined;
  const rebuildCost = costs?.[model]?.text;

  const pickStyle = (file?: File) => {
    if (!file) return;
    if (!STYLE_TYPES.includes(file.type)) return store.toast('error', 'Use a JPG, PNG or WebP picture.');
    if (style) URL.revokeObjectURL(style.url);
    setStyle({ file, url: URL.createObjectURL(file) });
  };

  const submit = async () => {
    setSending(true);
    try {
      if (mode === 'look') {
        if (look.trim().length < 3 && !style) return store.toast('error', 'Describe the new look, or add a style picture.');
        if (!confirm(`Retexture “${location.name}” with Meshy for ${retextureCost} credits?`)) return;
        if (await act(() => api.retextureLocation(location.id, look.trim(), style?.file))) {
          setLook('');
          if (style) URL.revokeObjectURL(style.url);
          setStyle(undefined);
        }
      } else {
        if (rebuild.trim().length < 3) return store.toast('error', 'Describe the place.');
        if (!confirm(`Rebuild “${location.name}” from this description with Meshy for ${rebuildCost ?? '?'} credits? The current model stays as a version.`)) return;
        await act(() => api.rebuildLocation(location.id, { prompt: rebuild.trim(), model }));
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="creator">
      <Segmented
        value={mode}
        onChange={setMode}
        options={[
          { value: 'look', label: 'New look' },
          { value: 'rebuild', label: 'Rebuild' },
        ]}
      />
      {mode === 'look' ? (
        <>
          <p className="muted small">Same shape and layout — only materials and colours change. Good for “stone walls instead of plaster”, a different floor, other colours.</p>
          <Field label="New look" hint={`${look.length}/${RETEXTURE_MAX}`}>
            <textarea rows={3} value={look} onChange={(e) => setLook(e.target.value.slice(0, RETEXTURE_MAX))} placeholder="rough grey stone walls, dark oak floor, shelves of colourful jars, warm brass lamps" />
          </Field>
          <GptWriter kind="location-restyle" value={look} onApply={(t) => setLook(t.slice(0, RETEXTURE_MAX))} maxLength={RETEXTURE_MAX} context={{ location: location.name, currentDescription: location.description }} />
          <div className="file-chip">
            {style ? <img className="file-chip__thumb" src={style.url} alt="" /> : Icon.upload}
            <div>{style ? style.file.name : <span className="muted">Style picture (optional): a photo whose look Meshy copies</span>}</div>
            {style && (
              <button type="button" className="btn btn--sm" onClick={() => {
                URL.revokeObjectURL(style.url);
                setStyle(undefined);
              }}>Remove</button>
            )}
            <button type="button" className="btn btn--sm" onClick={() => picker.current?.click()}>{style ? 'Change' : 'Choose'}</button>
            <input ref={picker} type="file" accept={STYLE_TYPES.join(',')} hidden onChange={(e) => {
              pickStyle(e.target.files?.[0]);
              e.target.value = '';
            }} />
          </div>
        </>
      ) : (
        <>
          <p className="muted small">Builds the place again from scratch, so shapes and layout will differ. Light, “Keep the same” and camera views stay; views re-render from the new model.</p>
          <Field label="What does the place look like?" hint={`${rebuild.length}/${MAX_PROMPT} · only the place, no people`}>
            <textarea rows={4} value={rebuild} onChange={(e) => setRebuild(e.target.value.slice(0, MAX_PROMPT))} />
          </Field>
          <GptWriter kind="location" value={rebuild} onApply={(t) => setRebuild(t.slice(0, MAX_PROMPT))} maxLength={MAX_PROMPT} context={{ name: location.name }} />
          {notAPlace && <p className="warn">“{notAPlace}” sounds like the video or its people; Meshy would build them into the location. Describe only the place.</p>}
          <Field label="Meshy model">
            <select value={model} onChange={(e) => setModel(e.target.value as Meshy3DModel)}>
              {MODEL_ORDER.map((m) => (
                <option key={m} value={m}>{costs?.[m] ? `${costs[m].label} · ${costs[m].text} credits` : m}</option>
              ))}
            </select>
          </Field>
        </>
      )}
      {!meshyReady && <p className="warn">Add a Meshy API key in Settings to change locations with Meshy.</p>}
      <button className="btn btn--primary" disabled={sending || !meshyReady} onClick={() => void submit()}>
        {mode === 'look' ? Icon.sun : Icon.cube} {mode === 'look' ? `Retexture · ${retextureCost} credits` : `Rebuild · ${rebuildCost ?? '?'} credits`}
      </button>
    </div>
  );
}

const KIND_LABEL: Record<LocationModelVersion['kind'], string> = { original: 'Original', edited: 'Edited', retextured: 'New look', rebuilt: 'Rebuilt' };

/** Every saved state of the model; go back to any of them. */
export function VersionsCard({ location, busy }: { location: LocationSnapshot; busy: boolean }) {
  const versions = [...(location.versions ?? [])].reverse();
  if (versions.length < 2) return null;
  const current = location.modelVersion ?? 1;
  return (
    <Card
      title={`Model versions · ${versions.length}`}
      subtitle="Switching versions re-renders the views from that model. Videos already made keep their own copies of the views."
    >
      <ul className="versions">
        {versions.map((v) => (
          <li key={v.version} className={`version ${v.version === current ? 'is-current' : ''}`}>
            <div className="version__thumb">
              {v.thumbnailPath ? <img src={api.locationVersionThumbnailUrl(location.id, v.version)} alt="" loading="lazy" /> : Icon.cube}
            </div>
            <div className="version__body">
              <strong>v{v.version} · {KIND_LABEL[v.kind]}</strong>
              <span className="muted small ellipsis" title={v.label}>{v.label}</span>
              <span className="muted small">{timeAgo(v.createdAt)}{v.cost ? ` · ${v.cost} Meshy credits` : ''}</span>
            </div>
            <div className="version__actions">
              {v.version === current ? (
                <span className="badge badge--ok">In use</span>
              ) : (
                <>
                  <button className="btn btn--sm" disabled={busy} title={busy ? 'Save or discard your model edits first' : undefined} onClick={() => void act(() => api.useLocationVersion(location.id, v.version))}>
                    Use this
                  </button>
                  {v.kind !== 'original' && (
                    <button className="icon-btn" title="Delete this version" onClick={() => {
                      if (confirm(`Delete version ${v.version}? This cannot be undone.`)) void act(() => api.deleteLocationVersion(location.id, v.version));
                    }}>{Icon.trash}</button>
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
