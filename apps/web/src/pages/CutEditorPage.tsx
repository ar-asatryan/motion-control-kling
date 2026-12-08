import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { CutSource, CutText } from '@vmc/core';
import { api } from '../api/ApiClient';
import { EmptyState, Icon, Spinner } from '../components/ui';
import { ClipInspector, MusicInspector, ProjectInspector, TextInspector } from '../editor/Inspector';
import {
  CUT_LIMITS,
  clamp,
  clipDuration,
  cutFrameSize,
  drawText,
  formatTime,
  initialProject,
  newClip,
  newId,
  newMusic,
  newText,
  probeMedia,
  sourceKey,
  sourceUrl,
  splitAt,
  svgMatrix,
  textImage,
  type MediaInfo,
  type Project,
} from '../editor/model';
import { Timeline, type Selection } from '../editor/Timeline';
import { usePlayer } from '../editor/usePlayer';
import { Drafts } from '../state/drafts';
import { store, useAppStore } from '../state/AppStore';
import { href, navigate, type CutTool } from '../state/router';

interface History {
  past: Project[];
  present: Project;
  future: Project[];
  merge?: string;
  mergeAt?: number;
}

interface Session {
  history: History;
  /** Files added from the computer, by the key their sources use (kept for this app session). */
  uploads: Map<string, File>;
}

const STORAGE_KEY = (id: string) => `vmc.cut.${id}`;

/** The last timeline for this job: this app session's, else the one saved on disk (without files from the computer). */
function restore(id: string, fallback: () => Project): { session: Session; dropped: number } {
  const live = Drafts.get<Session>(`cut:${id}`);
  if (live) return { session: live, dropped: 0 };
  let present = fallback();
  let dropped = 0;
  try {
    const raw = localStorage.getItem(STORAGE_KEY(id));
    if (raw) {
      const saved = JSON.parse(raw) as Project;
      const clips = saved.clips.filter((c) => c.source.kind !== 'upload');
      dropped = saved.clips.length - clips.length + (saved.music?.source.kind === 'upload' ? 1 : 0);
      if (clips.length) present = { ...saved, clips, music: saved.music?.source.kind === 'upload' ? null : saved.music };
    }
  } catch {
    // A damaged draft just means starting from the job's video.
  }
  return { session: { history: { past: [], present, future: [] }, uploads: new Map() }, dropped };
}

export function CutEditorPage({ id, tool }: { id: string; tool?: CutTool }) {
  const job = useAppStore((s) => s.jobs.find((j) => j.id === id));
  const loaded = useAppStore((s) => s.loaded);
  if (!job) {
    return <div className="page">{loaded ? <EmptyState icon={Icon.jobs} title="Job not found" /> : <Spinner />}</div>;
  }
  if (job.status !== 'succeeded') {
    return (
      <div className="page">
        <EmptyState icon={Icon.film} title="Not ready to edit">
          The video editor opens once the job has finished. <a href={href({ name: 'job', id })}>Back to the job</a>
        </EmptyState>
      </div>
    );
  }
  return <Editor id={id} tool={tool} />;
}

