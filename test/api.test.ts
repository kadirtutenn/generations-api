import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import { buildApp } from '../src/adapters/http.ts';
import { createRedisClient, keysFor, redisCache } from '../src/adapters/redis.ts';
import { postgresStore } from '../src/adapters/postgres.ts';
import { generations, QuotaExceeded } from '../src/core/generations.ts';
import type { AiProvider } from '../src/core/ports.ts';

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
  const redis = createRedisClient();
  const app = buildApp(generations({
    store: postgresStore(db), cache: redisCache(redis), provider, timeoutMs: 100,
  }));
  return { db, redis, app };
}

const first = instance();
const second = instance();
const { db, app } = first;
before(async () => {
  await Promise.all([first.redis.connect(), second.redis.connect()]);
});
after(async () => {
  for (const server of [first, second]) {
    await server.app.close();
    server.redis.destroy();
    await server.db.end();
  }
});

function post(user: string, prompt: unknown, server = app) {
  return server.inject({ method: 'POST', url, headers: { 'x-user-id': user }, payload: { prompt } });
}

async function counts(user: string) {
  const { rows } = await db.query(`
    SELECT (SELECT count(*)::int FROM generations WHERE user_id = $1) AS entries,
           (SELECT count(*)::int FROM quota_slots WHERE user_id = $1
             AND utc_day = (now() AT TIME ZONE 'UTC')::date) AS used`, [user]);
  return rows[0];
}

