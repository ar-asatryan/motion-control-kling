import { z } from 'zod';

/**
 * A timeline made in the video editor: clips played one after another, text
 * on top and an optional music track. The same description drives the live
 * preview in the app and the ffmpeg render, so what you see is what you export.
 */

export const CUT_FILTERS = ['none', 'bw', 'warm', 'cool', 'vintage', 'vivid', 'matte', 'drama'] as const;
export type CutFilter = (typeof CUT_FILTERS)[number];

export const CUT_ASPECTS = ['source', '9:16', '16:9', '1:1', '4:5'] as const;
export type CutAspect = (typeof CUT_ASPECTS)[number];

export const CUT_LIMITS = { maxClips: 60, maxTexts: 30, maxDurationSec: 600, minClipSec: 0.1, minSpeed: 0.25, maxSpeed: 4, maxVolume: 2, maxZoom: 3 } as const;

/**
 * Where a clip's media comes from. In requests: another job's video, a file
 * uploaded with the request (`upload`), or a file saved with an earlier cut
 * (`stored`). Once a cut job is created every source is a `stored` file of it.
 */
export const CutSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('job'), jobId: z.string().min(1), asset: z.enum(['output', 'source']) }),
  z.object({ kind: z.literal('upload'), key: z.string().min(1).max(80) }),
  z.object({ kind: z.literal('stored'), jobId: z.string().min(1), index: z.number().int().min(0) }),
]);
export type CutSource = z.infer<typeof CutSourceSchema>;

export const CutAdjustSchema = z.object({
  brightness: z.number().min(-1).max(1).default(0),
  contrast: z.number().min(-1).max(1).default(0),
  saturation: z.number().min(-1).max(1).default(0),
  temperature: z.number().min(-1).max(1).default(0),
});
export type CutAdjust = z.infer<typeof CutAdjustSchema>;

export const CutClipSchema = z
  .object({
    id: z.string().min(1).max(40),
    source: CutSourceSchema,
    /** Seconds into the source where the clip starts and ends. */
    in: z.number().min(0),
    out: z.number().min(0),
    speed: z.number().min(CUT_LIMITS.minSpeed).max(CUT_LIMITS.maxSpeed).default(1),
    volume: z.number().min(0).max(CUT_LIMITS.maxVolume).default(1),
    fadeIn: z.number().min(0).max(10).default(0),
    fadeOut: z.number().min(0).max(10).default(0),
    /** 1 = as framed; above 1 crops in around the centre. */
    zoom: z.number().min(1).max(CUT_LIMITS.maxZoom).default(1),
    flipH: z.boolean().default(false),
    flipV: z.boolean().default(false),
    adjust: CutAdjustSchema.default({ brightness: 0, contrast: 0, saturation: 0, temperature: 0 }),
    filter: z.enum(CUT_FILTERS).default('none'),
  })
  .refine((c) => c.out - c.in >= CUT_LIMITS.minClipSec, { message: 'A clip is shorter than 0.1 s' });
export type CutClip = z.infer<typeof CutClipSchema>;

