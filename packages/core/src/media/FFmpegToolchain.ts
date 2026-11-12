import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { CancelledError, ConfigurationError, MediaError } from '../common/errors.js';
import type { Logger } from '../common/Logger.js';
import type { MediaConfig } from '../config/AppConfig.js';

export interface FFprobeStream {
  index: number;
  codec_type: 'video' | 'audio' | 'subtitle' | 'data' | string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  tags?: Record<string, string>;
  side_data_list?: Array<{ side_data_type?: string; rotation?: number }>;
}

export interface FFprobeResult {
  streams: FFprobeStream[];
  format: { format_name?: string; duration?: string; size?: string; bit_rate?: string };
}

interface ResolvedBinaries {
  ffmpeg: string;
  ffprobe: string;
}

/** Locations checked when the binaries are not on PATH (GUI apps on macOS get a minimal PATH). */
const FALLBACK_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/opt/local/bin'];

/** Locates and executes ffmpeg / ffprobe. */
export class FFmpegToolchain {
  private resolved?: Promise<ResolvedBinaries>;
  private readonly logger: Logger;

  constructor(
    private readonly config: () => MediaConfig,
    logger: Logger,
  ) {
    this.logger = logger.child({ scope: 'ffmpeg' });
  }

  binaries(): Promise<ResolvedBinaries> {
    this.resolved ??= this.resolve().catch((error: unknown) => {
      this.resolved = undefined;
      throw error;
    });
    return this.resolved;
  }

  async version(): Promise<string> {
    const { ffmpeg } = await this.binaries();
    const out = await this.exec(ffmpeg, ['-hide_banner', '-version']);
    return out.split('\n')[0]?.trim() ?? 'unknown';
  }

  async probe(input: string, signal?: AbortSignal): Promise<FFprobeResult> {
    const { ffprobe } = await this.binaries();
    const out = await this.exec(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input], signal);
    try {
      return JSON.parse(out) as FFprobeResult;
    } catch (error) {
      throw new MediaError('ffprobe returned unreadable output', { input }, { cause: error });
    }
  }

  /** Runs ffmpeg; `onProgress` receives the seconds of output written so far. */
  async ffmpeg(args: string[], signal?: AbortSignal, onProgress?: (seconds: number) => void): Promise<void> {
    const { ffmpeg } = await this.binaries();
    const progress = onProgress ? ['-progress', 'pipe:1', '-nostats'] : [];
    let pending = '';
    const onStdout = onProgress
      ? (chunk: Buffer) => {
          pending += chunk.toString();
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            const match = /^out_time_us=(\d+)/.exec(line.trim());
            if (match) onProgress(Number(match[1]) / 1e6);
          }
        }
      : undefined;
    await this.exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...progress, ...args], signal, onStdout);
  }

  private exec(binary: string, args: string[], signal?: AbortSignal, onStdout?: (chunk: Buffer) => void): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(binary, args, { signal, stdio: ['ignore', 'pipe', 'pipe'] });
      const stdout: Buffer[] = [];
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (onStdout ? onStdout(chunk) : stdout.push(chunk)));
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4_000);
      });
      child.on('error', (error) => {
        if (signal?.aborted) reject(new CancelledError('Media processing was cancelled', { cause: error }));
        else reject(new MediaError(`Failed to run ${path.basename(binary)}: ${error.message}`, undefined, { cause: error }));
      });
      child.on('close', (code) => {
        if (code === 0) return resolve(Buffer.concat(stdout).toString('utf8'));
        if (signal?.aborted) return reject(new CancelledError('Media processing was cancelled'));
        this.logger.warn(`${path.basename(binary)} exited with ${code}`, { stderr: stderr.trim().slice(-500) });
        reject(new MediaError(`${path.basename(binary)} failed: ${lastLine(stderr) || `exit code ${code}`}`, { exitCode: code }));
      });
    });
  }

  private async resolve(): Promise<ResolvedBinaries> {
    const c = this.config();
    const ffmpeg = c.ffmpegPath ?? (await findOnPath('ffmpeg'));
    const ffprobe = c.ffprobePath ?? (ffmpeg ? path.join(path.dirname(ffmpeg), 'ffprobe') : await findOnPath('ffprobe'));
    if (!ffmpeg || !ffprobe || !(await isExecutable(ffprobe))) {
      throw new ConfigurationError('ffmpeg/ffprobe not found. Install with `brew install ffmpeg` or set FFMPEG_PATH / FFPROBE_PATH.');
    }
    this.logger.info('Using ffmpeg toolchain', { ffmpeg, ffprobe });
    return { ffmpeg, ffprobe };
  }
}

async function findOnPath(name: string): Promise<string | undefined> {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), ...FALLBACK_DIRS];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function lastLine(text: string): string {
  return text.trim().split('\n').filter(Boolean).pop()?.trim() ?? '';
}