async function charge(user: string, slots: number, daysAgo = 0) {
  await db.query(`
    INSERT INTO quota_slots (user_id, utc_day, slot, token)
    SELECT $1, (now() AT TIME ZONE 'UTC')::date - $3::int, slot, gen_random_uuid()
    FROM generate_series(1, $2::int) AS slot`, [user, slots, daysAgo]);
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

test('failed calls are refunded even at the last slot and never populate Redis', async () => {
  const user = randomUUID();
  await charge(user, 4);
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

test('pending provider calls run in parallel without holding database connections', async () => {
  const user = randomUUID();
  const small = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const allStarted = Promise.withResolvers<void>();
  let started = 0;
  const gated: AiProvider = {
    async generate(prompt) {
      if (++started === 5) allStarted.resolve();
      await allStarted.promise;
      // The only connection must still be free while all five calls are pending.
      await small.query('SELECT 1');
      return prompt;
    },
  };
  const service = generations({
    store: postgresStore(small), cache: redisCache(first.redis), provider: gated, timeoutMs: 1000,
  });
  try {
    const prompts = Array.from({ length: 5 }, (_, i) => user + i);
    await Promise.all(prompts.map(prompt => service.generate(user, prompt)));
    const repeats = await Promise.all(prompts.map(prompt => service.generate(user, prompt)));
    assert.ok(repeats.every(entry => entry.cached));
    assert.deepEqual(await counts(user), { entries: 10, used: 5 });
  } finally {
    await small.end();
  }
});

test('a request waits for the last pending slot and takes it when that generation fails', async () => {
  const user = randomUUID();
  await charge(user, 4);
  const firstCalled = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<never>();
  const prompts: string[] = [];
  const service = generations({
    store: postgresStore(db), cache: redisCache(first.redis),
    provider: {
      async generate(prompt) {
        prompts.push(prompt);
        firstCalled.resolve();
        return prompt.startsWith('fails') ? fail.promise : prompt;
      },
    },
  });
  const failing = assert.rejects(service.generate(user, 'fails' + user));
  await firstCalled.promise;
  const waiting = service.generate(user, user);
  await wait(60);
  assert.equal(prompts.length, 1);
  fail.reject(new Error('test failure'));
  await failing;
  assert.equal((await waiting).cached, false);
  assert.deepEqual(await counts(user), { entries: 1, used: 5 });
  await assert.rejects(service.generate(user, user + '2'), QuotaExceeded);
});

test('a crashed generation gives its slot back when the reservation expires', async () => {
  const user = randomUUID();
  await charge(user, 5);
  await db.query(`UPDATE quota_slots SET expires_at = now() + interval '80 milliseconds'
                  WHERE user_id = $1 AND slot = 3`, [user]);
  assert.equal((await post(user, user)).statusCode, 201);
  assert.equal((await post(user, user + '2')).statusCode, 429);
  assert.deepEqual(await counts(user), { entries: 1, used: 5 });
});

test('a generation that lost its reservation cannot exceed the quota', async () => {
  const user = randomUUID();
  await charge(user, 4);
  const service = generations({
    store: postgresStore(db), cache: redisCache(first.redis),
    provider: {
      async generate() {
        // Simulate expiry and another request charging the same slot.
        await db.query(`UPDATE quota_slots SET token = gen_random_uuid(), expires_at = NULL
                        WHERE user_id = $1 AND slot = 5`, [user]);
        return 'late';
      },
    },
  });
  await assert.rejects(service.generate(user, user), /reservation expired/);
  assert.deepEqual(await counts(user), { entries: 0, used: 5 });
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
  await charge(user, 5, 1);
  assert.equal((await post(user, user)).statusCode, 201);
  assert.deepEqual(await counts(user), { entries: 1, used: 1 });
});

test('a failed history insert cannot leave a charge or a cached result', async () => {
  const user = randomUUID();
  // PostgreSQL rejects NUL in text. Fail *after* a successful provider call.
  const badOutput = { async generate() { return 'invalid\0text'; } };
  const service = generations({ store: postgresStore(db), cache: redisCache(first.redis), provider: badOutput });
  await assert.rejects(service.generate(user, user), { code: '22021' });
  assert.deepEqual(await counts(user), { entries: 0, used: 0 });

  const retry = await post(user, user, second.app);
  assert.equal(retry.statusCode, 201);
  assert.equal(retry.json().cached, false);
  assert.deepEqual(await counts(user), { entries: 1, used: 1 });
});

test('singleflight shares the last slot across ten equivalent requests on two instances', async () => {
  const user = randomUUID();
  await charge(user, 4);
  const start = calls.length;
  const prompts = Array.from({ length: 10 }, (_, i) => i % 2 ? ` Merhaba  ${user} ` : `MERHABA ${user}`);
  const responses = await Promise.all(prompts.map((prompt, i) =>
    post(user, prompt, i % 2 ? first.app : second.app)));
  const entries = responses.map((response, i) => {
    assert.equal(response.statusCode, 201);
    const entry = response.json();
    assert.equal(entry.prompt, prompts[i].trim());
    assert.equal(entry.result, 'Sonuç: merhaba ' + user);
    return entry;
  });
  assert.equal(new Set(entries.map(e => e.id)).size, 10);
  assert.equal(entries.filter(e => e.cached === true).length, 9);
  assert.equal(entries.filter(e => e.cached === false).length, 1);
  assert.equal(calls.length - start, 1);
  assert.deepEqual(await counts(user), { entries: 10, used: 5 });

  const [result, lease] = keysFor(user, 'merhaba ' + user);
  assert.equal(await first.redis.exists(lease), 0);
  const ttl = await first.redis.ttl(result);
  assert.ok(ttl > 590 && ttl <= 600);
});

test('a crashed owner leaves a temporary lease, then a waiter takes over', async () => {
  const user = randomUUID();
  const [, lease] = keysFor(user, user);
  await first.redis.set(lease, 'orphan', { PX: 70 });
  const start = calls.length;
  const response = await post(user, user, second.app);
  assert.equal(response.statusCode, 201);
  assert.equal(response.json().cached, false);
  assert.equal(await first.redis.exists(lease), 0);
  assert.equal(calls.length - start, 1);
  assert.deepEqual(await counts(user), { entries: 1, used: 1 });
});

test('a late owner cannot overwrite the result or release a newer lease', async () => {
  const user = randomUUID();
  const [result, lease] = keysFor(user, user);
  const lateProvider = {
    async generate() {
      // Simulate expiry and reacquisition during provider execution.
      await second.redis.set(lease, 'successor', { PX: 5000 });
      return 'late';
    },
  };
  const service = generations({
    store: postgresStore(db), cache: redisCache(first.redis), provider: lateProvider,
  });
  await service.generate(user, user);
  assert.equal(await second.redis.get(lease), 'successor');
  assert.equal(await second.redis.get(result), null);
});

test('an exhausted user releases the lease and a different user can populate the shared cache', async () => {
  const user = randomUUID();
  await charge(user, 5);
  const start = calls.length;
  assert.equal((await post(user, user)).statusCode, 429);
  assert.equal(calls.length, start);
  assert.equal(await first.redis.exists(keysFor(user, user)), 0);
  assert.equal((await post(randomUUID(), user, second.app)).statusCode, 201);
  assert.equal((await post(user, user)).json().cached, true);
  assert.equal(calls.length - start, 1);
  assert.deepEqual(await counts(user), { entries: 1, used: 5 });
});

test('a disconnected Redis client loses reuse but cannot bypass the PostgreSQL quota', async () => {
  const user = randomUUID();
  const disconnected = createRedisClient();
  await disconnected.connect();
  disconnected.destroy();
  const service = generations({ store: postgresStore(db), cache: redisCache(disconnected), provider });
  const offline = buildApp(service);
  try {
    const responses = await Promise.all(Array.from({ length: 6 }, () => post(user, user, offline)));
    assert.equal(responses.filter(r => r.statusCode === 201).length, 5);
    assert.equal(responses.filter(r => r.statusCode === 429).length, 1);
    assert.deepEqual(await counts(user), { entries: 5, used: 5 });
  } finally {
    await offline.close();
  }
});
