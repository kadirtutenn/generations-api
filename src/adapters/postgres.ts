import type { Pool, PoolClient } from 'pg';
import type { Cursor, Entry, GenerationStore } from '../core/ports.ts';

export function postgresStore(db: Pool): GenerationStore {
  return {
    async createWithQuota(user, prompt, limit, produce) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        // Concurrent writers wait on this key and recheck the predicate after the winner commits.
        const claim = await client.query(`
          INSERT INTO daily_usage (user_id, utc_day, used)
          VALUES ($1, (statement_timestamp() AT TIME ZONE 'UTC')::date, 1)
          ON CONFLICT (user_id, utc_day) DO UPDATE
            SET used = daily_usage.used + 1
            WHERE daily_usage.used < $2
          RETURNING used`, [user, limit]);
        if (!claim.rowCount) {
          await client.query('ROLLBACK');
          return null;
        }

        const result = await produce();
        const entry = await save(client, user, prompt, result, false);
        await client.query('COMMIT');
        return entry;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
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

async function save(db: Pool | PoolClient, user: string, prompt: string,
                    result: string, cached: boolean) {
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
