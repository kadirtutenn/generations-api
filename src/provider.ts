import { setTimeout as wait } from 'node:timers/promises';

export interface AiProvider {
  generate(normalized: string, signal: AbortSignal): Promise<string>;
}

export const fakeProvider: AiProvider = {
  async generate(prompt, signal) {
    let delay = 300;
    if (prompt.startsWith('slow')) delay = 2_000;
    if (prompt.startsWith('timeout')) delay = 30_000;
    await wait(delay, undefined, { signal });
    if (prompt.startsWith('error')) throw new Error('Generation failed');
    return `Sonuç: ${prompt}`;
  },
};
