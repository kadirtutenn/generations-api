import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import { buildApp } from '../src/app.ts';
import { createCache } from '../src/cache.ts';
import { generate } from '../src/generate.ts';
import type { AiProvider } from '../src/provider.ts';

const url = '/v1/generations';
const calls: string[] = [];
const provider: AiProvider = {
  async generate(prompt, signal) {
    calls.push(prompt);
    if (prompt.startsWith('error')) throw new Error('test failure');
    if (prompt.startsWith('timeout')) await wait(500, undefined, { signal });
    await wait(3);
    return 'Sonuç: ' + prompt;
  },
};

function instance() {
  const db = new Pool({ connectionString: process.env.DATABASE_URL });
  const cache = createCache();
  const app = buildApp({ db, cache, provider, timeoutMs: 80 });
  return { db, cache, app };
}

const first = instance();
const second = instance();
const { db, app } = first;
before(async () => {
  await Promise.all([first.cache.connect(), second.cache.connect()]);
});
after(async () => {
  for (const server of [first, second]) {
    await server.app.close();
    server.cache.destroy();
    await server.db.end();
  }
});

function post(user: string, prompt: unknown, server = app) {
  return server.inject({ method: 'POST', url, headers: { 'x-user-id': user }, payload: { prompt } });
}

async function counts(user: string) {
  const { rows } = await db.query(`
    SELECT (SELECT count(*)::int FROM generations WHERE user_id = $1) AS entries,
           (SELECT coalesce(sum(used), 0)::int FROM daily_usage WHERE user_id = $1
             AND utc_day = (now() AT TIME ZONE 'UTC')::date) AS used`, [user]);
  return rows[0];
}

test('ten cold requests across two instances share five slots, then a hit is still free', async () => {
  const user = randomUUID();
  const start = calls.length;
  const responses = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    post(user, user + i, i % 2 ? first.app : second.app)));
  assert.equal(responses.filter(r => r.statusCode === 201).length, 5);
  const refused = responses.filter(r => r.statusCode === 429);
  assert.equal(refused.length, 5);
  for (const r of refused) assert.deepEqual(r.json(), { error: 'quota_exceeded' });
  assert.equal(calls.length - start, 5);
  assert.deepEqual(await counts(user), { entries: 5, used: 5 });

  const hit = await post(user, calls[start], second.app);
  assert.equal(hit.statusCode, 201);
  assert.equal(hit.json().cached, true);
  assert.equal(calls.length - start, 5);
  assert.deepEqual(await counts(user), { entries: 6, used: 5 });
});

test('normalization shares the result across users but history keeps their spelling', async () => {
  const user = randomUUID();
  const other = randomUUID();
  const start = calls.length;
  const miss = await post(user, ` merhaba ${user} `);
  assert.equal(miss.statusCode, 201);
  assert.equal(miss.json().cached, false);
  assert.deepEqual(await counts(user), { entries: 1, used: 1 });
  for (const who of [user, other]) {
    const hit = await post(who, `  MERHABA   ${user}  `, second.app);
    assert.equal(hit.statusCode, 201);
    assert.equal(hit.json().cached, true);
    assert.equal(hit.json().prompt, `MERHABA   ${user}`);
    assert.equal(hit.json().result, miss.json().result);
    assert.notEqual(hit.json().id, miss.json().id);
  }
  assert.equal(calls.length - start, 1);
  assert.deepEqual(await counts(user), { entries: 2, used: 1 });
  assert.deepEqual(await counts(other), { entries: 1, used: 0 });
});

test('failed calls roll back even at the last slot and never populate Redis', async () => {
  const user = randomUUID();
  await db.query("INSERT INTO daily_usage VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 4)", [user]);
  const start = calls.length;
  for (const prefix of ['error', 'timeout', 'error', 'timeout']) {
    const response = await post(user, prefix + user);
    assert.equal(response.statusCode, prefix === 'error' ? 502 : 504);
    assert.deepEqual(await counts(user), { entries: 0, used: 4 });
  }
  assert.equal(calls.length - start, 4);
  const pair = await Promise.all([post(user, user), post(user, user + '2')]);
  assert.deepEqual(pair.map(r => r.statusCode).sort(), [201, 429]);
  assert.deepEqual(await counts(user), { entries: 1, used: 5 });
});

test('history uses both keys, isolates users and ignores newer inserts between pages', async () => {
  const user = randomUUID();
  const { rows } = await db.query(`
    INSERT INTO generations (user_id, prompt, result, cached, created_at)
    SELECT $1, 'a', 'b', true, '2025-01-01T00:00:00.123Z'
    FROM generate_series(1, 6) RETURNING id`, [user]);
  const expected = rows.map(r => r.id).reverse();
  const seen: string[] = [];
  let cursor = '';
  for (let page = 0; page < 3; page++) {
    const res = await app.inject({
      url: url + '?limit=2' + cursor, headers: { 'x-user-id': user },
    });
    assert.equal(res.statusCode, 200);
    const { items, nextCursor } = res.json();
    assert.equal(items.length, 2);
    for (const item of items) seen.push(item.id);
    if (page === 0) {
      await post(user, user);
      const other = await app.inject({ url: url + '?cursor=' + nextCursor, headers: { 'x-user-id': randomUUID() } });
      assert.deepEqual(other.json(), { items: [], nextCursor: null });
    }
    if (page < 2) assert.ok(nextCursor);
    else assert.equal(nextCursor, null);
    cursor = '&cursor=' + nextCursor;
  }
  assert.deepEqual(seen, expected);
});

test('invalid requests have no side effects and length counts Unicode code points', async () => {
  const user = randomUUID();
  const start = calls.length;
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await post('  ', 'a')).statusCode, 401);
  for (const prompt of [' ', null, 42, 'a'.repeat(2001)]) {
    assert.equal((await post(user, prompt)).statusCode, 400);
  }
  assert.equal((await post(user, 'a'.repeat(33000))).statusCode, 413);
  for (const query of ['limit=0', 'limit=101', 'cursor=broken', 'limit=1&limit=2']) {
    assert.equal((await app.inject({ url: url + '?' + query, headers: { 'x-user-id': user } })).statusCode, 400);
  }
  assert.equal(calls.length, start);
  assert.deepEqual(await counts(user), { entries: 0, used: 0 });
  assert.equal((await post(user, '😀'.repeat(2000 - user.length) + user)).statusCode, 201);
});

test('yesterday’s quota does not need a reset job', async () => {
  const user = randomUUID();
  await db.query("INSERT INTO daily_usage VALUES ($1, (now() AT TIME ZONE 'UTC')::date - 1, 5)", [user]);
  assert.equal((await post(user, user)).statusCode, 201);
  assert.deepEqual(await counts(user), { entries: 1, used: 1 });
});

test('a failed history insert cannot leave a charge or a cached result', async () => {
  const user = randomUUID();
  // PostgreSQL rejects NUL in text. Fail *after* a successful provider call.
  const badOutput = { async generate() { return 'invalid\0text'; } };
  const deps = { db, cache: first.cache, provider: badOutput };
  await assert.rejects(generate(deps, user, user), { code: '22021' });
  assert.deepEqual(await counts(user), { entries: 0, used: 0 });

  const retry = await post(user, user, second.app);
  assert.equal(retry.statusCode, 201);
  assert.equal(retry.json().cached, false);
  assert.deepEqual(await counts(user), { entries: 1, used: 1 });
});