export const CutTextSchema = z
  .object({
    id: z.string().min(1).max(40),
    text: z.string().min(1).max(500),
    /** Timeline seconds. */
    start: z.number().min(0),
    end: z.number().min(0),
    /** Centre of the text, as a fraction of the frame. */
    x: z.number().min(0).max(1).default(0.5),
    y: z.number().min(0).max(1).default(0.8),
    /** Font size as a fraction of the frame height. */
    size: z.number().min(0.01).max(0.3).default(0.06),
    color: z.string().regex(/^#[0-9a-f]{6}$/i).default('#ffffff'),
    /** Box behind the text; null = none (an outline keeps it readable). */
    background: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().default(null),
    bold: z.boolean().default(true),
    font: z.enum(['sans', 'serif', 'mono', 'rounded']).default('sans'),
    /** The text drawn as a full-frame transparent PNG (set by the app when the cut is saved). */
    image: z.string().optional(),
  })
  .refine((t) => t.end - t.start >= 0.1, { message: 'A text is shown for less than 0.1 s' });
export type CutText = z.infer<typeof CutTextSchema>;

export const CutMusicSchema = z.object({
  source: CutSourceSchema,
  name: z.string().max(200).default('Music'),
  /** Timeline second the music starts at. */
  start: z.number().min(0).default(0),
  /** Seconds skipped at the beginning of the music file. */
  offset: z.number().min(0).default(0),
  volume: z.number().min(0).max(CUT_LIMITS.maxVolume).default(0.8),
  fadeIn: z.number().min(0).max(10).default(0),
  fadeOut: z.number().min(0).max(10).default(1),
});
export type CutMusic = z.infer<typeof CutMusicSchema>;

export const CutProjectSchema = z.object({
  aspect: z.enum(CUT_ASPECTS).default('source'),
  /** `fit` shows the whole picture (bars in `background`); `fill` crops to the frame. */
  fit: z.enum(['fit', 'fill']).default('fit'),
  background: z.string().regex(/^#[0-9a-f]{6}$/i).default('#000000'),
  resolution: z.enum(['720p', '1080p']).default('1080p'),
  clips: z.array(CutClipSchema).min(1, 'Add at least one clip').max(CUT_LIMITS.maxClips),
  texts: z.array(CutTextSchema).max(CUT_LIMITS.maxTexts).default([]),
  music: CutMusicSchema.nullable().default(null),
  /** Files saved with the cut (clips and music point at them with `stored` sources). */
  files: z.array(z.object({ path: z.string(), name: z.string(), kind: z.enum(['video', 'audio']) })).default([]),
});
export type CutProject = z.infer<typeof CutProjectSchema>;

/** Seconds a clip lasts on the timeline. */
export function clipDuration(clip: Pick<CutClip, 'in' | 'out' | 'speed'>): number {
  return (clip.out - clip.in) / clip.speed;
}

export function cutDuration(project: Pick<CutProject, 'clips'>): number {
  return project.clips.reduce((sum, c) => sum + clipDuration(c), 0);
}

/** The output frame for a project, given the first clip's size. Always even, short side = resolution. */
export function cutFrameSize(project: Pick<CutProject, 'aspect' | 'resolution'>, first: { width: number; height: number }): { width: number; height: number } {
  const ratio = project.aspect === 'source' ? first.width / first.height : (([w, h]) => w! / h!)(project.aspect.split(':').map(Number));
  const short = project.resolution === '720p' ? 720 : 1080;
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  return ratio >= 1 ? { width: even(short * ratio), height: short } : { width: short, height: even(short / ratio) };
}

// ---------------------------------------------------------------- colour

/** 3×4 affine colour matrix on 0–1 RGB: rows r,g,b; columns r,g,b,offset. */
export type ColorMatrix = [number, number, number, number, number, number, number, number, number, number, number, number];

const IDENTITY: ColorMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const LUMA = [0.2126, 0.7152, 0.0722] as const;

/** a ∘ b: apply b first, then a. */
function compose(a: ColorMatrix, b: ColorMatrix): ColorMatrix {
  const out = [] as number[];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      let v = c === 3 ? a[r * 4 + 3]! : 0;
      for (let k = 0; k < 3; k++) v += a[r * 4 + k]! * b[k * 4 + c]!;
      out.push(v);
    }
  }
  return out as ColorMatrix;
}

function saturation(s: number): ColorMatrix {
  const m = [] as number[];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) m.push((1 - s) * LUMA[c]! + (r === c ? s : 0));
    m.push(0);
  }
  return m as ColorMatrix;
}

function contrast(k: number): ColorMatrix {
  const o = 0.5 * (1 - k);
  return [k, 0, 0, o, 0, k, 0, o, 0, 0, k, o];
}

function brightness(b: number): ColorMatrix {
  return [1, 0, 0, b, 0, 1, 0, b, 0, 0, 1, b];
}

function channels(r: number, g: number, b: number): ColorMatrix {
  return [r, 0, 0, 0, 0, g, 0, 0, 0, 0, b, 0];
}

const SEPIA: ColorMatrix = [0.393, 0.769, 0.189, 0, 0.349, 0.686, 0.168, 0, 0.272, 0.534, 0.131, 0];

