import type { AiProvider, Cursor, GenerationStore, ResultCache } from './ports.ts';

const DAILY_LIMIT = 5;

export class InvalidPrompt extends Error {}
export class QuotaExceeded extends Error {}
export class ProviderFailed extends Error {}
export class ProviderTimeout extends Error {}
export class GenerationBusy extends Error {}

type Dependencies = {
  store: GenerationStore;
  cache: ResultCache;
  provider: AiProvider;
  timeoutMs?: number;
};

export function generations({ store, cache, provider, timeoutMs = 3000 }: Dependencies) {
  async function generate(user: string, raw: unknown) {
    const prompt = typeof raw === 'string' ? raw.trim() : '';
    if (!prompt || [...prompt].length > 2000 || prompt.includes('\0') || !prompt.isWellFormed()) {
      throw new InvalidPrompt();
    }
    const normalized = prompt.toLowerCase().replace(/\s+/gu, ' ');

    const produce = () => callProvider(provider, normalized, timeoutMs);
    const outcome = await cache.getOrCreate(user, normalized, async () => {
      const entry = await store.createWithQuota(user, prompt, DAILY_LIMIT, produce);
      if (!entry) throw new QuotaExceeded();
      return entry;
    });

    if (outcome.kind === 'created') return outcome.entry;
    return store.saveCached(user, prompt, outcome.result);
  }

  async function history(user: string, limit: number, before?: Cursor) {
    const items = await store.recent(user, limit + 1, before);
    if (items.length <= limit) return { items, next: null };

    items.pop();
    const last = items[limit - 1];
    return { items, next: { time: last.createdAt.toISOString(), id: last.id } };
  }

  return { generate, history };
}

export type Generations = ReturnType<typeof generations>;

async function callProvider(provider: AiProvider, normalized: string, timeoutMs: number) {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(new ProviderTimeout());
    controller.abort();
  }, timeoutMs);
  try {
    return await Promise.race([provider.generate(normalized, controller.signal), deadline.promise]);
  } catch (error) {
    if (error instanceof ProviderTimeout) throw error;
    throw new ProviderFailed('Provider failed', { cause: error });
  } finally {
    clearTimeout(timer);
  }
}
