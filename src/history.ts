import type { Pool, PoolClient } from 'pg';

type Entry = {
  id: string;
  prompt: string;
  result: string;
  cached: boolean;
  createdAt: Date;
};

const fields = 'id, prompt, result, cached, created_at AS "createdAt"';

export async function save(db: Pool | PoolClient, user: string, prompt: string,
                           result: string, cached: boolean) {
  const { rows } = await db.query<Entry>(`
    INSERT INTO generations (user_id, prompt, result, cached)
    VALUES ($1, $2, $3, $4)
    RETURNING ${fields}`, [user, prompt, result, cached]);
  return rows[0];
}

// Millisecond precision in PostgreSQL matches Date.toISOString(). Keep bigint as text.
type Cursor = { time: string; id: string };

export function decodeCursor(value: string): Cursor | null {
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

export function pageQuery(user: string, limit: number, cursor?: Cursor) {
  return {
    text: `SELECT ${fields}
           FROM generations
           WHERE user_id = $1
           ${cursor ? 'AND (created_at, id) < ($3, $4)' : ''}
           ORDER BY created_at DESC, id DESC
           LIMIT $2`,
    values: cursor ? [user, limit + 1, cursor.time, cursor.id] : [user, limit + 1],
  };
}

export async function history(db: Pool, user: string, limit: number, cursor?: Cursor) {
  const { rows } = await db.query<Entry>(pageQuery(user, limit, cursor));
  if (rows.length <= limit) return { items: rows, nextCursor: null };

  rows.pop(); // The extra row tells us another page exists.
  const last = rows[limit - 1];
  const nextCursor = Buffer.from(`${last.createdAt.toISOString()},${last.id}`).toString('base64url');
  return { items: rows, nextCursor };
}