function mix(a: ColorMatrix, b: ColorMatrix, t: number): ColorMatrix {
  return a.map((v, i) => v * (1 - t) + b[i]! * t) as ColorMatrix;
}

const FILTERS: Record<CutFilter, ColorMatrix> = {
  none: IDENTITY,
  bw: compose(contrast(1.1), saturation(0)),
  warm: channels(1.08, 1.01, 0.88),
  cool: channels(0.9, 1.0, 1.1),
  vintage: compose(contrast(0.9), mix(IDENTITY, SEPIA, 0.6)),
  vivid: compose(contrast(1.12), saturation(1.45)),
  matte: compose(brightness(0.03), compose(contrast(0.82), saturation(0.85))),
  drama: compose(contrast(1.3), saturation(0.75)),
};

export const CUT_FILTER_LABELS: Record<CutFilter, string> = {
  none: 'None',
  bw: 'B&W',
  warm: 'Warm',
  cool: 'Cool',
  vintage: 'Vintage',
  vivid: 'Vivid',
  matte: 'Matte',
  drama: 'Drama',
};

/** The colour change of a clip's adjustments and filter, as one matrix (the filter applies last). */
export function cutColorMatrix(adjust: Partial<CutAdjust>, filter: CutFilter = 'none'): ColorMatrix {
  const t = adjust.temperature ?? 0;
  let m = brightness((adjust.brightness ?? 0) * 0.3);
  m = compose(contrast(1 + (adjust.contrast ?? 0) * 0.6), m);
  m = compose(saturation(1 + (adjust.saturation ?? 0)), m);
  m = compose(channels(1 + 0.12 * t, 1 + 0.02 * t, 1 - 0.12 * t), m);
  return compose(FILTERS[filter], m);
}

export function isIdentity(m: ColorMatrix): boolean {
  return m.every((v, i) => Math.abs(v - IDENTITY[i]!) < 1e-4);
}

// ---------------------------------------------------------------- render

export interface CutRenderClip {
  clip: CutClip;
  path: string;
  hasAudio: boolean;
}

export interface CutRenderPlan {
  args: string[];
  durationSec: number;
}

const n = (v: number) => (Math.round(v * 1000) / 1000).toString();

/** atempo takes 0.5–2 per instance; larger changes chain several. */
function atempo(speed: number): string[] {
  const out: string[] = [];
  let s = speed;
  while (s > 2) {
    out.push('atempo=2');
    s /= 2;
  }
  while (s < 0.5) {
    out.push('atempo=0.5');
    s /= 0.5;
  }
  if (Math.abs(s - 1) > 1e-3) out.push(`atempo=${n(s)}`);
  return out;
}

/**
 * The ffmpeg arguments that render a cut: every clip trimmed, retimed,
 * framed, colour-graded and faded, joined in order; text images laid on top
 * for their time; music mixed under the clips' sound.
 */
