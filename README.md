# Generations API

Five generations per user per UTC day. Cache hits are free.

## Run locally

Node.js 24 (TypeScript), PostgreSQL 17, Redis 7 and a simulated provider.

```sh
docker compose up -d --build --wait
docker compose exec api npm test
```

Expect one charge and two history entries on first run.

```sh
url=http://localhost:3000/v1/generations
for prompt in merhaba MERHABA; do
  curl -sS "$url" -H 'X-User-Id: demo' -H 'Content-Type: application/json' \
    -d "{\"prompt\":\"$prompt\"}"
  echo
done
curl -sS "$url?limit=2" -H 'X-User-Id: demo'
```

## Hexagonal monolith

```mermaid
flowchart LR
    Fastify-->Core
    Core-->GenerationStore-->PostgreSQL
    Core-->ResultCache-->Redis
    Core-->AiProvider-->FakeProvider
```

The [core](src/core/generations.ts) passes a callback to the [PostgreSQL adapter](src/adapters/postgres.ts) so generation starts only after reserving one of five daily slots. Their primary key prevents concurrent overspending. Failures free slots; crashed reservations expire after ten seconds.

[Redis](src/adapters/redis.ts) shares results across users by normalized prompt for ten minutes. Singleflight coalesces matching requests from the same user. Lease expiry can cause duplicate work.

## History

The [index](migrations/001_initial.sql) matches the user filter and descending timestamp order. ID breaks ties.

`docker compose exec api npm run explain` seeds 100,000 rows.

```text
Limit (actual rows=21 loops=1)
  ->  Index Scan using history_by_user on generations (actual rows=21 loops=1)
        Index Cond: ((user_id = 'seed-40414285-27b8-421d-a832-b64683cf1a36'::text) AND (ROW(created_at, id) < ROW('2026-01-01 00:00:01+00'::timestamp with time zone, '1'::bigint)))
Planning Time: 0.119 ms
Execution Time: 0.029 ms
```

## Delivery

Design and review took about 2 hours; implementation took 45 minutes. Codex and Claude assisted with design, code and tests. Verification included 16 integration tests, an API crash and a Redis pause.

## What if Redis goes down for one minute across ten instances?

- All ten instances still enforce one shared daily limit through PostgreSQL.
- After a Redis error or a 150 ms timeout, requests bypass caching and singleflight. Repeats can consume quota or return 429.
- Once Redis recovers, unexpired keys can serve hits again. Results generated during the outage may need regeneration.
- I would add a circuit breaker, cap provider concurrency and budget database connections across replicas. Generations hold no connection or row lock while waiting for the provider.
