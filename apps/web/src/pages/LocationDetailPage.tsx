import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CameraPose, LightingPreset, LocationLighting, LocationSnapshot, LocationView } from '@vmc/core';
import { api } from '../api/ApiClient';
import { Card, EmptyState, Field, Icon, ProgressBar, Segmented, Spinner } from '../components/ui';
import {
  KEEP_SUGGESTIONS,
  LIGHTING_PRESETS,
  PRESET_ORDER,
  SOURCE_LABEL,
  VIEW_ASPECTS,
  describeLighting,
  isViewStale,
  lightingKey,
  viewStaleness,
  orderedViews,
  type ViewAspect,
} from '../locations';
import { store, useAppStore } from '../state/AppStore';
import { Drafts, useDraft } from '../state/drafts';
import { href, navigate } from '../state/router';
import { JobRow } from './JobsPage';
import { LocationScene } from '../three/LocationScene';
import { ModelEditor } from '../three/ModelEditor';
import { LocationEditCard, ModelEditBar, VersionsCard } from './LocationEditing';

/**
 * Viewers with unsaved model edits, kept alive while the user visits other
 * pages so the edits (and their undo history) are still there on return.
 */
const liveEdits = new Map<string, { scene: LocationScene; editor: ModelEditor; version: number }>();

const ASPECT_ORDER: ViewAspect[] = ['16:9', '9:16', '1:1', '4:3', '3:4'];

/** Aspect of the newest finished video, so views match what the user usually makes. */
function useDefaultAspect(): ViewAspect {
  const jobs = useAppStore((s) => s.jobs);
  return useMemo(() => {
    const info = jobs.find((j) => j.status === 'succeeded' && j.artifacts.outputInfo)?.artifacts.outputInfo;
    if (!info) return '16:9';
    const ratio = info.width / info.height;
    return ASPECT_ORDER.reduce((best, a) => (Math.abs(Math.log(VIEW_ASPECTS[a] / ratio)) < Math.abs(Math.log(VIEW_ASPECTS[best] / ratio)) ? a : best));
  }, [jobs]);
}

function closestAspect(ratio: number): ViewAspect {
  return ASPECT_ORDER.reduce((best, a) => (Math.abs(Math.log(VIEW_ASPECTS[a] / ratio)) < Math.abs(Math.log(VIEW_ASPECTS[best] / ratio)) ? a : best));
}

export function LocationDetailPage({ id }: { id: string }) {
  const location = useAppStore((s) => s.locations.find((l) => l.id === id));
  const loaded = useAppStore((s) => s.loaded);

  if (!location) {
    return (
      <div className="page">
        {loaded ? (
          <EmptyState icon={Icon.cube} title="Location not found">
            <a className="btn" href="#/locations">Back to 3D Locations</a>
          </EmptyState>
        ) : (
          <Spinner />
        )}
      </div>
    );
  }
  return <LocationDetail key={location.id} location={location} />;
}

function LocationDetail({ location }: { location: LocationSnapshot }) {
  const rename = async () => {
    const name = prompt('Rename location', location.name)?.trim();
    if (!name || name === location.name) return;
    try {
      store.upsert('locations', await api.updateLocation(location.id, { name }));
    } catch (e) {
      store.toast('error', (e as Error).message);
    }
  };

  const remove = async () => {
    if (!confirm(`Delete “${location.name}”? Videos already made with it keep their copies of its views.`)) return;
    try {
      await api.deleteLocation(location.id);
      store.remove('locations', location.id);
      navigate({ name: 'locations' });
    } catch (e) {
      store.toast('error', (e as Error).message);
    }
  };

  const cost = location.generation?.cost;
  return (
    <div className="page page--wide">
      <header className="page__header">
        <div>
          <a className="back-link" href="#/locations">{Icon.back} 3D Locations</a>
          <h1 className="location-title">
            {location.name}
            <button className="icon-btn" title="Rename" onClick={() => void rename()}>✎</button>
          </h1>
          <p className="muted small">
            {SOURCE_LABEL[location.source]}
            {location.generation ? ` · ${location.generation.model}` : ''}
            {cost ? ` · ${cost} Meshy credits` : ''}
          </p>
        </div>
        <div className="page__actions">
          {location.status === 'ready' && (
            <button className="btn" disabled={!location.views.length} title={location.views.length ? undefined : 'Capture a view first'} onClick={() => {
              store.pendingLocationId = location.id;
              navigate({ name: 'studio' });
            }}>
              {Icon.studio} Use in Studio
            </button>
          )}
          <button className="btn btn--danger" onClick={() => void remove()}>{Icon.trash} Delete</button>
        </div>
      </header>

      {location.status === 'generating' && <Building location={location} />}
      {location.status === 'failed' && (
        <div className="form-errors" role="alert">
          <p>Meshy could not build this location: {location.error?.message ?? 'unknown error'}</p>
          <p className="muted small">No credits are charged for failed Meshy tasks. Delete it and try again, perhaps with a simpler description.</p>
        </div>
      )}
      {location.status === 'ready' && <Workspace location={location} />}
    </div>
  );
}

