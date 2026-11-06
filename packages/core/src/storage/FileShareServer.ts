import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pipeline } from 'node:stream/promises';
import type { Logger } from '../common/Logger.js';

interface Share {
  path: string;
  contentType: string;
  expiresAt: number;
}

export interface ShareHandle {
  token: string;
  /** Path to append to the server's (or tunnel's) origin. */
  urlPath: string;
  expiresAt: number;
}

/** Path the tunnel probes to confirm it is routing traffic end to end. */
export const HEALTH_PATH = '/healthz';

/**
 * Minimal, deliberately separate HTTP server used to expose individual files to
 * a remote provider. It never serves the application API: the only reachable
 * resources are files explicitly shared under an unguessable, expiring token.
 * Bound to 127.0.0.1; the tunnel connects to it locally.
 */
export class FileShareServer {
  private server?: Server;
  private readonly shares = new Map<string, Share>();
  private readonly logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger.child({ scope: 'file-share' });
  }

  get port(): number | undefined {
    return (this.server?.address() as AddressInfo | null)?.port;
  }

  /** Number of shares that have not expired yet. */
  get activeShares(): number {
    this.purgeExpired();
    return this.shares.size;
  }

  async start(): Promise<number> {
    if (this.port) return this.port;
    const server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.logger.debug('File share server listening', { port: this.port });
    return this.port!;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  share(filePath: string, contentType: string, fileName: string, ttlMs: number): ShareHandle {
    const token = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + ttlMs;
    this.shares.set(token, { path: filePath, contentType, expiresAt });
    return { token, urlPath: `/s/${token}/${encodeURIComponent(fileName)}`, expiresAt };
  }

  revoke(token: string): void {
    this.shares.delete(token);
  }

  isShared(token: string): boolean {
    const share = this.shares.get(token);
    return Boolean(share && share.expiresAt > Date.now());
  }

  private purgeExpired(): void {
    const now = Date.now();
    for (const [token, share] of this.shares) if (share.expiresAt <= now) this.shares.delete(token);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (method !== 'GET' && method !== 'HEAD') return end(res, 405, { Allow: 'GET, HEAD' });
    if (pathname === HEALTH_PATH) return end(res, 200, { 'Content-Type': 'text/plain' }, 'ok');

    const match = /^\/s\/([A-Za-z0-9_-]+)\/[^/]+$/.exec(pathname);
    const token = match?.[1];
    const share = token ? this.shares.get(token) : undefined;
    if (!token || !share || share.expiresAt <= Date.now()) return end(res, 404);

    let size: number;
    try {
      size = (await stat(share.path)).size;
    } catch {
      return end(res, 404);
    }

    const range = parseRange(req.headers.range, size);
    if (range === 'invalid') return end(res, 416, { 'Content-Range': `bytes */${size}` });
    const [start, endByte] = range ?? [0, size - 1];
    const headers: Record<string, string | number> = {
      'Content-Type': share.contentType,
      'Content-Length': endByte - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${endByte}/${size}`;
    res.writeHead(range ? 206 : 200, headers);

    this.logger.info('Serving shared file to remote client', { method, range: req.headers.range ?? 'full', bytes: endByte - start + 1 });
    if (method === 'HEAD' || size === 0) return void res.end();
    try {
      await pipeline(createReadStream(share.path, { start, end: endByte }), res);
    } catch (error) {
      // Remote clients routinely abort partial downloads; nothing to recover.
      this.logger.debug('Shared file stream ended early', { error: (error as Error).message });
    }
  }
}

function end(res: ServerResponse, status: number, headers: Record<string, string> = {}, body?: string): void {
  res.writeHead(status, headers);
  res.end(body);
}

/** Parses a single `bytes=` range. Returns undefined for no/unsupported header. */
function parseRange(header: string | undefined, size: number): [number, number] | 'invalid' | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return undefined; // multi-range or unknown unit: serve the whole file
  const [, rawStart = '', rawEnd = ''] = match;
  let start: number;
  let endByte: number;
  if (rawStart === '') {
    if (rawEnd === '') return 'invalid';
    start = Math.max(0, size - Number(rawEnd));
    endByte = size - 1;
  } else {
    start = Number(rawStart);
    endByte = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (start > endByte || start >= size) return 'invalid';
  return [start, endByte];
}