function Editor({ id, tool }: { id: string; tool?: CutTool }) {
  const job = useAppStore((s) => s.jobs.find((j) => j.id === id))!;
  const jobs = useAppStore((s) => s.jobs);
  const [{ session, dropped }] = useState(() => restore(id, () => initialProject(job)));
  const [history, setHistory] = useState<History>(session.history);
  const uploads = session.uploads;
  const project = history.present;
  const objectUrls = useRef(new Map<string, string>()).current;
  const [media, setMedia] = useState(new Map<string, MediaInfo>());
  const [selection, setSelection] = useState<Selection>(null);
  const [pxPerSec, setPxPerSec] = useState(() => clamp(900 / Math.max(1, project.clips.reduce((s, c) => s + clipDuration(c), 0)), 12, 160));
  const [exporting, setExporting] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const musicInput = useRef<HTMLInputElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const [flash, setFlash] = useState<'music' | 'import'>();

  useEffect(() => {
    if (dropped) store.toast('info', `${dropped} file${dropped === 1 ? '' : 's'} added from your computer ${dropped === 1 ? 'was' : 'were'} left out of the restored timeline; add ${dropped === 1 ? 'it' : 'them'} again.`);
  }, [dropped]);

  // Keep the work: in memory for this app session (with files), on disk without them.
  useEffect(() => {
    Drafts.set(`cut:${id}`, { history, uploads } satisfies Session);
    const t = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY(id), JSON.stringify(history.present));
      } catch {
        // Storage full or unavailable: the in-memory draft still works.
      }
    }, 400);
    return () => clearTimeout(t);
  }, [history, id, uploads]);

  useEffect(() => () => objectUrls.forEach((u) => URL.revokeObjectURL(u)), [objectUrls]);

  const commit = useCallback((next: Project, merge?: string) => {
    setHistory((h) => {
      const now = Date.now();
      if (merge && h.merge === merge && now - (h.mergeAt ?? 0) < 2_000) return { ...h, present: next, mergeAt: now };
      return { past: [...h.past.slice(-99), h.present], present: next, future: [], merge, mergeAt: now };
    });
  }, []);
  const undo = useCallback(() => setHistory((h) => (h.past.length ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1]!, future: [h.present, ...h.future] } : h)), []);
  const redo = useCallback(() => setHistory((h) => (h.future.length ? { past: [...h.past, h.present], present: h.future[0]!, future: h.future.slice(1) } : h)), []);

  const urlOf = useCallback((source: CutSource) => sourceUrl(source, uploads, objectUrls), [uploads, objectUrls]);

  // Learn every source's length, size and a thumbnail.
  useEffect(() => {
    const sources: Array<{ source: CutSource; kind: 'video' | 'audio'; name: string }> = project.clips.map((c) => ({ source: c.source, kind: 'video', name: nameOf(c.source) }));
    if (project.music) sources.push({ source: project.music.source, kind: 'audio', name: project.music.name });
    for (const { source, kind, name } of sources) {
      const key = sourceKey(source);
      if (media.has(key)) continue;
      const url = urlOf(source);
      if (!url) continue;
      setMedia((m) => new Map(m).set(key, { url, name, duration: 0, width: 0, height: 0 }));
      void probeMedia(url, name, kind).then((info) => setMedia((m) => new Map(m).set(key, info)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.clips, project.music]);

  function nameOf(source: CutSource): string {
    if (source.kind === 'upload') return uploads.get(source.key)?.name ?? 'File';
    const j = jobs.find((x) => x.id === source.jobId);
    if (source.kind === 'stored') return j?.input.cut?.files[source.index]?.name.replace(/\.[^.]+$/, '') ?? 'Saved clip';
    return j ? `${j.input.title}${source.asset === 'source' ? ' (input)' : ''}` : 'Video';
  }

  const player = usePlayer(project, urlOf);
  const { time, total, current, seek, pause, toggle } = player;

  const first = media.get(sourceKey(project.clips[0]!.source));
  const frame = cutFrameSize(project, first?.width ? first : { width: 9, height: 16 });

  const selectedClip = selection?.kind === 'clip' ? project.clips.find((c) => c.id === selection.id) : undefined;
  const selectedText = selection?.kind === 'text' ? project.texts.find((t) => t.id === selection.id) : undefined;

  // ── actions
  const addClip = useCallback(
    (source: CutSource, duration: number) => {
      if (project.clips.length >= CUT_LIMITS.maxClips) return store.toast('error', `A timeline holds at most ${CUT_LIMITS.maxClips} clips`);
      const clip = newClip(source, duration);
      commit({ ...project, clips: [...project.clips, clip] });
      setSelection({ kind: 'clip', id: clip.id });
    },
    [commit, project],
  );

  const split = useCallback(() => {
    const next = splitAt(project, time);
    if (!next) return store.toast('info', 'Move the playhead inside a clip to split it');
    commit(next);
  }, [commit, project, time]);

  const removeSelected = useCallback(() => {
    if (!selection) return;
    if (selection.kind === 'clip') {
      if (project.clips.length === 1) return store.toast('info', 'The timeline needs at least one clip');
      commit({ ...project, clips: project.clips.filter((c) => c.id !== selection.id) });
    } else if (selection.kind === 'text') commit({ ...project, texts: project.texts.filter((t) => t.id !== selection.id) });
    else commit({ ...project, music: null });
    setSelection(null);
  }, [commit, project, selection]);

  const duplicate = useCallback(() => {
    if (selection?.kind === 'clip') {
      const i = project.clips.findIndex((c) => c.id === selection.id);
      if (i < 0) return;
      const copy = { ...structuredClone(project.clips[i]!), id: newId('c') };
      const clips = [...project.clips];
      clips.splice(i + 1, 0, copy);
      commit({ ...project, clips });
      setSelection({ kind: 'clip', id: copy.id });
    } else if (selection?.kind === 'text') {
      const t = project.texts.find((x) => x.id === selection.id);
      if (!t) return;
      const copy: CutText = { ...t, id: newId('t'), y: clamp(t.y - 0.1, 0.05, 0.95) };
      commit({ ...project, texts: [...project.texts, copy] });
      setSelection({ kind: 'text', id: copy.id });
    }
  }, [commit, project, selection]);

  const addText = () => {
    if (project.texts.length >= CUT_LIMITS.maxTexts) return store.toast('error', `At most ${CUT_LIMITS.maxTexts} texts`);
    const t = newText(Math.min(time, Math.max(0, total - 0.5)), total);
    commit({ ...project, texts: [...project.texts, t] });
    setSelection({ kind: 'text', id: t.id });
  };

  // Opened from a tool tile: get that tool ready, once.
  const opened = useRef(false);
  useEffect(() => {
    if (!tool || opened.current) return;
    opened.current = true;
    window.history.replaceState(null, '', href({ name: 'cut', id }));
    const clip = current?.clip ?? project.clips[0]!;
    const section: Partial<Record<CutTool, string>> = { speed: 'Speed', filters: 'Filters', adjust: 'Adjust', fade: 'Fade' };
    if (tool === 'text') return addText();
    if (tool === 'music') {
      setFlash('music');
      store.toast('info', 'Click “Add music” and choose a song or any audio file');
      return;
    }
    if (tool === 'frame') {
      setSelection(null);
      store.toast('info', 'Pick the frame shape and framing on the right; zoom and mirror are on each clip');
      return;
    }
    setSelection({ kind: 'clip', id: clip.id });
    if (tool === 'trim') store.toast('info', 'Drag a clip’s edges to trim it, press S to split at the playhead, drag clips to reorder');
    const heading = section[tool];
    if (heading) {
      requestAnimationFrame(() => {
        const panel = inspector.current;
        const h = [...(panel?.querySelectorAll('h5') ?? [])].find((e) => e.textContent === heading);
        // Scroll only the panel, so the editor itself stays in place.
        if (panel && h) panel.scrollTo({ top: panel.scrollTop + h.getBoundingClientRect().top - panel.getBoundingClientRect().top - 8, behavior: 'smooth' });
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool]);

  const importFiles = (files: FileList | null, as: 'clip' | 'music') => {
    for (const file of Array.from(files ?? [])) {
      const key = newId('u');
      uploads.set(key, file);
      const source: CutSource = { kind: 'upload', key };
      if (as === 'music') {
        commit({ ...project, music: newMusic(source, file.name.replace(/\.[^.]+$/, '')) });
        setSelection({ kind: 'music' });
        return;
      }
      const url = urlOf(source)!;
      void probeMedia(url, file.name, 'video').then((info) => {
        setMedia((m) => new Map(m).set(sourceKey(source), info));
        if (info.error || !info.duration) return store.toast('error', `“${file.name}”: ${info.error ?? 'no video found'}`);
        setHistory((h) => {
          const clip = newClip(source, info.duration);
          return { past: [...h.past.slice(-99), h.present], present: { ...h.present, clips: [...h.present.clips, clip] }, future: [] };
        });
      });
    }
  };

  // ── keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select, [contenteditable]')) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.code === 'Space') {
        e.preventDefault();
        toggle();
      } else if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        duplicate();
      } else if (!mod && e.key.toLowerCase() === 's') split();
      else if (e.key === 'Delete' || e.key === 'Backspace') removeSelected();
      else if (e.key === 'ArrowLeft') seek(time - (e.shiftKey ? 1 : 1 / 30));
      else if (e.key === 'ArrowRight') seek(time + (e.shiftKey ? 1 : 1 / 30));
      else if (e.key === 'Escape') setSelection(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [duplicate, redo, removeSelected, seek, split, time, toggle, undo]);

  // ── export
  const exportCut = async () => {
    pause();
    const broken = project.clips.find((c) => media.get(sourceKey(c.source))?.error);
    if (broken) return store.toast('error', `A clip can’t be played (${media.get(sourceKey(broken.source))?.name}); remove it first`);
    if (!first?.width) return store.toast('error', 'The first clip is still loading');
    if (total > CUT_LIMITS.maxDurationSec) return store.toast('error', `The timeline is longer than ${CUT_LIMITS.maxDurationSec / 60} minutes`);
    setExporting(0);
    try {
      const size = cutFrameSize(project, first);
      const texts = new Map<string, Blob>();
      for (const t of project.texts) texts.set(t.id, await textImage(t, size.width, size.height));
      const used = new Map<string, File>();
      for (const s of [...project.clips.map((c) => c.source), ...(project.music ? [project.music.source] : [])]) {
        if (s.kind === 'upload' && uploads.has(s.key)) used.set(s.key, uploads.get(s.key)!);
      }
      const created = await api.createCut(id, project, used, texts, (f) => setExporting(f));
      store.upsert('jobs', created);
      store.toast('success', 'Exporting your edit; it appears in Jobs as a new video');
      navigate({ name: 'job', id: created.id });
    } catch (error) {
      store.toast('error', (error as Error).message);
    } finally {
      setExporting(null);
    }
  };

  const library = useMemo(() => jobs.filter((j) => j.status === 'succeeded' && j.artifacts.outputInfo).sort((a, b) => b.createdAt - a.createdAt), [jobs]);

  return (
    <div className="cut">
      <header className="cut__bar">
        <a className="btn btn--ghost btn--sm" href={href({ name: 'job', id })}>{Icon.back} Back</a>
        <div className="cut__title">
          <strong className="ellipsis">{job.input.title}</strong>
          <span className="muted small">Video editor · {formatTime(total, true)} · {frame.width}×{frame.height}</span>
        </div>
        <div className="row">
          <button className="btn btn--sm btn--ghost" onClick={undo} disabled={!history.past.length} title="Undo (⌘Z)">↶ Undo</button>
          <button className="btn btn--sm btn--ghost" onClick={redo} disabled={!history.future.length} title="Redo (⇧⌘Z)">↷ Redo</button>
          <button
            className="btn btn--sm btn--ghost"
            title="Start over from the job's video"
            onClick={() => {
              if (!confirm('Discard this timeline and start again from the job’s video?')) return;
              commit(initialProject(job));
              setSelection(null);
            }}
          >
            Reset
          </button>
          <button className="btn btn--primary" onClick={() => void exportCut()} disabled={exporting !== null}>
            {exporting !== null ? `Exporting… ${Math.round(exporting * 100)}%` : <>{Icon.download} Export</>}
          </button>
        </div>
      </header>

      <div className="cut__main">
        <aside className="cut__bin">
          <div className="cut__tools">
            <button className="btn btn--sm" onClick={() => fileInput.current?.click()}>{Icon.upload} Import video</button>
            <button className="btn btn--sm" onClick={addText}>T&nbsp; Add text</button>
            <button className={`btn btn--sm ${flash === 'music' ? 'is-flash' : ''}`} onClick={() => (setFlash(undefined), musicInput.current?.click())}>♪ Add music</button>
            <input ref={fileInput} type="file" accept="video/*" multiple hidden onChange={(e) => (importFiles(e.target.files, 'clip'), (e.target.value = ''))} />
            <input ref={musicInput} type="file" accept="audio/*,video/*" hidden onChange={(e) => (importFiles(e.target.files, 'music'), (e.target.value = ''))} />
          </div>
          <h5>Your videos</h5>
          <ul className="cut__library">
            {library.map((j) => (
              <li key={j.id}>
                <button className="cut__media" onClick={() => addClip({ kind: 'job', jobId: j.id, asset: 'output' }, j.artifacts.outputInfo!.durationSec)} title="Add to the end of the timeline">
                  <span className="cut__media-thumb">{j.artifacts.posterPath && <img src={api.jobMediaUrl(j.id, 'poster', j.updatedAt)} alt="" loading="lazy" />}</span>
                  <span className="cut__media-body">
                    <span className="ellipsis small">{j.input.title}</span>
                    <span className="muted small">{formatTime(j.artifacts.outputInfo!.durationSec)}{j.id === id ? ' · this video' : ''}</span>
                  </span>
                  <span className="cut__media-add">+</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        <Preview player={player} project={project} frame={frame} selection={selection} onSelect={setSelection} onChange={commit} urlOf={urlOf} />

        <aside className="cut__inspector" ref={inspector}>
          {selectedClip ? (
            <ClipInspector
              clip={selectedClip}
              info={media.get(sourceKey(selectedClip.source))}
              project={project}
              onChange={commit}
              actions={{
                split,
                duplicate,
                remove: removeSelected,
                lookToAll: () => commit({ ...project, clips: project.clips.map((c) => ({ ...c, adjust: { ...selectedClip.adjust }, filter: selectedClip.filter })) }),
              }}
            />
          ) : selectedText ? (
            <TextInspector key={selectedText.id} text={selectedText} project={project} total={total} onChange={commit} onRemove={removeSelected} />
          ) : selection?.kind === 'music' && project.music ? (
            <MusicInspector music={project.music} info={media.get(sourceKey(project.music.source))} project={project} onChange={commit} />
          ) : (
            <ProjectInspector project={project} onChange={commit} />
          )}
        </aside>
      </div>

      <div className="cut__controls">
        <button className="btn btn--sm cut__play" onClick={toggle} title="Play / pause (Space)">{player.playing ? '❚❚' : '▶'}</button>
        <span className="cut__time">
          {formatTime(time, true)} <span className="muted">/ {formatTime(total, true)}</span>
        </span>
        <button className="btn btn--sm btn--ghost" onClick={split} title="Split the clip at the playhead (S)">✂ Split</button>
        <button className="btn btn--sm btn--ghost" onClick={removeSelected} disabled={!selection} title="Delete the selection (⌫)">{Icon.trash} Delete</button>
        <span className="muted small cut__hint">{current ? `Clip ${current.index + 1} of ${project.clips.length}` : ''} · drag clips to reorder, their edges to trim</span>
        <label className="cut__zoom" title="Timeline zoom">
          <span className="muted small">Zoom</span>
          <input type="range" min={8} max={240} value={pxPerSec} onChange={(e) => setPxPerSec(Number(e.target.value))} />
        </label>
      </div>

      <Timeline
        project={project}
        placed={player.placed}
        total={total}
        time={time}
        playing={player.playing}
        media={media}
        musicInfo={project.music ? media.get(sourceKey(project.music.source)) : undefined}
        selection={selection}
        pxPerSec={pxPerSec}
        onSelect={setSelection}
        onSeek={seek}
        onChange={commit}
      />
    </div>
  );
}

/** The frame as it will be exported: framing, zoom, mirror, colour, fades and the texts on top. */
function Preview({
  player,
  project,
  frame,
  selection,
  onSelect,
  onChange,
  urlOf,
}: {
  urlOf: (source: CutSource) => string | undefined;
  player: ReturnType<typeof usePlayer>;
  project: Project;
  frame: { width: number; height: number };
  selection: Selection;
  onSelect: (s: Selection) => void;
  onChange: (next: Project, merge?: string) => void;
}) {
  const { videoRef, audioRef, current, time, fade } = player;
  const canvas = useRef<HTMLCanvasElement>(null);
  const boxes = useRef(new Map<string, { x: number; y: number; w: number; h: number }>());
  const clip = current?.clip;
  const visible = project.texts.filter((t) => time >= t.start && time < t.end);

  // Draw the texts at the canvas's real pixel size, the same way the export draws them.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const rect = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(rect.width * dpr));
    c.height = Math.max(1, Math.round(rect.height * dpr));
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    boxes.current.clear();
    for (const t of visible) {
      const box = drawText(ctx, t, c.width, c.height);
      boxes.current.set(t.id, { x: box.x / c.width, y: box.y / c.height, w: box.w / c.width, h: box.h / c.height });
      if (selection?.kind === 'text' && selection.id === t.id) {
        ctx.save();
        ctx.setLineDash([6 * dpr, 4 * dpr]);
        ctx.strokeStyle = '#a48bff';
        ctx.lineWidth = 2 * dpr;
        ctx.strokeRect(box.x, box.y, box.w, box.h);
        ctx.restore();
      }
    }
  });

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - rect.left) / rect.width;
    const py = (e.clientY - rect.top) / rect.height;
    const hit = [...visible].reverse().find((t) => {
      const b = boxes.current.get(t.id);
      return b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
    });
    if (!hit) {
      player.toggle();
      return;
    }
    onSelect({ kind: 'text', id: hit.id });
    const start = { x: hit.x, y: hit.y };
    const key = `move-text:${hit.id}:${Date.now()}`;
    const move = (ev: PointerEvent) => {
      const x = clamp(start.x + (ev.clientX - e.clientX) / rect.width, 0.02, 0.98);
      const y = clamp(start.y + (ev.clientY - e.clientY) / rect.height, 0.02, 0.98);
      onChange({ ...project, texts: project.texts.map((t) => (t.id === hit.id ? { ...t, x, y } : t)) }, key);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const transform = clip ? `scale(${clip.zoom * (clip.flipH ? -1 : 1)}, ${clip.zoom * (clip.flipV ? -1 : 1)})` : undefined;

  return (
    <section className="cut__preview">
      <div className="cut__stage" style={{ aspectRatio: `${frame.width} / ${frame.height}`, background: project.background }}>
        <video ref={videoRef} playsInline preload="auto" style={{ objectFit: project.fit === 'fill' ? 'cover' : 'contain', transform, filter: 'url(#cut-preview-color)' }} />
        <div className="cut__fade" style={{ opacity: 1 - fade }} />
        <canvas ref={canvas} className="cut__texts" onPointerDown={onPointerDown} />
        <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden>
          <filter id="cut-preview-color" colorInterpolationFilters="sRGB">
            <feColorMatrix type="matrix" values={clip ? svgMatrix(clip) : '1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 1 0'} />
          </filter>
        </svg>
      </div>
      <audio ref={audioRef} src={project.music ? urlOf(project.music.source) : undefined} preload="auto" hidden />
    </section>
  );
}
