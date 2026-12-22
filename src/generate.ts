import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { bestEffort, type Cache } from './cache.ts';
import { save } from './history.ts';
import type { AiProvider } from './provider.ts';

export type Dependencies = {
  db: Pool;
  cache: Cache;
  provider: AiProvider;
  timeoutMs?: number;
};

export class QuotaExceeded extends Error {}
export class ProviderFailed extends Error {}
export class ProviderTimeout extends Error {}

async function callProvider(provider: AiProvider, normalized: string, timeoutMs = 3000) {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(new ProviderTimeout());
    controller.abort();
  }, timeoutMs);
  try {
    return await Promise.race([provider.generate(normalized, controller.signal), deadline.promise]);
  } catch (error) {
    if (error instanceof ProviderTimeout) throw error;
    throw new ProviderFailed('Provider failed', { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

async function onMiss({ db, provider, timeoutMs }: Dependencies, user: string,
                      prompt: string, normalized: string) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Concurrent writers wait on this key and recheck the predicate after the winner commits.
    const claim = await client.query(`
      INSERT INTO daily_usage (user_id, utc_day, used)
      VALUES ($1, (statement_timestamp() AT TIME ZONE 'UTC')::date, 1)
      ON CONFLICT (user_id, utc_day) DO UPDATE
        SET used = daily_usage.used + 1
        WHERE daily_usage.used < 5
      RETURNING used`, [user]);
    if (!claim.rowCount) throw new QuotaExceeded();

    const result = await callProvider(provider, normalized, timeoutMs);
    const entry = await save(client, user, prompt, result, false);
    await client.query('COMMIT');
    return entry;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function generate(deps: Dependencies, user: string, prompt: string) {
  const normalized = prompt.toLowerCase().replace(/\s+/gu, ' ');
  const key = 'generation:v1:' + createHash('sha256').update(normalized).digest('hex');
  const hit = await bestEffort(deps.cache.get(key));
  if (hit !== null) return save(deps.db, user, prompt, hit, true);

  const entry = await onMiss(deps, user, prompt, normalized);
  // Never publish an uncommitted result. Redis failures cannot undo a committed generation.
  await bestEffort(deps.cache.set(key, entry.result, { EX: 600 }));
  return entry;
}
