import type { CutClip, CutMusic, CutProject, CutSource, CutText, JobSnapshot } from '@vmc/core';
import { clipDuration, cutColorMatrix, type ColorMatrix } from '@vmc/core/cut';
import { api } from '../api/ApiClient';

export { clipDuration, cutDuration, cutFrameSize, CUT_FILTERS, CUT_FILTER_LABELS, CUT_LIMITS } from '@vmc/core/cut';

/** A timeline being edited. `files` is server-side bookkeeping and stays empty here. */
export type Project = Omit<CutProject, 'files'>;

/** What the app knows about a piece of media once it has loaded. */
export interface MediaInfo {
  url: string;
  name: string;
  duration: number;
  width: number;
  height: number;
  hasAudio?: boolean;
  /** A small frame of the video for the timeline (data URL). */
  thumb?: string;
  error?: string;
}

export function sourceKey(source: CutSource): string {
  switch (source.kind) {
    case 'job':
      return `job:${source.jobId}:${source.asset}`;
    case 'upload':
      return `upload:${source.key}`;
    case 'stored':
      return `stored:${source.jobId}:${source.index}`;
  }
}

export function sourceUrl(source: CutSource, uploads: Map<string, File>, objectUrls: Map<string, string>): string | undefined {
  switch (source.kind) {
    case 'job':
      return api.jobMediaUrl(source.jobId, source.asset === 'output' ? 'output' : 'motion');
    case 'stored':
      return api.jobCutFileUrl(source.jobId, source.index);
    case 'upload': {
      const file = uploads.get(source.key);
      if (!file) return undefined;
      let url = objectUrls.get(source.key);
      if (!url) {
        url = URL.createObjectURL(file);
        objectUrls.set(source.key, url);
      }
      return url;
    }
  }
}

let seq = 0;
export function newId(prefix: string): string {
  seq++;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}`;
}

export function newClip(source: CutSource, duration: number): CutClip {
  return {
    id: newId('c'),
    source,
    in: 0,
    out: Math.max(0.1, duration),
    speed: 1,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    zoom: 1,
    flipH: false,
    flipV: false,
    adjust: { brightness: 0, contrast: 0, saturation: 0, temperature: 0 },
    filter: 'none',
  };
}

export function newText(start: number, total: number): CutText {
  return {
    id: newId('t'),
    text: 'Your text',
    start,
    end: Math.min(Math.max(start + 3, start + 0.5), Math.max(total, start + 0.5)),
    x: 0.5,
    y: 0.8,
    size: 0.06,
    color: '#ffffff',
    background: null,
    bold: true,
    font: 'sans',
  };
}

export function newMusic(source: CutSource, name: string): CutMusic {
  return { source, name, start: 0, offset: 0, volume: 0.8, fadeIn: 0, fadeOut: 1 };
}

/** The project for a job: the timeline it was made from, or its video as one clip. */
export function initialProject(job: JobSnapshot): Project {
  if (job.input.cut) {
    const { files: _files, ...rest } = structuredClone(job.input.cut);
    return { ...rest, texts: rest.texts.map(({ image: _image, ...t }) => t) };
  }
  const duration = job.artifacts.outputInfo?.durationSec ?? 5;
  return {
    aspect: 'source',
    fit: 'fit',
    background: '#000000',
    resolution: job.input.resolution,
    clips: [newClip({ kind: 'job', jobId: job.id, asset: 'output' }, duration)],
    texts: [],
    music: null,
  };
}

// ---------------------------------------------------------------- timeline

export interface Placed {
  clip: CutClip;
  index: number;
  start: number;
  end: number;
}

export function layout(project: Pick<Project, 'clips'>): Placed[] {
  let t = 0;
  return project.clips.map((clip, index) => {
    const start = t;
    t += clipDuration(clip);
    return { clip, index, start, end: t };
  });
}

/** The clip under a timeline second (the last clip at the very end). */
export function clipAt(placed: Placed[], time: number): Placed | undefined {
  return placed.find((p) => time < p.end - 1e-6) ?? placed[placed.length - 1];
}

/** Second in the clip's source for a timeline second. */
export function sourceTime(p: Placed, time: number): number {
  return p.clip.in + Math.max(0, time - p.start) * p.clip.speed;
}

/** Splits the clip under `time` in two; returns null when too close to an edge. */
export function splitAt(project: Project, time: number): Project | null {
  const placed = layout(project);
  const p = placed.find((x) => time > x.start + 0.05 && time < x.end - 0.05);
  if (!p) return null;
  const cut = sourceTime(p, time);
  const left: CutClip = { ...p.clip, out: cut, fadeOut: 0 };
  const right: CutClip = { ...structuredClone(p.clip), id: newId('c'), in: cut, fadeIn: 0 };
  const clips = [...project.clips];
  clips.splice(p.index, 1, left, right);
  return { ...project, clips };
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function formatTime(sec: number, precise = false): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${(precise ? rest.toFixed(1) : Math.floor(rest).toString()).padStart(precise ? 4 : 2, '0')}`;
}

