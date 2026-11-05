import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MotionControlApp } from '@vmc/core';
import { ApiServer } from './ApiServer.js';

/** Standalone entry point for the web version: `npm run start:web`. */
async function main(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const envFile = path.join(repoRoot, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const app = await MotionControlApp.create({
    dataDir: process.env.VMC_DATA_DIR ?? path.join(repoRoot, '.data'),
  });
  const server = new ApiServer(app, {
    corsOrigins: process.env.CORS_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean),
  });
  await server.listen();
  await app.start();

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    app.logger.info(`Received ${signal}, shutting down gracefully…`);
    await server.close().catch(() => undefined);
    await app.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error('Fatal startup error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