export function buildCutRender(
  project: CutProject,
  clips: CutRenderClip[],
  frame: { width: number; height: number },
  options: { texts: Array<{ text: CutText; image: string }>; music?: { path: string }; output: string; fps?: number },
): CutRenderPlan {
  const { width: W, height: H } = frame;
  const fps = options.fps ?? 30;
  const args: string[] = [];
  const graph: string[] = [];
  let input = 0;

  const bg = project.background.replace('#', '0x');
  clips.forEach(({ clip, path, hasAudio }, i) => {
    const dur = clipDuration(clip);
    args.push('-ss', n(clip.in), '-t', n(clip.out - clip.in), '-i', path);
    const idx = input++;
    const v: string[] = [`setpts=(PTS-STARTPTS)/${n(clip.speed)}`, `fps=${fps}`];
    if (clip.flipH) v.push('hflip');
    if (clip.flipV) v.push('vflip');
    v.push(
      project.fit === 'fill'
        ? `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`
        : `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${bg}`,
    );
    if (clip.zoom > 1.001) v.push(`scale=iw*${n(clip.zoom)}:ih*${n(clip.zoom)},crop=${W}:${H}`);
    v.push('setsar=1');
    const m = cutColorMatrix(clip.adjust, clip.filter);
    if (!isIdentity(m)) {
      // colorchannelmixer has no offsets; a LUT adds them (both on 0–255 RGB, like the preview's SVG matrix).
      v.push('format=gbrp', `colorchannelmixer=${[0, 1, 2].map((r) => ['r', 'g', 'b'].map((c, k) => `${'rgb'[r]}${c}=${n(m[r * 4 + k]!)}`).join(':')).join(':')}`);
      const off = [m[3]!, m[7]!, m[11]!];
      if (off.some((o) => Math.abs(o) > 1e-4)) v.push(`lutrgb=r=val+${n(off[0]! * 255)}:g=val+${n(off[1]! * 255)}:b=val+${n(off[2]! * 255)}`);
    }
    if (clip.fadeIn > 0) v.push(`fade=t=in:st=0:d=${n(Math.min(clip.fadeIn, dur))}`);
    if (clip.fadeOut > 0) v.push(`fade=t=out:st=${n(Math.max(0, dur - clip.fadeOut))}:d=${n(Math.min(clip.fadeOut, dur))}`);
    v.push('format=yuv420p', `trim=duration=${n(dur)}`);
    graph.push(`[${idx}:v]${v.join(',')}[v${i}]`);

    const a: string[] = [];
    if (hasAudio && clip.volume > 0) {
      a.push('asetpts=PTS-STARTPTS', ...atempo(clip.speed), 'aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo');
      if (Math.abs(clip.volume - 1) > 1e-3) a.push(`volume=${n(clip.volume)}`);
      if (clip.fadeIn > 0) a.push(`afade=t=in:st=0:d=${n(Math.min(clip.fadeIn, dur))}`);
      if (clip.fadeOut > 0) a.push(`afade=t=out:st=${n(Math.max(0, dur - clip.fadeOut))}:d=${n(Math.min(clip.fadeOut, dur))}`);
      // Pad or cut to the exact clip length so picture and sound stay in step across the join.
      a.push('apad', `atrim=duration=${n(dur)}`);
      graph.push(`[${idx}:a]${a.join(',')}[a${i}]`);
    } else {
      graph.push(`aevalsrc=0:c=stereo:s=48000:d=${n(dur)},aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
    }
  });

  graph.push(`${clips.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${clips.length}:v=1:a=1[vc][ac]`);
  const total = clips.reduce((s, c) => s + clipDuration(c.clip), 0);

  let video = 'vc';
  options.texts.forEach(({ text, image }, j) => {
    args.push('-i', image);
    const idx = input++;
    const next = `vt${j}`;
    graph.push(`[${video}][${idx}:v]overlay=0:0:enable='between(t,${n(text.start)},${n(text.end)})'[${next}]`);
    video = next;
  });

  let audio = 'ac';
  if (options.music && project.music) {
    const m = project.music;
    args.push('-ss', n(m.offset), '-i', options.music.path);
    const idx = input++;
    const length = Math.max(0.1, total - m.start);
    const a = ['asetpts=PTS-STARTPTS', 'aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo', `atrim=duration=${n(length)}`];
    if (Math.abs(m.volume - 1) > 1e-3) a.push(`volume=${n(m.volume)}`);
    if (m.fadeIn > 0) a.push(`afade=t=in:st=0:d=${n(m.fadeIn)}`);
    if (m.fadeOut > 0) a.push(`afade=t=out:st=${n(Math.max(0, length - m.fadeOut))}:d=${n(m.fadeOut)}`);
    if (m.start > 0) a.push(`adelay=${Math.round(m.start * 1000)}:all=1`);
    graph.push(`[${idx}:a]${a.join(',')}[mus]`);
    graph.push(`[ac][mus]amix=inputs=2:duration=first:normalize=0[am]`);
    audio = 'am';
  }

  args.push(
    '-filter_complex', graph.join(';'),
    '-map', `[${video}]`, '-map', `[${audio}]`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart',
    '-t', n(total),
    options.output,
  );
  return { args, durationSec: total };
}
