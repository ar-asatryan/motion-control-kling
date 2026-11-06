import { ConfigurationError } from '../common/errors.js';
import type { AssetStorage, StoredAsset, UploadsStatus } from './AssetStorage.js';
import type { S3AssetStorage } from './S3AssetStorage.js';
import { CLOUDFLARED_INSTALL_HINT, type TunnelAssetStorage } from './TunnelAssetStorage.js';

/**
 * Chooses where local media is published for Kling:
 *  1. an S3-compatible bucket, when configured (most robust);
 *  2. otherwise a Cloudflare quick tunnel, when `cloudflared` is installed.
 * Removal and URL checks are routed by ownership, so switching backends while
 * jobs are in flight is safe.
 */
export class AssetStorageRouter implements AssetStorage {
  constructor(
    private readonly s3: S3AssetStorage,
    private readonly tunnel: TunnelAssetStorage,
    private readonly tunnelEnabled: () => boolean,
  ) {}

  get active(): AssetStorage | undefined {
    if (this.s3.isConfigured) return this.s3;
    if (this.tunnel.isConfigured) return this.tunnel;
    return undefined;
  }

  get isConfigured(): boolean {
    return this.active !== undefined;
  }

  /** Images can always be sent inline, so only use storage for them when it is a real bucket. */
  get hostsImages(): boolean {
    return this.active === this.s3;
  }

  get status(): UploadsStatus {
    const active = this.active;
    return {
      via: active === this.s3 ? 's3' : active === this.tunnel ? 'tunnel' : 'none',
      tunnel: { enabled: this.tunnelEnabled(), installed: this.tunnel.binaryPath !== undefined },
    };
  }

  upload(localPath: string, key: string, contentType: string, signal?: AbortSignal): Promise<StoredAsset> {
    const active = this.active;
    if (!active) {
      throw new ConfigurationError(
        `Kling needs a public URL for the motion video. Either install cloudflared to share it through a temporary secure tunnel (${CLOUDFLARED_INSTALL_HINT}), configure an S3-compatible bucket in Settings, or submit the video as a URL.`,
      );
    }
    return active.upload(localPath, key, contentType, signal);
  }

  remove(key: string): Promise<void> {
    return key.startsWith('tunnel:') ? this.tunnel.remove(key) : this.s3.remove(key);
  }

  async check(): Promise<void> {
    if (this.s3.isConfigured) return this.s3.check();
    return this.tunnel.check();
  }

  isUrlUsable(url: string): boolean {
    return this.tunnel.owns(url) ? this.tunnel.isUrlUsable(url) : this.s3.isUrlUsable(url);
  }

  close(): Promise<void> {
    return this.tunnel.close();
  }
}
