import type { Pool } from 'pg';
import type { Cursor, Entry, GenerationStore } from '../core/ports.ts';

export function postgresStore(db: Pool): GenerationStore {
  return {
    async createWithQuota(user, prompt, limit, produce) {
      // The conditional UPSERT is atomic on its own: concurrent writers recheck the predicate.
      // No transaction spans the provider call, so waiting holds no connection or row lock.
      const claim = await db.query(`
        INSERT INTO daily_usage (user_id, utc_day, used)
        VALUES ($1, (statement_timestamp() AT TIME ZONE 'UTC')::date, 1)
        ON CONFLICT (user_id, utc_day) DO UPDATE
          SET used = daily_usage.used + 1
          WHERE daily_usage.used < $2
        RETURNING utc_day::text AS day`, [user, limit]);
      if (!claim.rowCount) return null;

      try {
        return await save(db, user, prompt, await produce(), false);
      } catch (error) {
        // Refund the day that was charged, even if midnight has passed.
        // A crash before this point loses the slot, but never exceeds the limit.
        await db.query('UPDATE daily_usage SET used = used - 1 WHERE user_id = $1 AND utc_day = $2',
          [user, claim.rows[0].day]);
        throw error;
      }
    },

    saveCached(user, prompt, result) {
      return save(db, user, prompt, result, true);
    },

    async recent(user, count, before) {
      const { rows } = await db.query<Entry>(pageQuery(user, count, before));
      return rows;
    },
  };
}

const fields = 'id, prompt, result, cached, created_at AS "createdAt"';

async function save(db: Pool, user: string, prompt: string, result: string, cached: boolean) {
  const { rows } = await db.query<Entry>(`
    INSERT INTO generations (user_id, prompt, result, cached)
    VALUES ($1, $2, $3, $4)
    RETURNING ${fields}`, [user, prompt, result, cached]);
  return rows[0];
}

export function pageQuery(user: string, limit: number, cursor?: Cursor) {
  return {
    text: `SELECT ${fields}
           FROM generations
           WHERE user_id = $1
           ${cursor ? 'AND (created_at, id) < ($3, $4)' : ''}
           ORDER BY created_at DESC, id DESC
           LIMIT $2`,
    values: cursor ? [user, limit, cursor.time, cursor.id] : [user, limit],
  };
}
