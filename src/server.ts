import { Pool } from 'pg';
import { buildApp } from './app.ts';
import { createCache } from './cache.ts';
import { fakeProvider } from './provider.ts';

const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 16,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 35_000,
  idle_in_transaction_session_timeout: 10_000,
});
db.on('error', error => console.error('PostgreSQL:', error.message));
const cache = createCache();
void cache.connect().catch(error => console.warn(error.message));

const app = buildApp({ db, cache, provider: fakeProvider });
app.addHook('onClose', async () => {
  if (cache.isOpen) cache.destroy();
  await db.end();
});
process.once('SIGTERM', () => app.close());
process.once('SIGINT', () => app.close());
await app.listen({ host: '0.0.0.0', port: 3000 });
