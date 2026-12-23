export type Entry = {
  id: string;
  prompt: string;
  result: string;
  cached: boolean;
  createdAt: Date;
};

export type Cursor = { time: string; id: string };

export interface AiProvider {
  generate(normalized: string, signal: AbortSignal): Promise<string>;
}

export interface GenerationStore {
  // Reserve quota before running produce, waiting while pending generations may still free a slot.
  // Commit the charge and new entry together. Return null once the quota is spent.
  createWithQuota(user: string, prompt: string, limit: number, produce: () => Promise<string>): Promise<Entry | null>;
  saveCached(user: string, prompt: string, result: string): Promise<Entry>;
  recent(user: string, count: number, before?: Cursor): Promise<Entry[]>;
}

// Only results are shared. The caller must save a separate entry for each hit.
export type Outcome = { kind: 'hit'; result: string } | { kind: 'created'; entry: Entry };

export interface ResultCache {
  getOrCreate(user: string, normalized: string, create: () => Promise<Entry>): Promise<Outcome>;
}
