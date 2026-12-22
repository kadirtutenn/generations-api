# Generations

Node.js 24, PostgreSQL 17, Redis 7. Compose applies the migration on first boot.

```sh
docker compose up -d --build
docker compose exec api npm test
docker compose exec api npm run explain
curl -H 'X-User-Id: demo' -H 'Content-Type: application/json' \
  -d '{"prompt":"merhaba"}' http://localhost:3000/v1/generations
```

## Hexagonal monolith

[Fastify](src/adapters/http.ts) calls the [core](src/core/generations.ts). [server.ts](src/server.ts) wires three [ports](src/core/ports.ts) to PostgreSQL, Redis and a fake provider.

```mermaid
flowchart LR
    HTTP[Fastify] --> Core[Generations]
    Core --> ResultCache --> Redis
    Core --> GenerationStore --> PostgreSQL
    Core --> AiProvider --> Fake
```

A conditional UPSERT locks each user's UTC-day row through generation, admitting at most five charges. Charges and history commit together or roll back.

Redis shares results globally. Singleflight combines concurrent misses per user and normalized prompt so ten identical requests can cost one credit while recording ten entries. Lease expiry during long database waits can duplicate work.

## History

The index filters by user and orders by timestamp then ID, breaking ties. The script seeds 100,000 rows. Row 21 signals another page.

```text
Limit (actual rows=21 loops=1)
  ->  Index Scan using history_by_user on generations (actual rows=21 loops=1)
        Index Cond: ((user_id = 'seed-9c991c62-cfbb-4325-9ef6-d192f4433096'::text) AND (ROW(created_at, id) < ROW('2026-01-01 00:00:01+00'::timestamp with time zone, '1'::bigint)))
Planning Time: 0.171 ms
Execution Time: 0.042 ms
```

## Delivery

About 20 minutes of AI-assisted development, excluding personal review. Codex helped with design, implementation and tests. Verification included twelve integration tests, an API crash and a Redis pause.

## Ten instances, one minute without Redis

- PostgreSQL still enforces the shared limit. Each replica needs a connection budget because provider calls hold transactions open.
- After a Redis error or 150 ms timeout, requests bypass caching and singleflight. Repeats may consume quota or return 429.
- Redis recovery restores reuse. Expired results need regeneration.
- I would add a circuit breaker and cap provider concurrency to contain the extra load.
