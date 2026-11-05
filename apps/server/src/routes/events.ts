import type { FastifyInstance } from 'fastify';
import type { MotionControlApp } from '@vmc/core';

const HEARTBEAT_MS = 20_000;

/** Server-Sent Events stream of every application event (jobs, characters, settings). */
export function registerEventRoutes(api: FastifyInstance, app: MotionControlApp): void {
  api.get('/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write(`event: ready\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);

    const unsubscribe = app.events.onAny((event, payload) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
}
