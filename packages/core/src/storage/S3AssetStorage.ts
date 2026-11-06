import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ConfigurationError, StorageError } from '../common/errors.js';
import type { Logger } from '../common/Logger.js';
import type { StorageConfig } from '../config/AppConfig.js';
import type { AssetStorage, StoredAsset } from './AssetStorage.js';

/**
 * S3-compatible storage (AWS S3, Cloudflare R2, MinIO, Backblaze B2 …).
 * Returns presigned GET URLs, or public URLs when `publicBaseUrl` is set.
 * The S3 client is rebuilt transparently whenever the settings change.
 */
export class S3AssetStorage implements AssetStorage {
  private client?: S3Client;
  private clientFingerprint?: string;
  private readonly logger: Logger;

  constructor(
    private readonly config: () => StorageConfig,
    logger: Logger,
  ) {
    this.logger = logger.child({ scope: 'storage' });
  }

  get isConfigured(): boolean {
    const c = this.config();
    return Boolean(c.bucket && c.accessKeyId && c.secretAccessKey);
  }

  async upload(localPath: string, key: string, contentType: string, signal?: AbortSignal): Promise<StoredAsset> {
    const config = this.config();
    const client = this.getClient();
    const fullKey = `${config.keyPrefix.replace(/\/$/, '')}/${key}`;
    const { size } = await stat(localPath);
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: fullKey,
          Body: createReadStream(localPath),
          ContentLength: size,
          ContentType: contentType,
        }),
        { abortSignal: signal },
      );
    } catch (error) {
      throw new StorageError(`Upload to bucket "${config.bucket}" failed: ${(error as Error).message}`, { key: fullKey }, { cause: error });
    }
    this.logger.info('Uploaded asset', { key: fullKey, bytes: size });

    if (config.publicBaseUrl) {
      return { key: fullKey, url: `${config.publicBaseUrl.replace(/\/$/, '')}/${fullKey.split('/').map(encodeURIComponent).join('/')}` };
    }
    const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: config.bucket, Key: fullKey }), {
      expiresIn: config.urlTtlSeconds,
    });
    return { key: fullKey, url, expiresAt: Date.now() + config.urlTtlSeconds * 1_000 };
  }

  async remove(key: string): Promise<void> {
    if (!this.isConfigured) return;
    try {
      await this.getClient().send(new DeleteObjectCommand({ Bucket: this.config().bucket, Key: key }));
    } catch (error) {
      this.logger.warn('Failed to delete remote asset', { key, error: (error as Error).message });
    }
  }

  /** Presigned/public bucket URLs survive restarts; expiry is tracked by the caller. */
  isUrlUsable(_url: string): boolean {
    return true;
  }

  async check(): Promise<void> {
    try {
      await this.getClient().send(new HeadBucketCommand({ Bucket: this.config().bucket }));
    } catch (error) {
      if (error instanceof ConfigurationError) throw error;
      throw new StorageError(`Cannot access bucket "${this.config().bucket}": ${(error as Error).message}`, undefined, { cause: error });
    }
  }

  private getClient(): S3Client {
    const c = this.config();
    if (!this.isConfigured) {
      throw new ConfigurationError(
        'Cloud storage is not configured. Kling needs a public URL for the motion video — configure an S3-compatible bucket in Settings, or submit the video as a URL.',
      );
    }
    const fingerprint = [c.endpoint, c.region, c.bucket, c.accessKeyId, c.secretAccessKey, c.forcePathStyle].join('|');
    if (!this.client || this.clientFingerprint !== fingerprint) {
      this.client?.destroy();
      this.client = new S3Client({
        region: c.region,
        endpoint: c.endpoint,
        forcePathStyle: c.forcePathStyle,
        credentials: { accessKeyId: c.accessKeyId!, secretAccessKey: c.secretAccessKey! },
      });
      this.clientFingerprint = fingerprint;
    }
    return this.client;
  }
}
