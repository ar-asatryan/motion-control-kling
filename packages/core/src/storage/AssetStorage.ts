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
  /** Verifies credentials and bucket access. */
  check(): Promise<void>;
}
