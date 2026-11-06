import { spawn, type ChildProcess } from 'node:child_process';
import { sleep } from '../common/async.js';
import { StorageError } from '../common/errors.js';
import type { Logger } from '../common/Logger.js';
import { HEALTH_PATH } from './FileShareServer.js';

const URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const URL_TIMEOUT_MS = 45_000;
const READY_TIMEOUT_MS = 30_000;

export const TUNNEL_HOST_SUFFIX = '.trycloudflare.com';

/**
 * A Cloudflare "quick tunnel" (`cloudflared tunnel --url …`): gives a local
 * port a random public https://*.trycloudflare.com address. No Cloudflare
 * account or configuration is needed. One process per tunnel.
 */
export class CloudflaredTunnel {
  private child?: ChildProcess;
  private publicUrl?: string;
  private readonly logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger.child({ scope: 'tunnel' });
  }

  /** Public origin while the tunnel process is alive. */
  get url(): string | undefined {
    return this.child && this.child.exitCode === null ? this.publicUrl : undefined;
  }

  async open(binary: string, localPort: number): Promise<string> {
    await this.close();
    this.logger.info('Opening Cloudflare quick tunnel', { localPort });
    const child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${localPort}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;

    const tail: string[] = [];
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => fail(new StorageError(`cloudflared did not report a tunnel URL within ${URL_TIMEOUT_MS / 1000}s`, { output: tail.join('\n') })), URL_TIMEOUT_MS);
      const onData = (chunk: Buffer): void => {
        const text = chunk.toString();
        tail.push(...text.split('\n').filter(Boolean));
        tail.splice(0, Math.max(0, tail.length - 20));
        const found = URL_PATTERN.exec(text)?.[0];
        if (found) {
          clearTimeout(timer);
          resolve(found);
        }
      };
      const fail = (error: Error): void => {
        clearTimeout(timer);
        child.kill('SIGTERM');
        reject(error);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('error', (error) => fail(new StorageError(`Could not start cloudflared: ${error.message}`, undefined, { cause: error })));
      child.once('exit', (code) => fail(new StorageError(`cloudflared exited (code ${code ?? 'signal'}) before the tunnel was ready`, { output: tail.join('\n') })));
    });

    child.removeAllListeners('exit');
    child.once('exit', (code) => {
      if (this.child === child) {
        this.logger.warn('Cloudflare tunnel closed', { code });
        this.child = undefined;
        this.publicUrl = undefined;
      }
    });
    this.publicUrl = url;
    await this.waitUntilReachable(url);
    this.logger.info('Cloudflare tunnel ready', { url });
    return url;
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.publicUrl = undefined;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  /**
   * New quick-tunnel hostnames take a few seconds to resolve and route. Probe
   * end to end so Kling is not handed a URL that 404s/530s on its first fetch.
   * Our own DNS lookups can lag behind Kling's, so a timeout is only a warning.
   */
  private async waitUntilReachable(url: string): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${url}${HEALTH_PATH}`, { signal: AbortSignal.timeout(5_000) });
        if (response.ok) return;
      } catch {
        // DNS not propagated / edge not routing yet
      }
      await sleep(1_000);
    }
    this.logger.warn('Tunnel health check did not pass yet; continuing anyway', { url });
  }
}
