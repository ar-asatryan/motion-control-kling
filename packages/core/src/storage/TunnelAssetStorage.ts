import path from 'node:path';
import { ConfigurationError } from '../common/errors.js';
import { findExecutable } from '../common/executables.js';
import type { Logger } from '../common/Logger.js';
import type { TunnelConfig } from '../config/AppConfig.js';
import type { AssetStorage, StoredAsset } from './AssetStorage.js';
import { CloudflaredTunnel, TUNNEL_HOST_SUFFIX } from './CloudflaredTunnel.js';
import { FileShareServer } from './FileShareServer.js';

const KEY_PREFIX = 'tunnel:';
/** Close the tunnel this long after the last share is removed. */
const IDLE_CLOSE_MS = 60_000;

export const CLOUDFLARED_INSTALL_HINT = 'Install it with "brew install cloudflared" (macOS) or from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';

/**
 * Zero-configuration alternative to a cloud bucket: files stay on this machine
 * and are exposed to Kling through a temporary Cloudflare quick tunnel, under
 * random expiring links, only while a job needs them.
 *
 * Links are valid only for the lifetime of this process (a restart gets a new
 * tunnel hostname), which `isUrlUsable` reports so the pipeline re-shares.
 */
export class TunnelAssetStorage implements AssetStorage {
  private readonly server: FileShareServer;
  private readonly tunnel: CloudflaredTunnel;
  private opening?: Promise<string>;
  private idleTimer?: NodeJS.Timeout;
  private readonly logger: Logger;

  constructor(
    private readonly config: () => TunnelConfig,
    logger: Logger,
  ) {
    this.logger = logger.child({ scope: 'tunnel-storage' });
    this.server = new FileShareServer(logger);
    this.tunnel = new CloudflaredTunnel(logger);
  }

  get binaryPath(): string | undefined {
    return findExecutable('cloudflared', this.config().cloudflaredPath);
  }

  get isConfigured(): boolean {
    return this.config().enabled && this.binaryPath !== undefined;
  }

  async upload(localPath: string, _key: string, contentType: string): Promise<StoredAsset> {
    const origin = await this.ensureOpen();
    clearTimeout(this.idleTimer);
    const handle = this.server.share(localPath, contentType, path.basename(localPath), this.config().shareTtlSeconds * 1_000);
    this.logger.info('Shared file through tunnel', { file: path.basename(localPath) });
    return { key: `${KEY_PREFIX}${handle.token}`, url: `${origin}${handle.urlPath}`, expiresAt: handle.expiresAt };
  }

  async remove(key: string): Promise<void> {
    if (!key.startsWith(KEY_PREFIX)) return;
    this.server.revoke(key.slice(KEY_PREFIX.length));
    this.scheduleIdleClose();
  }

  async check(): Promise<void> {
    if (!this.config().enabled) throw new ConfigurationError('The Cloudflare tunnel is disabled (STORAGE_TUNNEL=false).');
    if (!this.binaryPath) throw new ConfigurationError(`cloudflared is not installed. ${CLOUDFLARED_INSTALL_HINT}`);
  }

  owns(url: string): boolean {
    try {
      return new URL(url).hostname.endsWith(TUNNEL_HOST_SUFFIX);
    } catch {
      return false;
    }
  }

  isUrlUsable(url: string): boolean {
    if (!this.owns(url)) return true;
    const origin = this.tunnel.url;
    if (!origin || !url.startsWith(`${origin}/`)) return false;
    const token = /\/s\/([A-Za-z0-9_-]+)\//.exec(url)?.[1];
    return Boolean(token && this.server.isShared(token));
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    await this.tunnel.close();
    await this.server.stop();
  }

  /** Starts the share server and tunnel once; concurrent callers share the same attempt. */
  private ensureOpen(): Promise<string> {
    const live = this.tunnel.url;
    if (live) return Promise.resolve(live);
    this.opening ??= (async () => {
      await this.check();
      const port = await this.server.start();
      return this.tunnel.open(this.binaryPath!, port);
    })().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  private scheduleIdleClose(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.server.activeShares > 0) return;
      this.logger.info('No files shared any more; closing tunnel');
      void this.close();
    }, IDLE_CLOSE_MS);
    this.idleTimer.unref();
  }
}
