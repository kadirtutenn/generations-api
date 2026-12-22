# Generations

Docker Compose runs Node.js 24, PostgreSQL 17 and Redis 7. PostgreSQL applies the migration on first boot.

```sh
docker compose up -d --build
docker compose exec api npm test
docker compose exec api npm run explain
curl -H 'X-User-Id: demo' -H 'Content-Type: application/json' \
  -d '{"prompt":"merhaba"}' http://localhost:3000/v1/generations
```

Repeat with `MERHABA`, then GET the same URL with the user header to see both entries.

## Correctness

A conditional UPSERT locks the user’s UTC-day row and admits at most five generations. Usage and history commit together, so provider failures roll back the charge.

Redis comes first because cached results remain free even at quota. Cold requests for one user serialize during generation and hold database connections. Simultaneous identical misses can duplicate work.

## History

The index filters by user, then orders by timestamp and ID to break ties. Each explain run seeds 100,000 rows for one new user. Row 21 signals another page.

```text
Limit (actual rows=21 loops=1)
  ->  Index Scan using history_by_user on generations (actual rows=21 loops=1)
        Index Cond: ((user_id = 'seed-9c991c62-cfbb-4325-9ef6-d192f4433096'::text) AND (ROW(created_at, id) < ROW('2026-01-01 00:00:01+00'::timestamp with time zone, '1'::bigint)))
Planning Time: 0.171 ms
Execution Time: 0.042 ms
```

## Delivery

AI-assisted implementation and verification took about 10 minutes, excluding personal review. Codex helped design, implement and test the service. Verification included seven integration tests, live HTTP requests, an API restart and a Redis pause.

## Ten instances, one minute without Redis

- PostgreSQL still enforces one shared daily limit across all instances.
- Redis reads and writes each have a 150 ms budget. Misses can charge repeats or return 429 for previously cached prompts.
- During a short Redis pause, an exhausted user got 429 in 170 ms. After recovery, the same prompt returned a free 201 in 6 ms.
- I would add a circuit breaker, cap provider concurrency and size connection pools against the shared database budget.
