import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { pageQuery } from '../src/adapters/postgres.ts';

const db = new Pool({ connectionString: process.env.DATABASE_URL });
const user = 'seed-' + randomUUID();
try {
  // Ten rows per millisecond exercise the same timestamp tie-breaker as the API.
  await db.query(`
    INSERT INTO generations (user_id, prompt, result, cached, created_at)
    SELECT $1, 'example', 'Sonuç: example', true,
           timestamptz '2026-01-01 00:00:00+00' + (n / 10) * interval '1 millisecond'
    FROM generate_series(0, 99999) AS n`, [user]);
  await db.query('ANALYZE generations');
  console.log('100,000 rows for', user);
  const page = pageQuery(user, 21, { time: '2026-01-01T00:00:01.000Z', id: '1' });
  const plan = await db.query('EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ' + page.text, page.values);
  for (const row of plan.rows) console.log(row['QUERY PLAN']);
} finally {
  await db.end();
}
