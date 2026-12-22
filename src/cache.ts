import { createClient } from '@redis/client';

export function createCache() {
  const redis = createClient({
    url: process.env.REDIS_URL,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 256,
    commandOptions: { timeout: 150 },
    socket: { connectTimeout: 1_000 },
  });
  redis.on('error', error => console.warn('Redis:', error.message));
  return redis;
}

export type Cache = ReturnType<typeof createCache>;

// A connected but unresponsive Redis can stall even after a command was sent.
// Give the whole operation a deadline. The client also caps outstanding commands.
export async function bestEffort<T>(operation: Promise<T>) {
  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(() => deadline.resolve(null), 150);
  try {
    return await Promise.race([operation, deadline.promise]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
