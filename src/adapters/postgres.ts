import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { Pool } from 'pg';
import { GenerationBusy } from '../core/generations.ts';
import type { Cursor, Entry, GenerationStore } from '../core/ports.ts';

const RESERVATION = '10 seconds'; // Outlives the 3 s provider timeout. A crashed request frees its slot.
const WAIT_MS = 4000; // Long enough for every pending generation to settle once.
const today = "(now() AT TIME ZONE 'UTC')::date";

export function postgresStore(db: Pool): GenerationStore {
  // Take a free or expired slot. The primary key lets only one concurrent request win it.
  // Wait while pending generations may still fail. Return null once every slot is charged.
  async function reserve(user: string, limit: number, token: string) {
    const until = performance.now() + WAIT_MS;
    let delay = 20;
    while (true) {
      const claim = await db.query(`
        INSERT INTO quota_slots (user_id, utc_day, slot, token, expires_at)
        SELECT $1, ${today}, slot, $3, now() + $4::interval
        FROM generate_series(1, $2::int) AS slot
        WHERE NOT EXISTS (
          SELECT FROM quota_slots AS q
          WHERE q.user_id = $1 AND q.utc_day = ${today} AND q.slot = slot.slot
            AND (q.expires_at IS NULL OR q.expires_at > now()))
        ORDER BY random() LIMIT 1
        ON CONFLICT (user_id, utc_day, slot) DO UPDATE
          SET token = excluded.token, expires_at = excluded.expires_at
          WHERE quota_slots.expires_at <= now()
        RETURNING utc_day::text AS day, slot`, [user, limit, token, RESERVATION]);
      if (claim.rowCount) return claim.rows[0] as { day: string; slot: number };

      const { rows: [{ charged }] } = await db.query(`
        SELECT count(*)::int AS charged FROM quota_slots
        WHERE user_id = $1 AND utc_day = ${today} AND expires_at IS NULL`, [user]);
      if (charged >= limit) return null;
      if (performance.now() > until) throw new GenerationBusy();

      // Waiters hold no database connection.
      await wait(delay + Math.random() * 10);
      delay = Math.min(delay * 2, 150);
    }
  }

  return {
    async createWithQuota(user, prompt, limit, produce) {
      const token = randomUUID();
      const reserved = await reserve(user, limit, token);
      if (!reserved) return null;
      const key = [user, reserved.day, reserved.slot, token];

      try {
        const result = await produce();
        // One statement charges the slot and saves the entry. The token rejects a reservation
        // that expired and went to another request.
        const { rows } = await db.query<Entry>(`
          WITH charged AS (
            UPDATE quota_slots SET expires_at = NULL
            WHERE user_id = $1 AND utc_day = $2 AND slot = $3 AND token = $4
            RETURNING user_id
          )
          INSERT INTO generations (user_id, prompt, result, cached)
          SELECT user_id, $5, $6, false FROM charged
          RETURNING ${fields}`, [...key, prompt, result]);
        if (!rows.length) throw new Error('Quota reservation expired');
        return rows[0];
      } catch (error) {
        // Keep the original error if the release fails. The reservation expires anyway.
        await db.query(`
          DELETE FROM quota_slots
          WHERE user_id = $1 AND utc_day = $2 AND slot = $3 AND token = $4
            AND expires_at IS NOT NULL`, key).catch(() => {});
        throw error;
      }
    },

    async saveCached(user, prompt, result) {
      const { rows } = await db.query<Entry>(`
        INSERT INTO generations (user_id, prompt, result, cached)
        VALUES ($1, $2, $3, true)
        RETURNING ${fields}`, [user, prompt, result]);
      return rows[0];
    },

    async recent(user, count, before) {
      const { rows } = await db.query<Entry>(pageQuery(user, count, before));
      return rows;
    },
  };
}

const fields = 'id, prompt, result, cached, created_at AS "createdAt"';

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
