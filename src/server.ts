import { Pool } from 'pg';
import { buildApp } from './adapters/http.ts';
import { createRedisClient, redisCache } from './adapters/redis.ts';
import { postgresStore } from './adapters/postgres.ts';
import { generations } from './core/generations.ts';
import { fakeProvider } from './adapters/fake-provider.ts';

const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 16,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 35_000,
  idle_in_transaction_session_timeout: 10_000,
});
db.on('error', error => console.error('PostgreSQL:', error.message));
const redis = createRedisClient();
void redis.connect().catch(error => console.warn(error.message));

const service = generations({
  store: postgresStore(db),
  cache: redisCache(redis),
  provider: fakeProvider,
});
const app = buildApp(service);
app.addHook('onClose', async () => {
  if (redis.isOpen) redis.destroy();
  await db.end();
});
process.once('SIGTERM', () => app.close());
process.once('SIGINT', () => app.close());
await app.listen({ host: '0.0.0.0', port: 3000 });