function Building({ location }: { location: LocationSnapshot }) {
  const g = location.generation;
  const stage = g?.kind === 'text-to-3d' ? (g.taskId ? 'Painting textures' : 'Building the geometry') : 'Building the model from your photos';
  return (
    <Card title="Meshy is building this location" subtitle="You can leave this page; it keeps going and survives a restart.">
      <div className="building">
        <ProgressBar value={location.progress} />
        <p className="muted small">
          {stage} · {location.progress}% · usually 2–5 minutes
        </p>
        {location.description && <p className="building__prompt">“{location.description}”</p>}
      </div>
    </Card>
  );
}

/** Viewer + lighting + consistency + views for a ready location. */
function Workspace({ location }: { location: LocationSnapshot }) {
  const host = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<LocationScene | undefined>(undefined);
  const [modelState, setModelState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [modelError, setModelError] = useState<string>();
  const defaultAspect = useDefaultAspect();
  // Where the user left the camera, frame and work on this location is kept while they visit other pages.
  const memory = `location:${location.id}:`;
  const [aspect, setAspect] = useDraft<ViewAspect>(`${memory}aspect`, () => (location.views[0] ? closestAspect(location.views[0].width / location.views[0].height) : defaultAspect));
  const [guide, setGuide] = useState({ width: 1, height: 1 });
  const [fov, setFov] = useState(50);
  const [lighting, setLighting] = useState<LocationLighting>(location.lighting);
  const [busy, setBusy] = useState<string>();
  const [editor, setEditor] = useState<ModelEditor>();
  const [, setEditorTick] = useState(0);
  /** The model version the viewer shows. */
  const loadedVersion = useRef(0);
  const autoCaptured = useRef(false);
  const aspectRef = useRef(aspect);
  aspectRef.current = aspect;
  const lightingRef = useRef(lighting);
  lightingRef.current = lighting;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Remote lighting changes (another window) win unless the user is mid-edit.
  const savedKey = lightingKey(location.lighting);
  const pendingSave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!pendingSave.current) setLighting(location.lighting);
  }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Create the 3D scene once (or take back the one with unsaved edits).
  useEffect(() => {
    if (!host.current) return;
    const kept = liveEdits.get(location.id);
    if (kept) {
      liveEdits.delete(location.id);
      const { scene, editor: ed } = kept;
      scene.attach(host.current);
      sceneRef.current = scene;
      loadedVersion.current = kept.version;
      scene.onCameraChange = () => setFov(Math.round(scene.fov));
      const updateGuide = () => setGuide(scene.guide(VIEW_ASPECTS[aspectRef.current]));
      const observer = new ResizeObserver(updateGuide);
      observer.observe(host.current);
      ed.onChange = () => setEditorTick((n) => n + 1);
      setEditor(ed);
      setModelState('ready');
      setFov(Math.round(scene.fov));
      updateGuide();
      return () => {
        observer.disconnect();
        leave(scene);
      };
    }
    const scene = new LocationScene(host.current);
    sceneRef.current = scene;
    scene.setLighting(location.lighting);
    scene.onCameraChange = () => setFov(Math.round(scene.fov));
    const updateGuide = () => setGuide(scene.guide(VIEW_ASPECTS[aspectRef.current]));
    const observer = new ResizeObserver(updateGuide);
    observer.observe(host.current);
    const version = location.modelVersion ?? 1;
    scene
      .load(api.locationModelUrl(location))
      .then(() => {
        loadedVersion.current = version;
        setModelState('ready');
        updateGuide();
        const saved = Drafts.get<CameraPose>(`${memory}camera`);
        const first = orderedViews(location)[0];
        if (saved) scene.setPose(saved, VIEW_ASPECTS[aspectRef.current]);
        else if (first) scene.setPose(first.camera, first.width / first.height);
        setFov(Math.round(scene.fov));
      })
      .catch((e: Error) => {
        setModelState('error');
        setModelError(e.message);
      });
    return () => {
      observer.disconnect();
      leave(scene);
    };
  }, [location.id]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Leaving the page: keep a viewer with unsaved edits alive, otherwise free it. */
  const editorRef = useRef(editor);
  editorRef.current = editor;
  function leave(scene: LocationScene) {
    if (scene.loaded) Drafts.set(`${memory}camera`, scene.getPose(VIEW_ASPECTS[aspectRef.current]));
    const ed = editorRef.current;
    if (ed?.hasChanges) {
      ed.onChange = undefined;
      scene.canvas.remove();
      liveEdits.set(location.id, { scene, editor: ed, version: loadedVersion.current });
    } else {
      ed?.dispose();
      scene.dispose();
    }
    sceneRef.current = undefined;
  }

  // A new model version (saved edit, Meshy retexture/rebuild, or going back to an older one): show it.
  const currentVersion = location.modelVersion ?? 1;
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || modelState !== 'ready' || loadedVersion.current === currentVersion) return;
    if (editorRef.current?.hasChanges) return; // don't throw away unsaved edits; they save as a newer version
    const pose = scene.getPose(scene.aspect);
    setModelState('loading');
    scene
      .load(api.locationModelUrl(location), { keepCamera: true })
      .then(() => {
        loadedVersion.current = currentVersion;
        scene.setPose(pose, scene.aspect);
        setModelState('ready');
      })
      .catch((e: Error) => {
        setModelState('error');
        setModelError(e.message);
      });
  }, [currentVersion, modelState]); // eslint-disable-line react-hooks/exhaustive-deps

  const startEditing = () => {
    const scene = sceneRef.current;
    if (!scene || editor) return;
    const ed = new ModelEditor(scene);
    ed.onChange = () => setEditorTick((n) => n + 1);
    setEditor(ed);
  };

  const stopEditing = () => {
    if (editor?.hasChanges && !confirm('Discard the changes you have not saved?')) return;
    const discard = editor?.hasChanges;
    editor?.dispose();
    setEditor(undefined);
    if (discard && sceneRef.current) {
      // Reload the saved model to drop the unsaved changes.
      const scene = sceneRef.current;
      const pose = scene.getPose(scene.aspect);
      setModelState('loading');
      void scene.load(api.locationModelUrl(location), { keepCamera: true }).then(() => {
        loadedVersion.current = location.modelVersion ?? 1;
        scene.setPose(pose, scene.aspect);
        setModelState('ready');
      });
    }
  };

  const saveEdits = () =>
    run('Saving the edited model…', async () => {
      if (!editor) return;
      const label = editor.summary();
      const blob = await editor.export();
      const updated = await api.saveLocationModel(location.id, blob, label, (f) => mounted.current && setBusy(`Saving the edited model… ${Math.round(f * 100)}%`));
      // The viewer already shows exactly this model.
      loadedVersion.current = updated.modelVersion ?? 1;
      editor.markSaved();
      editor.dispose();
      setEditor(undefined);
      store.upsert('locations', updated);
      store.toast('success', `Saved as version ${updated.modelVersion}. Updating the views…`);
    });

  useEffect(() => {
    if (sceneRef.current) setGuide(sceneRef.current.guide(VIEW_ASPECTS[aspect]));
  }, [aspect]);

  useEffect(() => sceneRef.current?.setLighting(lighting), [lighting]);

  const changeLighting = (next: LocationLighting) => {
    setLighting(next);
    clearTimeout(pendingSave.current);
    pendingSave.current = setTimeout(() => {
      pendingSave.current = undefined;
      api.updateLocation(location.id, { lighting: next }).then((l) => store.upsert('locations', l)).catch((e: Error) => store.toast('error', e.message));
    }, 450);
  };
  // Leaving the page mid-change still saves the light the user set.
  useEffect(
    () => () => {
      if (!pendingSave.current) return;
      clearTimeout(pendingSave.current);
      pendingSave.current = undefined;
      api.updateLocation(location.id, { lighting: lightingRef.current }).then((l) => store.upsert('locations', l)).catch((e: Error) => store.toast('error', e.message));
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const capture = useCallback(
    async (opts: { name?: string; pose?: CameraPose; aspect?: number; replace?: string } = {}) => {
      const scene = sceneRef.current;
      if (!scene) return;
      const ratio = opts.aspect ?? VIEW_ASPECTS[aspectRef.current];
      const shot = await scene.capture(ratio, opts.pose);
      const updated = await api.saveLocationView(location.id, shot.blob, { name: opts.name, camera: shot.pose, lightingKey: lightingKey(lighting), modelVersion: loadedVersion.current || undefined }, opts.replace);
      store.upsert('locations', updated);
      return updated;
    },
    [location.id, lighting],
  );

  const run = async (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await work();
    } catch (e) {
      // Work cut short by leaving the page is picked up again on return, not reported as an error.
      if (mounted.current) store.toast('error', (e as Error).message);
    } finally {
      if (mounted.current) setBusy(undefined);
    }
  };

  const resumeKey = `${memory}resume-standard`;
  const captureStandard = (onlyMissing = false) =>
    run('Capturing standard views…', async () => {
      const scene = sceneRef.current!;
      const ratio = VIEW_ASPECTS[aspectRef.current];
      const taken = new Set(location.views.map((v) => v.name));
      const poses = scene.standardPoses(ratio).filter((p) => !onlyMissing || !taken.has(p.name));
      Drafts.set(resumeKey, true);
      for (const { name, pose } of poses) {
        if (sceneRef.current !== scene) return; // left the page: resume next time
        await capture({ name, pose, aspect: ratio });
      }
      Drafts.set(resumeKey, false);
      if (poses.length && mounted.current) store.toast('success', `Captured ${poses.length} standard view${poses.length === 1 ? '' : 's'}`);
    });

  // A fresh location gets standard views right away, so it is usable without any setup;
  // if the user left while they were being captured, the missing ones are added on return.
  useEffect(() => {
    if (modelState !== 'ready' || autoCaptured.current) return;
    if (location.views.length && !Drafts.get(resumeKey)) return;
    autoCaptured.current = true;
    void captureStandard(true);
  }, [modelState]); // eslint-disable-line react-hooks/exhaustive-deps

  const stale = location.views.filter((v) => isViewStale({ ...location, lighting }, v));

  // Views of an older model version are re-rendered from the new one automatically (same cameras), once per version.
  const autoRerendered = useRef(0);
  useEffect(() => {
    if (modelState !== 'ready' || editor || busy || loadedVersion.current !== currentVersion || autoRerendered.current === currentVersion) return;
    const old = location.views.filter((v) => viewStaleness({ ...location, lighting }, v) === 'model');
    if (!old.length) return;
    autoRerendered.current = currentVersion;
    void run(`Updating ${old.length} view${old.length === 1 ? '' : 's'} to model version ${currentVersion}…`, async () => {
      for (const v of old) {
        if (!mounted.current) return;
        await capture({ pose: v.camera, aspect: v.width / v.height, replace: v.id });
      }
      if (mounted.current) store.toast('success', 'Views now show the current model');
    });
  }, [modelState, currentVersion, editor, busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const rerender = () =>
    run(`Re-rendering ${stale.length} view${stale.length === 1 ? '' : 's'}…`, async () => {
      for (const v of stale) await capture({ pose: v.camera, aspect: v.width / v.height, replace: v.id });
      store.toast('success', 'Views updated to the new lighting');
    });

  const goTo = (view: LocationView) => {
    const ratio = view.width / view.height;
    setAspect(closestAspect(ratio));
    sceneRef.current?.setPose(view.camera, ratio);
  };

  return (
    <div className="location-layout">
      <div className="location-main">
        <div className={`viewer ${editor ? 'viewer--editing' : ''}`} aria-busy={modelState === 'loading'}>
          <div ref={host} className="viewer__canvas" />
          {modelState === 'ready' && !editor && (
            <div className="viewer__guide" style={{ width: `${guide.width * 100}%`, height: `${guide.height * 100}%` }}>
              <span>{aspect}</span>
            </div>
          )}
          {modelState === 'loading' && <div className="viewer__overlay"><Spinner /> Loading the 3D model…</div>}
          {modelState === 'error' && <div className="viewer__overlay viewer__overlay--bad">Could not load the model: {modelError}</div>}
          <p className="viewer__help">
            {editor
              ? editor.tool === 'box'
                ? 'Drag the arrows to move the box (or its handles to resize it) · drag elsewhere to orbit · scroll to move in and out'
                : 'Click to select · Alt/Option-click to deselect · right-drag to orbit · scroll to move in and out'
              : 'Drag to orbit · right-drag or two fingers to pan · scroll to move in and out'}
          </p>
          {editor && <span className="viewer__badge">Editing the model{editor.hasChanges ? ' · unsaved changes' : ''}</span>}
        </div>
        {editor ? (
          <ModelEditBar editor={editor} busy={Boolean(busy)} onSave={() => void saveEdits()} onClose={stopEditing} />
        ) : (
        <div className="viewer-toolbar">
          <Field label="Frame">
            <Segmented value={aspect} onChange={setAspect} options={ASPECT_ORDER.map((a) => ({ value: a, label: a }))} />
          </Field>
          <Field label={`Lens · ${fov}°`}>
            <input type="range" min={20} max={90} value={fov} onChange={(e) => {
              setFov(Number(e.target.value));
              sceneRef.current?.setFov(Number(e.target.value));
            }} />
          </Field>
          <div className="viewer-toolbar__actions">
            <button className="btn" disabled={modelState !== 'ready' || Boolean(busy)} onClick={() => {
              const pose = sceneRef.current?.standardPoses(VIEW_ASPECTS[aspect])[0];
              if (pose) sceneRef.current!.setPose(pose.pose, VIEW_ASPECTS[aspect]);
            }}>
              {Icon.retry} Reset camera
            </button>
            <button className="btn btn--primary" disabled={modelState !== 'ready' || Boolean(busy) || location.views.length >= 12} onClick={() => void run('Capturing…', () => capture())}>
              {Icon.camera} Capture view
            </button>
            <button className="btn" disabled={modelState !== 'ready' || Boolean(busy)} title="Erase parts of the model or turn it; saved as a new version" onClick={startEditing}>
              ✎ Edit model
            </button>
          </div>
        </div>
        )}
        {busy && <p className="muted small"><Spinner /> {busy}</p>}

        <Card
          title={`Views · ${location.views.length}`}
          subtitle="Stills rendered from the model. Videos get these as references, so they all show the same place. The ★ view is used first and is the scene for generated videos."
          actions={
            <>
              {stale.length > 0 && (
                <button className="btn btn--sm" disabled={Boolean(busy) || modelState !== 'ready'} onClick={() => void rerender()}>
                  {Icon.sun} Re-render {stale.length} {stale.some((v) => viewStaleness({ ...location, lighting }, v) === 'model') ? 'from the current model' : 'with the new light'}
                </button>
              )}
              <button className="btn btn--sm" disabled={Boolean(busy) || modelState !== 'ready' || location.views.length > 7} onClick={() => void captureStandard(false)}>
                Add standard views
              </button>
            </>
          }
        >
          {location.views.length ? (
            <div className="views">
              {orderedViews(location).map((v) => (
                <ViewTile key={v.id} location={location} view={v} stale={viewStaleness({ ...location, lighting }, v)} onOpen={() => goTo(v)} />
              ))}
            </div>
          ) : (
            <p className="muted">{modelState === 'ready' ? 'Capturing the first views…' : 'Views appear here once the model has loaded.'}</p>
          )}
        </Card>

        <VersionsCard location={location} busy={Boolean(busy) || Boolean(editor?.hasChanges)} />

        <LocationVideos location={location} />
      </div>

      <aside className="location-side">
        <LocationEditCard location={location} />
        <LightingCard lighting={lighting} onChange={changeLighting} />
        <ConsistencyCard location={location} />
        <UseCard location={location} />
      </aside>
    </div>
  );
}

function ViewTile({ location, view, stale, onOpen }: { location: LocationSnapshot; view: LocationView; stale?: 'model' | 'light'; onOpen: () => void }) {
  const primary = location.primaryViewId === view.id;
  const act = async (work: () => Promise<LocationSnapshot>) => {
    try {
      store.upsert('locations', await work());
    } catch (e) {
      store.toast('error', (e as Error).message);
    }
  };
  return (
    <figure className={`view ${primary ? 'is-primary' : ''}`}>
      <button type="button" className="view__image" title="Move the camera here" onClick={onOpen}>
        <img src={api.locationViewUrl(location.id, view)} alt={view.name} loading="lazy" style={{ aspectRatio: `${view.width} / ${view.height}` }} />
        {stale && <span className="view__badge">{stale === 'model' ? 'old model' : 'old light'}</span>}
      </button>
      <figcaption>
        <button type="button" className={`icon-btn ${primary ? 'is-on' : ''}`} title={primary ? 'Main view' : 'Make this the main view'} onClick={() => !primary && void act(() => api.updateLocationView(location.id, view.id, { primary: true }))}>
          {Icon.star}
        </button>
        <span className="view__name" title={view.name}>{view.name}</span>
        <button type="button" className="icon-btn" title="Rename" onClick={() => {
          const name = prompt('Rename view', view.name)?.trim();
          if (name && name !== view.name) void act(() => api.updateLocationView(location.id, view.id, { name }));
        }}>✎</button>
        <button type="button" className="icon-btn" title="Delete view" onClick={() => {
          if (confirm(`Delete the view “${view.name}”?`)) void act(() => api.deleteLocationView(location.id, view.id));
        }}>{Icon.trash}</button>
      </figcaption>
    </figure>
  );
}

function Slider({ label, value, min, max, step, format, onChange }: { label: string; value: number; min: number; max: number; step: number; format: (v: number) => string; onChange: (v: number) => void }) {
  return (
    <label className="slider">
      <span className="slider__label">{label}<span className="muted">{format(value)}</span></span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

function LightingCard({ lighting, onChange }: { lighting: LocationLighting; onChange: (l: LocationLighting) => void }) {
  const set = (patch: Partial<LocationLighting>) => onChange({ ...lighting, ...patch });
  const side = (a: number) => {
    const n = ((a % 360) + 540) % 360 - 180;
    return Math.abs(n) < 10 ? 'front' : Math.abs(n) > 170 ? 'behind' : `${Math.abs(n)}° ${n > 0 ? 'right' : 'left'}`;
  };
  return (
    <Card title="Lighting" subtitle="One light for every view and every video made in this place.">
      <div className="preset-grid" role="radiogroup" aria-label="Lighting preset">
        {PRESET_ORDER.map((p: LightingPreset) => (
          <button key={p} type="button" role="radio" aria-checked={lighting.preset === p} className={`preset ${lighting.preset === p ? 'is-active' : ''}`} onClick={() => onChange({ preset: p, ...LIGHTING_PRESETS[p].values })}>
            <span className="preset__swatch" style={{ background: `linear-gradient(135deg, #${LIGHTING_PRESETS[p].sky.toString(16).padStart(6, '0')}, #${LIGHTING_PRESETS[p].background.toString(16).padStart(6, '0')})` }} />
            {LIGHTING_PRESETS[p].label}
          </button>
        ))}
      </div>
      <div className="sliders">
        <Slider label="Light from" value={lighting.azimuth} min={-180} max={180} step={5} format={side} onChange={(azimuth) => set({ azimuth })} />
        <Slider label="Light height" value={lighting.elevation} min={0} max={90} step={1} format={(v) => `${v}°`} onChange={(elevation) => set({ elevation })} />
        <Slider label="Strength" value={lighting.intensity} min={0} max={3} step={0.05} format={(v) => v.toFixed(2)} onChange={(intensity) => set({ intensity })} />
        <Slider label="Colour" value={lighting.warmth} min={-1} max={1} step={0.05} format={(v) => (v > 0.1 ? 'warm' : v < -0.1 ? 'cool' : 'neutral')} onChange={(warmth) => set({ warmth })} />
        <Slider label="Exposure" value={lighting.exposure} min={0.3} max={2} step={0.05} format={(v) => v.toFixed(2)} onChange={(exposure) => set({ exposure })} />
      </div>
      <p className="prompt-preview"><span className="muted small">Prompts describe it as</span> {describeLighting(lighting)}.</p>
    </Card>
  );
}

function ConsistencyCard({ location }: { location: LocationSnapshot }) {
  const [description, setDescription] = useState(location.description);
  const [item, setItem] = useDraft(`location:${location.id}:keep-input`, '');
  useEffect(() => setDescription(location.description), [location.description]);

  // A description typed but not yet saved (no blur happened) is saved when the page closes.
  const latest = useRef({ description, saved: location.description });
  latest.current = { description, saved: location.description };
  useEffect(
    () => () => {
      const { description: d, saved } = latest.current;
      if (d.trim() !== saved) api.updateLocation(location.id, { description: d.trim() }).then((l) => store.upsert('locations', l)).catch(() => undefined);
    },
    [location.id],
  );

  const save = async (patch: { description?: string; keep?: string[] }) => {
    try {
      store.upsert('locations', await api.updateLocation(location.id, patch));
    } catch (e) {
      store.toast('error', (e as Error).message);
    }
  };
  const add = (value: string) => {
    const v = value.trim().slice(0, 80);
    if (!v || location.keep.includes(v)) return;
    void save({ keep: [...location.keep, v] });
    setItem('');
  };

  return (
    <Card title="Keep the same" subtitle="Named in every prompt, so video models don’t change them between shots.">
      <Field label="What is this place?">
        <textarea rows={3} value={description} maxLength={1000} onChange={(e) => setDescription(e.target.value)} onBlur={() => description.trim() !== location.description && void save({ description: description.trim() })} placeholder="A small grocery shop with stone walls and wooden shelves" />
      </Field>
      <div className="field">
        <span className="field__label">Must not change</span>
        <div className="chips">
          {location.keep.map((k) => (
            <span key={k} className="chip">
              {k}
              <button type="button" aria-label={`Remove ${k}`} onClick={() => void save({ keep: location.keep.filter((x) => x !== k) })}>×</button>
            </span>
          ))}
          <input className="chips__input" value={item} placeholder={location.keep.length ? 'Add…' : 'e.g. stone walls'} onChange={(e) => setItem(e.target.value)} onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              add(item);
            }
          }} onBlur={() => item.trim() && add(item)} />
        </div>
        <div className="creator__ideas">
          {KEEP_SUGGESTIONS.filter((s) => !location.keep.includes(s)).slice(0, 6).map((s) => (
            <button key={s} type="button" className="chip-btn" onClick={() => add(s)}>+ {s}</button>
          ))}
        </div>
      </div>
    </Card>
  );
}

function UseCard({ location }: { location: LocationSnapshot }) {
  const jobs = useAppStore((s) => s.jobs);
  const finished = useMemo(() => jobs.filter((j) => j.status === 'succeeded' && j.artifacts.outputPath), [jobs]);
  const [jobId, setJobId] = useState('');
  return (
    <Card title="Use this location">
      <div className="use-location">
        <Field label="Move a finished video here" hint="Opens the video’s edit panel with this location selected.">
          <div className="inline-form">
            <select value={jobId} onChange={(e) => setJobId(e.target.value)} disabled={!finished.length}>
              <option value="">{finished.length ? 'Choose a video…' : 'No finished videos yet'}</option>
              {finished.map((j) => <option key={j.id} value={j.id}>{j.input.title}</option>)}
            </select>
            <button className="btn" disabled={!jobId || !location.views.length} onClick={() => {
              store.pendingLocationId = location.id;
              navigate({ name: 'location-job', locationId: location.id, jobId });
            }}>Open</button>
          </div>
        </Field>
        <p className="muted small">
          Or make a new video set here: Studio → Background → <strong>3D location</strong>. Meshy places your character into the ★ view, and Kling animates it.
        </p>
      </div>
    </Card>
  );
}

/** Videos made in this location (edits moved here and videos generated here), newest first, opening inside this section. */
function LocationVideos({ location }: { location: LocationSnapshot }) {
  const jobs = useAppStore((s) => s.jobs);
  const videos = useMemo(() => jobs.filter((j) => j.input.location?.locationId === location.id), [jobs, location.id]);
  const running = videos.filter((j) => !['succeeded', 'failed', 'cancelled'].includes(j.status)).length;
  return (
    <Card
      title={`Videos in this location · ${videos.length}`}
      subtitle={running ? `${running} running. They keep going while you work elsewhere; open one to follow it or edit the result.` : 'Open one to watch it, edit it again or download it. They stay in this section.'}
    >
      {videos.length ? (
        <div className="job-list">
          {videos.map((j) => (
            <JobRow key={j.id} job={j} to={href({ name: 'location-job', locationId: location.id, jobId: j.id })} />
          ))}
        </div>
      ) : (
        <p className="muted">None yet. Use “Move a finished video here”, or Studio → Background → 3D location.</p>
      )}
    </Card>
  );
}
