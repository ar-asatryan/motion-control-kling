export interface StoredAsset {
  key: string;
  /** URL a third-party service (Kling) can fetch the asset from. */
  url: string;
  /** Epoch ms after which `url` stops working (undefined = permanent). */
  expiresAt?: number;
}

/**
 * Publishes local files at URLs reachable by remote AI providers.
 * Kling requires the motion reference video as a URL, so local uploads must be
 * hosted somewhere first.
 */
export interface AssetStorage {
  readonly isConfigured: boolean;
  upload(localPath: string, key: string, contentType: string, signal?: AbortSignal): Promise<StoredAsset>;
  remove(key: string): Promise<void>;
  /** Verifies the backend is usable (credentials, bucket, binaries…). */
  check(): Promise<void>;
  /**
   * Whether a URL this storage handed out earlier still works. URLs that do not
   * belong to this storage (e.g. a user-supplied video URL) count as usable.
   */
  isUrlUsable(url: string): boolean;
}

/** How local video uploads reach Kling — surfaced to the UI. */
export interface UploadsStatus {
  /** Backend that will host uploads right now. */
  via: 's3' | 'tunnel' | 'none';
  tunnel: {
    enabled: boolean;
    /** `cloudflared` binary found on this machine. */
    installed: boolean;
  };
}
