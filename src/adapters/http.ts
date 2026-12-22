import Fastify from 'fastify';
import {
  GenerationBusy, InvalidPrompt, ProviderFailed, ProviderTimeout, QuotaExceeded, type Generations,
} from '../core/generations.ts';
import type { Cursor } from '../core/ports.ts';

export function buildApp(service: Generations) {
  const app = Fastify({ bodyLimit: 32 * 1024, requestTimeout: 15_000 });
  app.server.maxConnections = 256;

  app.decorateRequest('userId', '');
  app.addHook('onRequest', async (request, reply) => {
    const header = request.headers['x-user-id'];
    const user = typeof header === 'string' ? header.trim() : '';
    if (!user) return reply.code(401).send({ error: 'missing_user' });
    if (user.length > 256) return reply.code(400).send({ error: 'invalid_user' });
    request.userId = user;
  });

  app.post<{ Body: { prompt?: unknown } }>('/v1/generations', async (request, reply) => {
    const entry = await service.generate(request.userId, request.body?.prompt);
    return reply.code(201).send(entry);
  });

  type Query = { limit?: string; cursor?: string };
  app.get<{ Querystring: Query }>('/v1/generations', async (request, reply) => {
    const { limit = '20', cursor } = request.query;
    const after = typeof cursor === 'string' ? decodeCursor(cursor) : undefined;
    if (typeof limit !== 'string' || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100 ||
        (cursor !== undefined && !after)) {
      return reply.code(400).send({ error: 'invalid_page' });
    }
    const { items, next } = await service.history(request.userId, Number(limit), after ?? undefined);
    const nextCursor = next ? Buffer.from(`${next.time},${next.id}`).toString('base64url') : null;
    return { items, nextCursor };
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, _, reply) => {
    if (error instanceof InvalidPrompt) return reply.code(400).send({ error: 'invalid_prompt' });
    if (error instanceof QuotaExceeded) return reply.code(429).send({ error: 'quota_exceeded' });
    if (error instanceof ProviderFailed) return reply.code(502).send({ error: 'provider_error' });
    if (error instanceof ProviderTimeout) return reply.code(504).send({ error: 'provider_timeout' });
    if (error instanceof GenerationBusy) return reply.code(503).send({ error: 'generation_busy' });
    if (error.statusCode && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: 'invalid_request' });
    }
    console.error(error.message);
    return reply.code(500).send({ error: 'internal_error' });
  });
  return app;
}

declare module 'fastify' {
  interface FastifyRequest { userId: string }
}

function decodeCursor(value: string): Cursor | null {
  if (!/^[\w-]{1,100}$/.test(value)) return null;
  const raw = Buffer.from(value, 'base64url').toString();
  const [time, id] = raw.split(',');
  if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) return null;
  const date = new Date(time);
  if (time.length !== 24 || !Number.isFinite(date.getTime())) return null;
  if (date.toISOString() !== time || date.getUTCFullYear() < 1) return null;
  if (Buffer.from(`${time},${id}`).toString('base64url') !== value) return null;
  return { time, id };
}
