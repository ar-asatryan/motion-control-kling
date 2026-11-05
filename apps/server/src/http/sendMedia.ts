import path from 'node:path';
import type { FastifyReply } from 'fastify';
import { NotFoundError } from '@vmc/core';

/** Streams a file from inside the data directory with range support. */
export function sendMedia(reply: FastifyReply, dataDir: string, absolutePath: string | undefined, downloadName?: string): FastifyReply {
  if (!absolutePath) throw new NotFoundError('Media', 'requested asset');
  const relative = path.relative(dataDir, absolutePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new NotFoundError('Media', 'requested asset');
  if (downloadName) {
    // ASCII fallback plus RFC 5987 UTF-8 name so titles like "Hero × Dance" survive.
    const ascii = downloadName.replace(/[^\w.\- ]+/g, '').replace(/\s+/g, ' ').trim() || 'download';
    void reply.header('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
  }
  return reply.header('Cache-Control', 'no-cache').sendFile(relative, dataDir);
}
