import type { FastifyInstance } from 'fastify';
import type { MotionControlApp } from '@vmc/core';

export function registerSystemRoutes(api: FastifyInstance, app: MotionControlApp): void {
  api.get('/health', async () => ({ status: 'ok', time: new Date().toISOString() }));

  api.get('/diagnostics', async () => ({ diagnostics: await app.diagnostics() }));

  api.get('/settings', async () => ({ settings: app.config.toPublic() }));

  api.put('/settings', async (req) => {
    await app.config.update(req.body ?? {});
    return { settings: app.config.toPublic() };
  });
}
