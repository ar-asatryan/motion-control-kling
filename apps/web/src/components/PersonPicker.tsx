import { useCallback, useEffect, useRef, useState } from 'react';
import type { FrameBox, ReplaceTarget } from '@vmc/core';

const MAX_HEIGHT = 460;
/** Boxes smaller than this (relative) are treated as accidental clicks. */
const MIN_BOX = 0.02;

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function formatTime(sec: number): string {
  const s = Math.max(0, sec);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}

/** Where a box sits, in the same words the engine sends to Kling. */
export function positionLabel(box: FrameBox): string {
  const cx = box.x + box.width / 2;
  return cx < 0.2 ? 'on the far left' : cx < 0.4 ? 'on the left' : cx <= 0.6 ? 'in the middle' : cx <= 0.8 ? 'on the right' : 'on the far right';
}

/**
 * Lets the user pick which person in the video to replace: scrub to a frame
 * where that person is clearly visible, then drag a box around them. The box
 * is kept in relative coordinates together with the frame's time.
 */
export function PersonPicker({
  src,
  value,
  onChange,
  onDuration,
}: {
  src: string;
  value?: ReplaceTarget;
  onChange: (target: ReplaceTarget | undefined) => void;
  onDuration?: (seconds: number) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [ratio, setRatio] = useState(16 / 9);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [draft, setDraftState] = useState<FrameBox>();
  // Mirrors `draft` so pointer-up sees the latest box even before React re-renders.
  const draftRef = useRef<FrameBox | undefined>(undefined);
  const setDraft = (box: FrameBox | undefined) => {
    draftRef.current = box;
    setDraftState(box);
  };
  const drag = useRef<{ x: number; y: number; id: number } | undefined>(undefined);

  // A different video invalidates the selection.
  const lastSrc = useRef(src);
  useEffect(() => {
    if (lastSrc.current !== src) {
      lastSrc.current = src;
      onChange(undefined);
    }
  }, [src, onChange]);

  const point = (e: React.PointerEvent) => {
    const r = layer.current!.getBoundingClientRect();
    return { x: clamp01((e.clientX - r.left) / r.width), y: clamp01((e.clientY - r.top) / r.height) };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    video.current?.pause();
    const p = point(e);
    drag.current = { ...p, id: e.pointerId };
    try {
      layer.current!.setPointerCapture(e.pointerId);
    } catch {
      // Not every pointer can be captured (e.g. synthetic ones); dragging still works inside the frame.
    }
    setDraft({ x: p.x, y: p.y, width: 0, height: 0 });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const start = drag.current;
    if (!start || start.id !== e.pointerId) return;
    const p = point(e);
    setDraft({ x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), width: Math.abs(p.x - start.x), height: Math.abs(p.y - start.y) });
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!drag.current || drag.current.id !== e.pointerId) return;
    drag.current = undefined;
    const box = draftRef.current;
    setDraft(undefined);
    if (!box || box.width < MIN_BOX || box.height < MIN_BOX * 2) return;
    onChange({ time: video.current?.currentTime ?? 0, box, description: value?.description });
  };

  const seek = useCallback((t: number) => {
    if (!video.current) return;
    video.current.currentTime = t;
    setTime(t);
  }, []);

  const shown = draft ?? value?.box;
  // The box belongs to one frame; once the video moves away from it, show it faded.
  const offFrame = Boolean(value && !draft && Math.abs(time - value.time) > 0.15);

  return (
    <div className="picker">
      <div className="picker__stage" style={{ aspectRatio: String(ratio), width: `min(100%, ${Math.round(MAX_HEIGHT * ratio)}px)` }}>
        <video
          ref={video}
          src={src}
          muted
          playsInline
          preload="auto"
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (v.videoWidth && v.videoHeight) setRatio(v.videoWidth / v.videoHeight);
            setDuration(v.duration);
            onDuration?.(v.duration);
          }}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
        />
        <div
          ref={layer}
          className="picker__layer"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => {
            drag.current = undefined;
            setDraft(undefined);
          }}
        >
          {shown && (
            <div
              className={`picker__box ${draft ? 'is-drawing' : ''} ${offFrame ? 'is-off' : ''}`}
              style={{ left: `${shown.x * 100}%`, top: `${shown.y * 100}%`, width: `${shown.width * 100}%`, height: `${shown.height * 100}%` }}
            >
              {!draft && <span className="picker__tag">Replace this person</span>}
            </div>
          )}
          {!shown && <span className="picker__hint">Drag a box around the person to replace</span>}
        </div>
      </div>

      <div className="picker__controls">
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => (playing ? video.current?.pause() : void video.current?.play())}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <input
          type="range"
          min={0}
          max={duration || 0}
          step={0.04}
          value={Math.min(time, duration || 0)}
          onChange={(e) => {
            video.current?.pause();
            seek(Number(e.target.value));
          }}
          aria-label="Frame"
        />
        <span className="muted mono picker__time">{formatTime(time)} / {formatTime(duration)}</span>
      </div>

      <div className="picker__footer">
        {value ? (
          <>
            <span>
              Replacing the person <strong>{positionLabel(value.box)}</strong> (marked at {formatTime(value.time)})
            </span>
            {offFrame && (
              <button type="button" className="link" onClick={() => seek(value.time)}>
                Show that frame
              </button>
            )}
            <button type="button" className="link" onClick={() => onChange(undefined)}>
              Clear
            </button>
          </>
        ) : (
          <span className="muted">Pause on a frame where the person is fully visible and not overlapping anyone, then drag a box around them.</span>
        )}
      </div>
    </div>
  );
}
