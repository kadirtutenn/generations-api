import Fastify from 'fastify';
import { generate, ProviderFailed, ProviderTimeout, QuotaExceeded, type Dependencies } from './generate.ts';
import { decodeCursor, history } from './history.ts';

export function buildApp(deps: Dependencies) {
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
    const raw = request.body?.prompt;
    const prompt = typeof raw === 'string' ? raw.trim() : '';
    if (!prompt || [...prompt].length > 2000 || prompt.includes('\0') || !prompt.isWellFormed()) {
      return reply.code(400).send({ error: 'invalid_prompt' });
    }
    try {
      const entry = await generate(deps, request.userId, prompt);
      return reply.code(201).send(entry);
    } catch (error) {
      if (error instanceof QuotaExceeded) return reply.code(429).send({ error: 'quota_exceeded' });
      if (error instanceof ProviderFailed) return reply.code(502).send({ error: 'provider_error' });
      if (error instanceof ProviderTimeout) return reply.code(504).send({ error: 'provider_timeout' });
      throw error;
    }
  });

  type Query = { limit?: string; cursor?: string };
  app.get<{ Querystring: Query }>('/v1/generations', async (request, reply) => {
    const { limit = '20', cursor } = request.query;
    const after = typeof cursor === 'string' ? decodeCursor(cursor) : undefined;
    if (typeof limit !== 'string' || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100 ||
        (cursor !== undefined && !after)) {
      return reply.code(400).send({ error: 'invalid_page' });
    }
    return history(deps.db, request.userId, Number(limit), after ?? undefined);
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, _, reply) => {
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