// ---------------------------------------------------------------- look

/**
 * The SVG feColorMatrix values (4×5, row-major) for a clip's colour. The
 * export uses the same matrix in ffmpeg, so the preview matches the file.
 */
export function svgMatrix(clip: Pick<CutClip, 'adjust' | 'filter'>): string {
  const m: ColorMatrix = cutColorMatrix(clip.adjust, clip.filter);
  const rows = [0, 1, 2].map((r) => [m[r * 4]!, m[r * 4 + 1]!, m[r * 4 + 2]!, 0, m[r * 4 + 3]!]);
  rows.push([0, 0, 0, 1, 0]);
  return rows.map((r) => r.map((v) => v.toFixed(4)).join(' ')).join(' ');
}

// ---------------------------------------------------------------- text

export const FONTS: Record<CutText['font'], { label: string; css: string }> = {
  sans: { label: 'Sans', css: 'Inter, -apple-system, "Helvetica Neue", Arial, sans-serif' },
  serif: { label: 'Serif', css: 'Georgia, "Times New Roman", serif' },
  mono: { label: 'Mono', css: 'Menlo, "SF Mono", monospace' },
  rounded: { label: 'Rounded', css: '"SF Pro Rounded", ui-rounded, "Arial Rounded MT Bold", sans-serif' },
};

/** Draws one text layer on a frame of `width`×`height` (the preview and the export use this). */
export function drawText(ctx: CanvasRenderingContext2D, t: CutText, width: number, height: number): { x: number; y: number; w: number; h: number } {
  const px = t.size * height;
  ctx.save();
  ctx.font = `${t.bold ? 700 : 500} ${px}px ${FONTS[t.font].css}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lines = t.text.split('\n');
  const lineH = px * 1.22;
  const blockW = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const blockH = lines.length * lineH;
  const cx = t.x * width;
  const cy = t.y * height;
  const pad = px * 0.35;
  const box = { x: cx - blockW / 2 - pad, y: cy - blockH / 2 - pad * 0.6, w: blockW + pad * 2, h: blockH + pad * 1.2 };
  if (t.background) {
    ctx.fillStyle = t.background;
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, px * 0.25);
    ctx.fill();
  }
  lines.forEach((line, i) => {
    const y = cy - blockH / 2 + lineH * (i + 0.5);
    if (!t.background) {
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(2, px * 0.14);
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.strokeText(line, cx, y);
    }
    ctx.fillStyle = t.color;
    ctx.fillText(line, cx, y);
  });
  ctx.restore();
  return box;
}

/** A text layer as a full-frame transparent PNG, the way the export lays it over the video. */
export async function textImage(t: CutText, width: number, height: number): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  drawText(canvas.getContext('2d')!, t, width, height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not draw the text'))), 'image/png'));
}

// ---------------------------------------------------------------- media

/** Loads a video or audio file's length, size and a small frame for the timeline. */
export function probeMedia(url: string, name: string, kind: 'video' | 'audio' = 'video'): Promise<MediaInfo> {
  return new Promise((resolve) => {
    const el = document.createElement(kind);
    el.preload = 'auto';
    el.muted = true;
    el.crossOrigin = 'anonymous';
    let done = false;
    const finish = (info: Partial<MediaInfo>) => {
      if (done) return;
      done = true;
      el.removeAttribute('src');
      el.load();
      resolve({ url, name, duration: 0, width: 0, height: 0, ...info });
    };
    el.onerror = () => finish({ error: 'This file can’t be played' });
    el.onloadedmetadata = () => {
      const duration = Number.isFinite(el.duration) ? el.duration : 0;
      if (kind === 'audio' || !(el instanceof HTMLVideoElement)) return finish({ duration });
      const video = el;
      video.onseeked = () => {
        try {
          const c = document.createElement('canvas');
          c.height = 90;
          c.width = Math.max(1, Math.round((90 * video.videoWidth) / Math.max(1, video.videoHeight)));
          c.getContext('2d')!.drawImage(video, 0, 0, c.width, c.height);
          finish({ duration, width: video.videoWidth, height: video.videoHeight, thumb: c.toDataURL('image/jpeg', 0.7) });
        } catch {
          finish({ duration, width: video.videoWidth, height: video.videoHeight });
        }
      };
      video.currentTime = Math.min(1, duration / 2);
    };
    setTimeout(() => finish({ error: 'This file took too long to load' }), 20_000);
    el.src = url;
  });
}
