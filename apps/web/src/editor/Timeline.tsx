import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { CutText } from '@vmc/core';
import { CUT_LIMITS, clamp, formatTime, sourceKey, type MediaInfo, type Placed, type Project } from './model';

export type Selection = { kind: 'clip'; id: string } | { kind: 'text'; id: string } | { kind: 'music' } | null;

interface Props {
  project: Project;
  placed: Placed[];
  total: number;
  time: number;
  playing: boolean;
  media: Map<string, MediaInfo>;
  musicInfo?: MediaInfo;
  selection: Selection;
  pxPerSec: number;
  onSelect: (s: Selection) => void;
  onSeek: (t: number) => void;
  /** `merge`: the same drag keeps changing one undo step. */
  onChange: (next: Project, merge?: string) => void;
}

const HEAD = 84;

/** Follows the pointer until it is released; `move` gets the distance in pixels. */
function drag(e: ReactPointerEvent, move: (dx: number, ev: PointerEvent) => void, end?: (moved: boolean, ev: PointerEvent) => void) {
  e.preventDefault();
  e.stopPropagation();
  const x0 = e.clientX;
  let moved = false;
  const onMove = (ev: PointerEvent) => {
    if (Math.abs(ev.clientX - x0) > 3) moved = true;
    if (moved) move(ev.clientX - x0, ev);
  };
  const onUp = (ev: PointerEvent) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    end?.(moved, ev);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

function tickStep(pxPerSec: number): number {
  return [0.5, 1, 2, 5, 10, 15, 30, 60, 120].find((s) => s * pxPerSec >= 64) ?? 120;
}

/** Puts overlapping texts on separate rows. */
function lanes(texts: CutText[]): Map<string, number> {
  const ends: number[] = [];
  const out = new Map<string, number>();
  for (const t of [...texts].sort((a, b) => a.start - b.start)) {
    let lane = ends.findIndex((e) => e <= t.start + 1e-3);
    if (lane === -1) lane = ends.length;
    ends[lane] = t.end;
    out.set(t.id, lane);
  }
  return out;
}

export function Timeline({ project, placed, total, time, playing, media, musicInfo, selection, pxPerSec, onSelect, onSeek, onChange }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<{ id: string; index: number; x: number } | null>(null);
  const width = Math.max(total + 4, 12) * pxPerSec;
  const step = tickStep(pxPerSec);
  const textLanes = useMemo(() => lanes(project.texts), [project.texts]);
  const laneCount = Math.max(1, ...[...textLanes.values()].map((l) => l + 1));

  // Keep the playhead in view while playing.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !playing) return;
    const x = HEAD + time * pxPerSec;
    if (x > el.scrollLeft + el.clientWidth - 40) el.scrollLeft = x - 120;
  }, [time, playing, pxPerSec]);

  const timeAt = (clientX: number) => {
    const el = scroller.current!;
    return clamp((clientX - el.getBoundingClientRect().left + el.scrollLeft - HEAD) / pxPerSec, 0, total);
  };

  const scrub = (e: ReactPointerEvent) => {
    onSeek(timeAt(e.clientX));
    drag(e, (_dx, ev) => onSeek(timeAt(ev.clientX)));
  };

  // ── clips
  const trimClip = (e: ReactPointerEvent, p: Placed, side: 'in' | 'out') => {
    const base = p.clip;
    const length = media.get(sourceKey(base.source))?.duration || base.out;
    onSelect({ kind: 'clip', id: base.id });
    const key = `trim:${base.id}:${Date.now()}`;
    drag(e, (dx) => {
      const d = (dx / pxPerSec) * base.speed;
      const clip = side === 'in' ? { ...base, in: clamp(base.in + d, 0, base.out - CUT_LIMITS.minClipSec) } : { ...base, out: clamp(base.out + d, base.in + CUT_LIMITS.minClipSec, length) };
      onChange({ ...project, clips: project.clips.map((c) => (c.id === base.id ? clip : c)) }, key);
    });
  };

  const moveClip = (e: ReactPointerEvent, p: Placed) => {
    let target: number | undefined;
    drag(
      e,
      (_dx, ev) => {
        const t = timeAt(ev.clientX);
        const others = placed.filter((o) => o.clip.id !== p.clip.id);
        const index = others.filter((o) => (o.start + o.end) / 2 < t).length;
        // The boundary between the clips it would land between, as they sit now.
        const x = index < others.length ? others[index]!.start : (others[others.length - 1]?.end ?? 0);
        target = index;
        setDrop({ id: p.clip.id, index, x: x * pxPerSec });
      },
      (moved) => {
        setDrop(null);
        if (!moved) return onSelect({ kind: 'clip', id: p.clip.id });
        if (target === undefined) return;
        const clips = project.clips.filter((c) => c.id !== p.clip.id);
        clips.splice(target, 0, p.clip);
        if (clips.some((c, i) => c.id !== project.clips[i]!.id)) onChange({ ...project, clips });
      },
    );
  };

  // ── texts
  const editText = (e: ReactPointerEvent, t: CutText, mode: 'move' | 'start' | 'end') => {
    onSelect({ kind: 'text', id: t.id });
    const key = `text:${t.id}:${Date.now()}`;
    drag(e, (dx) => {
      const d = dx / pxPerSec;
      let next: CutText;
      if (mode === 'move') {
        const len = t.end - t.start;
        const start = clamp(t.start + d, 0, Math.max(0, total - len));
        next = { ...t, start, end: start + len };
      } else if (mode === 'start') next = { ...t, start: clamp(t.start + d, 0, t.end - 0.2) };
      else next = { ...t, end: clamp(t.end + d, t.start + 0.2, Math.max(total, t.start + 0.2)) };
      onChange({ ...project, texts: project.texts.map((x) => (x.id === t.id ? next : x)) }, key);
    });
  };

  // ── music
  const editMusic = (e: ReactPointerEvent, mode: 'move' | 'trim') => {
    const m = project.music;
    if (!m) return;
    onSelect({ kind: 'music' });
    const key = `music:${Date.now()}`;
    drag(e, (dx) => {
      const d = dx / pxPerSec;
      if (mode === 'move') onChange({ ...project, music: { ...m, start: clamp(m.start + d, 0, Math.max(0, total - 0.5)) } }, key);
      else {
        const shift = clamp(d, -Math.min(m.start, m.offset), Math.max(0, total - m.start - 0.5));
        onChange({ ...project, music: { ...m, start: m.start + shift, offset: m.offset + shift } }, key);
      }
    });
  };

  const music = project.music;
  const musicEnd = music && musicInfo?.duration ? Math.min(total, music.start + musicInfo.duration - music.offset) : total;

  return (
    <div className="tl" ref={scroller}>
      <div className="tl__inner" style={{ width: width + HEAD }}>
        <div className="tl__ruler" onPointerDown={scrub}>
          <div className="tl__head" />
          {Array.from({ length: Math.ceil(width / pxPerSec / step) + 1 }, (_, i) => (
            <span key={i} className="tl__tick" style={{ left: HEAD + i * step * pxPerSec }}>
              {formatTime(i * step)}
            </span>
          ))}
        </div>

        <div className="tl__track tl__track--video">
          <div className="tl__head">Video</div>
          <div className="tl__lane" onPointerDown={(e) => e.target === e.currentTarget && (onSelect(null), scrub(e))}>
            {placed.map((p) => {
              const info = media.get(sourceKey(p.clip.source));
              const selected = selection?.kind === 'clip' && selection.id === p.clip.id;
              const w = (p.end - p.start) * pxPerSec;
              return (
                <div
                  key={p.clip.id}
                  className={`tl__clip ${selected ? 'is-selected' : ''} ${drop?.id === p.clip.id ? 'is-dragging' : ''} ${info?.error ? 'is-broken' : ''}`}
                  style={{ left: p.start * pxPerSec, width: w, backgroundImage: info?.thumb ? `url(${info.thumb})` : undefined }}
                  onPointerDown={(e) => moveClip(e, p)}
                  title={`${info?.name ?? 'Clip'} · ${formatTime(p.end - p.start, true)}${p.clip.speed !== 1 ? ` · ${p.clip.speed}×` : ''}`}
                >
                  <span className="tl__label">
                    {p.clip.speed !== 1 && <b>{p.clip.speed}×</b>} {info?.error ?? info?.name ?? '…'}
                  </span>
                  {p.clip.filter !== 'none' && <span className="tl__fx">fx</span>}
                  <span className="tl__handle tl__handle--l" onPointerDown={(e) => trimClip(e, p, 'in')} />
                  <span className="tl__handle tl__handle--r" onPointerDown={(e) => trimClip(e, p, 'out')} />
                </div>
              );
            })}
            {drop && <span className="tl__drop" style={{ left: drop.x }} />}
          </div>
        </div>

        <div className="tl__track tl__track--text" style={{ height: 8 + laneCount * 30 }}>
          <div className="tl__head">Text</div>
          <div className="tl__lane" onPointerDown={(e) => e.target === e.currentTarget && (onSelect(null), scrub(e))}>
            {project.texts.map((t) => (
              <div
                key={t.id}
                className={`tl__text ${selection?.kind === 'text' && selection.id === t.id ? 'is-selected' : ''}`}
                style={{ left: t.start * pxPerSec, width: Math.max(8, (t.end - t.start) * pxPerSec), top: 4 + (textLanes.get(t.id) ?? 0) * 30 }}
                onPointerDown={(e) => editText(e, t, 'move')}
              >
                <span className="tl__label">T&nbsp; {t.text.split('\n')[0]}</span>
                <span className="tl__handle tl__handle--l" onPointerDown={(e) => editText(e, t, 'start')} />
                <span className="tl__handle tl__handle--r" onPointerDown={(e) => editText(e, t, 'end')} />
              </div>
            ))}
          </div>
        </div>

        <div className="tl__track tl__track--music">
          <div className="tl__head">Music</div>
          <div className="tl__lane" onPointerDown={(e) => e.target === e.currentTarget && (onSelect(null), scrub(e))}>
            {music && (
              <div
                className={`tl__music ${selection?.kind === 'music' ? 'is-selected' : ''}`}
                style={{ left: music.start * pxPerSec, width: Math.max(8, (musicEnd - music.start) * pxPerSec) }}
                onPointerDown={(e) => editMusic(e, 'move')}
              >
                <span className="tl__label">♪ {music.name}</span>
                <span className="tl__handle tl__handle--l" onPointerDown={(e) => editMusic(e, 'trim')} />
              </div>
            )}
          </div>
        </div>

        <div className="tl__playhead" style={{ left: HEAD + time * pxPerSec }} onPointerDown={scrub} />
      </div>
    </div>
  );
}
