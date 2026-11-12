import { copyFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { MediaError, ValidationError } from '../common/errors.js';
import type { Logger } from '../common/Logger.js';
import type { MediaConfig } from '../config/AppConfig.js';
import { KlingLimits, type CharacterOrientation } from '../providers/kling/types.js';
import type { FFmpegToolchain, FFprobeResult } from './FFmpegToolchain.js';

export interface VideoInfo {
  durationSec: number;
  /** Dimensions as displayed (rotation applied). */
  width: number;
  height: number;
  rotation: number;
  codec: string;
  container: string;
  fps: number;
  hasAudio: boolean;
  sizeBytes?: number;
}

export interface ImageInfo {
  width: number;
  height: number;
  codec: string;
  sizeBytes?: number;
}

export interface NormalizedVideo {
  path: string;
  info: VideoInfo;
  /** Human-readable list of adjustments made (empty = used as-is). */
  adjustments: string[];
}

export interface NormalizedImage {
  path: string;
  info: ImageInfo;
  adjustments: string[];
}

/** Hard cap on the long side of character images we send (keeps base64 payloads reasonable). */
const MAX_IMAGE_LONG_SIDE = 2048;

/**
 * Validates and conforms media to Kling Motion Control input limits:
 * duration window, resolution window, container/codec, file size and aspect ratio.
 */
export class MediaProcessor {
  private readonly logger: Logger;

  constructor(
    private readonly ffmpeg: FFmpegToolchain,
    private readonly config: () => MediaConfig,
    logger: Logger,
  ) {
    this.logger = logger.child({ scope: 'media' });
  }

  async inspectVideo(input: string, signal?: AbortSignal): Promise<VideoInfo> {
    const probe = await this.ffmpeg.probe(input, signal);
    return MediaProcessor.toVideoInfo(probe, input);
  }

  async inspectImage(input: string, signal?: AbortSignal): Promise<ImageInfo> {
    const probe = await this.ffmpeg.probe(input, signal);
    const stream = probe.streams.find((s) => s.codec_type === 'video');
    if (!stream?.width || !stream.height) throw new ValidationError('The file is not a readable image');
    return {
      width: stream.width,
      height: stream.height,
      codec: stream.codec_name ?? 'unknown',
      sizeBytes: probe.format.size ? Number(probe.format.size) : undefined,
    };
  }

  /** Throws a `ValidationError` describing why a video cannot be used, if any. */
  static assertVideoUsable(info: VideoInfo): void {
    if (!(info.durationSec >= KlingLimits.video.minDurationSec)) {
      throw new ValidationError(
        `The motion video is ${info.durationSec.toFixed(1)}s long; Kling needs at least ${KlingLimits.video.minDurationSec}s of continuous motion.`,
      );
    }
    const ratio = Math.max(info.width, info.height) / Math.min(info.width, info.height);
    if (ratio > KlingLimits.video.maxSide / KlingLimits.video.minSide) {
      throw new ValidationError(`The motion video aspect ratio (${info.width}×${info.height}) is too extreme.`);
    }
  }

  /** True when a remote video already satisfies every Kling constraint and can be passed through by URL. */
  static isVideoCompliant(info: VideoInfo, orientation: CharacterOrientation): boolean {
    const v = KlingLimits.video;
    return (
      info.durationSec >= v.minDurationSec &&
      info.durationSec <= v.maxDurationSec[orientation] &&
      Math.min(info.width, info.height) >= v.minSide &&
      Math.max(info.width, info.height) <= v.maxSide &&
      /mp4|mov/.test(info.container) &&
      (info.sizeBytes === undefined || info.sizeBytes <= v.maxBytes)
    );
  }

  async normalizeVideo(
    input: string,
    outputDir: string,
    orientation: CharacterOrientation,
    signal?: AbortSignal,
  ): Promise<NormalizedVideo> {
    const info = await this.inspectVideo(input, signal);
    info.sizeBytes ??= (await stat(input)).size;
    MediaProcessor.assertVideoUsable(info);

    const limits = KlingLimits.video;
    const maxDuration = limits.maxDurationSec[orientation];
    const adjustments: string[] = [];

    const trimTo = info.durationSec > maxDuration ? maxDuration : undefined;
    if (trimTo) {
      adjustments.push(
        `Trimmed from ${info.durationSec.toFixed(1)}s to ${maxDuration}s (limit for "${orientation}" orientation)`,
      );
    }

    const longSide = Math.max(info.width, info.height);
    const shortSide = Math.min(info.width, info.height);
    let factor = 1;
    const longCap = Math.min(this.config().maxVideoLongSide, limits.maxSide);
    if (longSide > longCap) factor = longCap / longSide;
    if (shortSide * factor < limits.minSide) factor = limits.minSide / shortSide;
    const width = even(info.width * factor);
    const height = even(info.height * factor);
    if (factor !== 1) adjustments.push(`Rescaled ${info.width}×${info.height} → ${width}×${height}`);

    const ext = path.extname(input).toLowerCase();
    const containerOk = (limits.formats as readonly string[]).includes(ext) && /mp4|mov/.test(info.container);
    const codecOk = ['h264', 'hevc'].includes(info.codec);
    const sizeOk = info.sizeBytes <= limits.maxBytes;
    if (!containerOk || !codecOk) adjustments.push(`Transcoded ${info.codec}/${ext || info.container} → H.264 MP4`);
    if (!sizeOk) adjustments.push(`Re-encoded to fit the ${limits.maxBytes / 1024 / 1024} MB limit`);

    const output = path.join(outputDir, 'motion.mp4');
    if (!trimTo && factor === 1 && containerOk && codecOk && sizeOk) {
      const passthrough = path.join(outputDir, `motion${ext}`);
      await copyFile(input, passthrough);
      return { path: passthrough, info, adjustments };
    }

    for (const crf of [20, 26, 32]) {
      await this.ffmpeg.ffmpeg(
        [
          '-i', input,
          ...(trimTo ? ['-t', String(trimTo)] : []),
          '-map', '0:v:0', '-map', '0:a:0?',
          '-vf', `scale=${width}:${height}:flags=lanczos,format=yuv420p`,
          '-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf),
          '-c:a', 'aac', '-b:a', '160k',
          '-movflags', '+faststart',
          output,
        ],
        signal,
      );
      const size = (await stat(output)).size;
      if (size <= limits.maxBytes) {
        const normalized = await this.inspectVideo(output, signal);
        normalized.sizeBytes = size;
        this.logger.info('Normalized motion video', { adjustments, crf, bytes: size });
        return { path: output, info: normalized, adjustments };
      }
    }
    throw new MediaError('Could not compress the motion video below 100 MB');
  }

  /**
   * Produces a JPEG that satisfies Kling's appearance-image rules: ≥300px per
   * side, aspect ratio within 1:2.5–2.5:1 (padded on a neutral canvas), alpha
   * flattened, and a bounded long side.
   */
  async normalizeCharacterImage(input: string, outputDir: string, signal?: AbortSignal, fileName = 'character.jpg'): Promise<NormalizedImage> {
    const info = await this.inspectImage(input, signal);
    const limits = KlingLimits.image;
    const adjustments: string[] = [];

    let factor = 1;
    const long = Math.max(info.width, info.height);
    const short = Math.min(info.width, info.height);
    if (long > MAX_IMAGE_LONG_SIDE) factor = MAX_IMAGE_LONG_SIDE / long;
    if (short * factor < limits.minSide) factor = limits.minSide / short;
    const sw = even(info.width * factor);
    const sh = even(info.height * factor);
    if (factor !== 1) adjustments.push(`Rescaled ${info.width}×${info.height} → ${sw}×${sh}`);

    let cw = sw;
    let ch = sh;
    if (sw / sh > limits.maxAspect) ch = even(Math.ceil(sw / limits.maxAspect));
    if (sw / sh < limits.minAspect) cw = even(Math.ceil(sh * limits.minAspect));
    if (cw !== sw || ch !== sh) adjustments.push(`Padded to ${cw}×${ch} to satisfy the 1:2.5–2.5:1 aspect range`);

    const output = path.join(outputDir, fileName);
    await this.ffmpeg.ffmpeg(
      [
        '-i', input,
        '-filter_complex',
        `color=c=white:s=${cw}x${ch}[bg];[0:v]scale=${sw}:${sh}:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuvj420p`,
        '-frames:v', '1',
        '-q:v', '2',
        output,
      ],
      signal,
    );
    const size = (await stat(output)).size;
    if (size > limits.maxBytes) throw new MediaError('Character image is larger than 50 MB after conversion');
    return { path: output, info: { width: cw, height: ch, codec: 'mjpeg', sizeBytes: size }, adjustments };
  }

  /**
   * Conforms a clip to Kling's Omni edit limits (short side ≥ 700 px, pixel
   * area, 24–60 fps, aspect 0.4–2, H.264 MP4) and trims it to `maxDurationSec`.
   * Unlike Motion Control, the clip may be longer than one task allows; the
   * caller splits it into parts.
   */
  async normalizeForEdit(input: string, outputDir: string, maxDurationSec: number, signal?: AbortSignal): Promise<NormalizedVideo> {
    const info = await this.inspectVideo(input, signal);
    const limits = KlingLimits.omniVideo;
    if (!(info.durationSec >= limits.minDurationSec)) {
      throw new ValidationError(`The video is ${info.durationSec.toFixed(1)}s long; Kling’s video editing needs at least ${limits.minDurationSec}s.`);
    }
    const aspect = info.width / info.height;
    if (aspect < limits.minAspect || aspect > limits.maxAspect) {
      throw new ValidationError(`The video's shape (${info.width}×${info.height}) is outside what Kling can edit (width:height between 2:5 and 2:1).`);
    }
    const adjustments: string[] = [];
    const trimTo = info.durationSec > maxDurationSec ? maxDurationSec : undefined;
    if (trimTo) adjustments.push(`Trimmed from ${info.durationSec.toFixed(1)}s to ${maxDurationSec}s`);

    let factor = 1;
    const long = Math.max(info.width, info.height);
    const short = Math.min(info.width, info.height);
    const longCap = Math.min(this.config().maxVideoLongSide, limits.maxSide);
    if (long > longCap) factor = longCap / long;
    if (info.width * info.height * factor * factor > limits.maxPixels) factor = Math.sqrt(limits.maxPixels / (info.width * info.height));
    if (short * factor < limits.minSide) factor = limits.minSide / short;
    const width = even(info.width * factor);
    const height = even(info.height * factor);
    if (factor !== 1) adjustments.push(`Rescaled ${info.width}×${info.height} → ${width}×${height}`);

    const fps = info.fps < limits.minFps ? limits.minFps : info.fps > limits.maxFps ? 30 : undefined;
    if (fps) adjustments.push(`Frame rate ${info.fps} → ${fps} fps`);

    const output = path.join(outputDir, 'edit-source.mp4');
    await this.ffmpeg.ffmpeg(
      [
        '-i', input,
        ...(trimTo ? ['-t', String(trimTo)] : []),
        '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', `scale=${width}:${height}:flags=lanczos${fps ? `,fps=${fps}` : ''},format=yuv420p`,
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
        '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart',
        output,
      ],
      signal,
    );
    const normalized = await this.inspectVideo(output, signal);
    normalized.sizeBytes = (await stat(output)).size;
    return { path: output, info: normalized, adjustments };
  }

  /** Splits a duration into the fewest equal parts no longer than `maxPartSec`. */
  static planSegments(durationSec: number, maxPartSec: number): Array<{ startSec: number; durationSec: number }> {
    const count = Math.max(1, Math.ceil(durationSec / maxPartSec - 1e-6));
    const part = durationSec / count;
    return Array.from({ length: count }, (_, i) => {
      const startSec = Math.round(i * part * 1000) / 1000;
      const end = i === count - 1 ? durationSec : Math.round((i + 1) * part * 1000) / 1000;
      return { startSec, durationSec: Math.round((end - startSec) * 1000) / 1000 };
    });
  }

  /** Frame-accurate, silent cut of `[startSec, startSec + durationSec)`. */
  async cutSegment(input: string, startSec: number, durationSec: number, output: string, signal?: AbortSignal): Promise<string> {
    await this.ffmpeg.ffmpeg(
      ['-ss', String(startSec), '-i', input, '-t', String(durationSec), '-map', '0:v:0', '-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output],
      signal,
    );
    return output;
  }

  /** Still frame at `timeSec`, full resolution. */
  async extractFrame(video: string, timeSec: number, output: string, signal?: AbortSignal): Promise<string> {
    await this.ffmpeg.ffmpeg(['-ss', String(Math.max(0, timeSec)), '-i', video, '-frames:v', '1', '-q:v', '2', output], signal);
    return output;
  }

  /**
   * Cuts a relative box (0–1) out of an image, with `padding` (fraction of the
   * box) of context around it, then conforms it to Kling's image rules.
   */
  async cropImage(
    input: string,
    box: { x: number; y: number; width: number; height: number },
    outputDir: string,
    fileName: string,
    padding = 0.12,
    signal?: AbortSignal,
  ): Promise<NormalizedImage> {
    const { width: W, height: H } = await this.inspectImage(input, signal);
    const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
    const x0 = clamp((box.x - box.width * padding) * W, 0, W - 2);
    const y0 = clamp((box.y - box.height * padding) * H, 0, H - 2);
    const x1 = clamp((box.x + box.width * (1 + padding)) * W, x0 + 2, W);
    const y1 = clamp((box.y + box.height * (1 + padding)) * H, y0 + 2, H);
    const raw = path.join(outputDir, `raw-${fileName.replace(/\.[^.]+$/, '')}.png`);
    await this.ffmpeg.ffmpeg(['-i', input, '-vf', `crop=${Math.floor(x1 - x0)}:${Math.floor(y1 - y0)}:${Math.floor(x0)}:${Math.floor(y0)}`, '-frames:v', '1', raw], signal);
    return this.normalizeCharacterImage(raw, outputDir, signal, fileName);
  }

  /**
   * Joins edited parts back into one video at `width`×`height`, optionally
   * laying the original soundtrack (from `audioFrom`) underneath.
   */
  async stitchSegments(parts: string[], output: string, options: { width: number; height: number; fps: number; audioFrom?: string }, signal?: AbortSignal): Promise<string> {
    const { width, height, fps, audioFrom } = options;
    const inputs = parts.flatMap((p) => ['-i', p]);
    const scaled = parts
      .map((_, i) => `[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${i}]`)
      .join(';');
    const concat = `${parts.map((_, i) => `[v${i}]`).join('')}concat=n=${parts.length}:v=1:a=0[v]`;
    await this.ffmpeg.ffmpeg(
      [
        ...inputs,
        ...(audioFrom ? ['-i', audioFrom] : []),
        '-filter_complex', `${scaled};${concat}`,
        '-map', '[v]',
        ...(audioFrom ? ['-map', `${parts.length}:a:0?`, '-c:a', 'aac', '-b:a', '192k', '-shortest'] : ['-an']),
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
        '-movflags', '+faststart',
        output,
      ],
      signal,
    );
    return output;
  }

  /** Full-resolution still of the video's first frame (local path or URL). */
  async extractFirstFrame(video: string, output: string, signal?: AbortSignal): Promise<string> {
    await this.ffmpeg.ffmpeg(['-i', video, '-frames:v', '1', '-q:v', '2', output], signal);
    return output;
  }

  /** Renders a video-editor timeline (see `buildCutRender`); `onProgress` gets 0–1. */
  async renderCut(args: string[], durationSec: number, signal?: AbortSignal, onProgress?: (fraction: number) => void): Promise<void> {
    await this.ffmpeg.ffmpeg(args, signal, onProgress ? (sec) => onProgress(Math.min(1, sec / Math.max(0.1, durationSec))) : undefined);
  }

  async extractPoster(video: string, output: string, signal?: AbortSignal): Promise<string> {
    await this.ffmpeg.ffmpeg(['-ss', '0.5', '-i', video, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '3', output], signal);
    return output;
  }

  private static toVideoInfo(probe: FFprobeResult, input: string): VideoInfo {
    const video = probe.streams.find((s) => s.codec_type === 'video');
    if (!video?.width || !video.height) {
      throw new ValidationError('No video stream found in the motion reference file', { input: path.basename(input) });
    }
    const rotation = Math.abs(
      video.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation ?? Number(video.tags?.rotate ?? 0),
    ) % 180;
    const swap = rotation === 90;
    const duration = Number(probe.format.duration ?? video.duration ?? NaN);
    return {
      durationSec: Number.isFinite(duration) ? duration : 0,
      width: swap ? video.height : video.width,
      height: swap ? video.width : video.height,
      rotation,
      codec: video.codec_name ?? 'unknown',
      container: probe.format.format_name ?? 'unknown',
      fps: parseRate(video.avg_frame_rate ?? video.r_frame_rate),
      hasAudio: probe.streams.some((s) => s.codec_type === 'audio'),
      sizeBytes: probe.format.size ? Number(probe.format.size) : undefined,
    };
  }
}

function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

function parseRate(rate?: string): number {
  if (!rate) return 0;
  const [n, d] = rate.split('/').map(Number);
  return n && d ? Math.round((n / d) * 100) / 100 : 0;
}
