import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CutSource } from '@vmc/core';
import { clamp, clipAt, layout, sourceTime, type Placed, type Project } from './model';

/** How much a clip (or the music) is faded at `local` seconds into its `length`. */
function fadeLevel(local: number, length: number, fadeIn: number, fadeOut: number): number {
  let f = 1;
  if (fadeIn > 0) f = Math.min(f, local / fadeIn);
  if (fadeOut > 0) f = Math.min(f, (length - local) / fadeOut);
  return clamp(f, 0, 1);
}

/**
 * Plays a timeline in one <video>: each clip's seconds at its speed, one
 * after another, with the music in an <audio> kept in step. Time is timeline
 * seconds (after speed changes), like the export.
 */
export function usePlayer(project: Project, urlOf: (source: CutSource) => string | undefined) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const placed = useMemo(() => layout(project), [project]);
  const total = placed.length ? placed[placed.length - 1]!.end : 0;
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [fade, setFade] = useState(1);

  const s = useRef({ time: 0, playing: false, current: -1, placed, project, total, urlOf, pending: undefined as number | undefined, raf: 0 });
  s.current.placed = placed;
  s.current.project = project;
  s.current.total = total;
  s.current.urlOf = urlOf;

  /** Points the video at clip `p`, `t` timeline seconds in. */
  const load = useCallback((p: Placed, t: number, play: boolean) => {
    const v = videoRef.current;
    const url = s.current.urlOf(p.clip.source);
    if (!v || !url) return;
    const target = sourceTime(p, t);
    v.playbackRate = p.clip.speed;
    if (v.dataset.src !== url) {
      v.dataset.src = url;
      s.current.pending = target;
      v.src = url;
      v.onloadedmetadata = () => {
        v.playbackRate = s.current.placed[s.current.current]?.clip.speed ?? 1;
        if (s.current.pending !== undefined) v.currentTime = s.current.pending;
        s.current.pending = undefined;
        if (s.current.playing) void v.play().catch(() => undefined);
      };
    } else if (v.readyState >= 1) {
      if (Math.abs(v.currentTime - target) > 0.01) v.currentTime = target;
    } else {
      s.current.pending = target;
    }
    if (play && v.readyState >= 1) void v.play().catch(() => undefined);
  }, []);

  const levels = useCallback((t: number) => {
    const { placed: list, project: proj, total: end, playing: isPlaying } = s.current;
    const p = clipAt(list, t);
    const v = videoRef.current;
    if (p && v) {
      const f = fadeLevel(t - p.start, p.end - p.start, p.clip.fadeIn, p.clip.fadeOut);
      v.volume = clamp(p.clip.volume * f, 0, 1);
      v.muted = p.clip.volume === 0;
      setFade(f);
    }
    const a = audioRef.current;
    const m = proj.music;
    if (a && m) {
      const local = t - m.start;
      const inside = local >= 0 && local < end - m.start && (!Number.isFinite(a.duration) || local + m.offset < a.duration);
      if (!inside) {
        if (!a.paused) a.pause();
      } else {
        const want = local + m.offset;
        if (Math.abs(a.currentTime - want) > (isPlaying ? 0.3 : 0.05)) a.currentTime = want;
        a.volume = clamp(m.volume * fadeLevel(local, end - m.start, m.fadeIn, m.fadeOut), 0, 1);
        if (isPlaying && a.paused) void a.play().catch(() => undefined);
        if (!isPlaying && !a.paused) a.pause();
      }
    }
  }, []);

  const tick = useCallback(() => {
    const st = s.current;
    if (!st.playing) return;
    const v = videoRef.current;
    const p = st.placed[st.current];
    if (v && p && v.readyState >= 2 && !v.seeking && st.pending === undefined) {
      let t = p.start + (v.currentTime - p.clip.in) / p.clip.speed;
      if (v.currentTime >= p.clip.out - 0.02 || v.ended) {
        const next = st.placed[st.current + 1];
        if (!next) {
          st.playing = false;
          setPlaying(false);
          v.pause();
          audioRef.current?.pause();
          t = st.total;
        } else {
          st.current = next.index;
          t = next.start;
          load(next, t, true);
        }
      }
      st.time = clamp(t, 0, st.total);
      setTime(st.time);
      levels(st.time);
    }
    st.raf = requestAnimationFrame(tick);
  }, [levels, load]);

  const seek = useCallback(
    (t: number) => {
      const st = s.current;
      st.time = clamp(t, 0, st.total);
      setTime(st.time);
      const p = clipAt(st.placed, st.time);
      if (!p) return;
      st.current = p.index;
      load(p, st.time, st.playing);
      levels(st.time);
    },
    [levels, load],
  );

  const play = useCallback(() => {
    const st = s.current;
    if (!st.placed.length || st.playing) return;
    if (st.time >= st.total - 0.02) st.time = 0;
    st.playing = true;
    setPlaying(true);
    seek(st.time);
    cancelAnimationFrame(st.raf);
    st.raf = requestAnimationFrame(tick);
  }, [seek, tick]);

  const pause = useCallback(() => {
    const st = s.current;
    st.playing = false;
    setPlaying(false);
    cancelAnimationFrame(st.raf);
    videoRef.current?.pause();
    audioRef.current?.pause();
  }, []);

  const toggle = useCallback(() => (s.current.playing ? pause() : play()), [pause, play]);

  // After an edit, show the frame now under the playhead (trims and speed move it).
  useEffect(() => {
    if (!s.current.playing) seek(s.current.time);
  }, [placed, project.music, seek]);

  useEffect(() => () => cancelAnimationFrame(s.current.raf), []);

  const current = clipAt(placed, time);
  return { videoRef, audioRef, placed, total, time, playing, fade, current, play, pause, toggle, seek };
}

export type Player = ReturnType<typeof usePlayer>;
