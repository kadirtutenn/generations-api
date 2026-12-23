import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { GenerationBusy } from '../core/generations.ts';
import type { Entry, ResultCache } from '../core/ports.ts';
import { createClient } from '@redis/client';

export function createRedisClient() {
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

type Redis = ReturnType<typeof createRedisClient>;

// A connected but unresponsive Redis can stall even after a command was sent.
// Give the whole operation a deadline. The client also caps outstanding commands.
async function bestEffort<T>(operation: Promise<T>) {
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

const LEASE_MS = 10_000; // Covers a wait for quota followed by a provider timeout.
const WAIT_MS = LEASE_MS + 500; // Allow one takeover after a crash.
const RESULT_SECONDS = 600;

// Read and elect atomically so a late arrival cannot miss a just-published result.
// A string is a hit, 1 means owner, 0 means another request is producing.
const join = `
  local result = redis.call('GET', KEYS[1])
  if result then return result end
  if redis.call('SET', KEYS[2], ARGV[1], 'NX', 'PX', ARGV[2]) then return 1 end
  return 0
`;

// An expired owner must neither publish nor release a successor's lease.
const finish = `
  if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
  if ARGV[3] then redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[2]) end
  return redis.call('DEL', KEYS[2])
`;

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function keysFor(user: string, normalized: string) {
  const result = 'generation:v1:' + hash(normalized);
  return [result, result + ':owner:' + hash(user)];
}

export function redisCache(redis: Redis): ResultCache {
  return {
    async getOrCreate(user, normalized, create) {
      const keys = keysFor(user, normalized);
      const token = randomUUID();
      const until = performance.now() + WAIT_MS;
      let delay = 20;
      while (performance.now() < until) {
        const state = await bestEffort(redis.eval(join, { keys, arguments: [token, String(LEASE_MS)] }));
        if (typeof state === 'string') return { kind: 'hit', result: state };

        // Redis is optional. PostgreSQL still enforces the daily limit.
        if (state === null) return { kind: 'created', entry: await create() };

        if (state === 1) {
          let entry: Entry | undefined;
          try {
            entry = await create();
            return { kind: 'created', entry };
          } finally {
            const args = [token, String(RESULT_SECONDS)];
            if (entry) args.push(entry.result);
            await bestEffort(redis.eval(finish, { keys, arguments: args }));
          }
        }

        // Waiters hold no database connection. A crashed owner's lease expires.
        await wait(delay + Math.random() * 10);
        delay = Math.min(delay * 2, 150);
      }
      throw new GenerationBusy();
    },
  };
}
