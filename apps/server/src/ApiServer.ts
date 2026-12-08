import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { AppError, type MotionControlApp } from '@vmc/core';
import { registerCharacterRoutes } from './routes/characters.js';
import { registerEventRoutes } from './routes/events.js';
import { registerGptRoutes } from './routes/gpt.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerLocationRoutes } from './routes/locations.js';
import { registerSystemRoutes } from './routes/system.js';

export interface ApiServerOptions {
  host?: string;
  port?: number;
  /** Directory containing the built web UI; served at `/` when present. */
  webDistDir?: string;
  /** Allow cross-origin requests (only needed when the UI is served from another origin). */
  corsOrigins?: string[];
}

/**
 * HTTP transport over the core application: REST resources, file uploads,
 * media streaming (with HTTP range support) and a Server-Sent Events feed.
 * Used standalone for the web version and embedded inside Electron for desktop.
 */
export class ApiServer {
  readonly fastify: FastifyInstance;
  private address?: string;

  constructor(
    private readonly app: MotionControlApp,
    private readonly options: ApiServerOptions = {},
  ) {
    this.fastify = Fastify({
      logger: false,
      bodyLimit: 2 * 1024 * 1024,
      // Long-lived SSE streams would otherwise keep close() waiting forever.
      forceCloseConnections: true,
    });
  }

  static defaultWebDistDir(): string {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  }

  get url(): string {
    if (!this.address) throw new Error('Server is not listening');
    return this.address;
  }

  async listen(): Promise<string> {
    await this.configure();
    const config = this.app.config.get().server;
    this.address = await this.fastify.listen({
      host: this.options.host ?? config.host,
      port: this.options.port ?? config.port,
    });
    // Normalise IPv6 / wildcard hosts to a browsable URL.
    this.address = this.address.replace('[::1]', 'localhost').replace('0.0.0.0', 'localhost');
    this.app.logger.info(`API listening on ${this.address}`);
    return this.address;
  }

  async close(): Promise<void> {
    await this.fastify.close();
  }

  private async configure(): Promise<void> {
    const f = this.fastify;
    const dataDir = this.app.dataDir;

    if (this.options.corsOrigins?.length) {
      await f.register(cors, { origin: this.options.corsOrigins });
    }

    await f.register(multipart, {
      // Routes cap their own file count (readMultipart's maxFiles); edits take up to 10 images.
      limits: { fileSize: this.app.config.get().server.maxUploadBytes, files: 120, fields: 20 },
    });

    // Media files are served from the data directory via reply.sendFile (range requests supported).
    await f.register(fastifyStatic, { root: dataDir, serve: false });

    f.setErrorHandler((raw, request, reply) => {
      const error = toAppError(raw);
      if (error.httpStatus >= 500) this.app.logger.error(`${request.method} ${request.url} failed`, { error: error.message });
      void reply.status(error.httpStatus).send({ error: error.toJSON() });
    });

    await f.register(
      async (api) => {
        registerSystemRoutes(api, this.app);
        registerJobRoutes(api, this.app);
        registerCharacterRoutes(api, this.app);
        registerLocationRoutes(api, this.app);
        registerGptRoutes(api, this.app);
        registerEventRoutes(api, this.app);
      },
      { prefix: '/api' },
    );

    const webDist = this.options.webDistDir ?? ApiServer.defaultWebDistDir();
    if (existsSync(path.join(webDist, 'index.html'))) {
      await f.register(fastifyStatic, { root: webDist, prefix: '/', decorateReply: false, wildcard: false });
      // Single-page app fallback for client-side routes.
      f.setNotFoundHandler((request, reply) => {
        if (request.method === 'GET' && !request.url.startsWith('/api/')) {
          return reply.sendFile('index.html', webDist);
        }
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Route ${request.method} ${request.url} not found` } });
      });
    } else {
      this.app.logger.warn(`Web UI not built (${webDist}); serving API only. Run "npm run build" or use the Vite dev server.`);
    }
  }
}

/** Framework-level client errors (malformed JSON, payload too large, …) keep their status code. */
class HttpClientError extends AppError {
  constructor(
    message: string,
    private readonly status: number,
  ) {
    super(message, status === 404 ? 'NOT_FOUND' : 'VALIDATION');
  }

  override get httpStatus(): number {
    return this.status;
  }
}

function toAppError(raw: unknown): AppError {
  if (raw instanceof AppError) return raw;
  const fastifyError = raw as { statusCode?: number; message?: string };
  if (fastifyError?.statusCode && fastifyError.statusCode < 500) {
    return new HttpClientError(fastifyError.message ?? 'Bad request', fastifyError.statusCode);
  }
  return AppError.from(raw);
}
