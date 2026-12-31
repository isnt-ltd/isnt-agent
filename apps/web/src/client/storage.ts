import type { SessionReference, SessionStorage } from './types.ts';

/** Only a reference and uncertain submission are stored. History belongs to the server. */
export function createBrowserSessionStorage(key = 'isnt-agent.session.v1', storage?: Storage): SessionStorage {
  const target = () => storage ?? globalThis.localStorage;
  return {
    load() {
      const raw = target().getItem(key);
      if (!raw) return undefined;
      const value = JSON.parse(raw) as SessionReference;
      if (typeof value.sessionId !== 'string' || (value.pending && (typeof value.pending.requestId !== 'string' || typeof value.pending.message !== 'string'))) {
        target().removeItem(key);
        throw new Error('The saved session reference was invalid. Start a new session.');
      }
      if (value.reviewDecision && (typeof value.reviewDecision.reviewId !== 'string' || typeof value.reviewDecision.requestId !== 'string' || !['approve', 'reject'].includes(value.reviewDecision.decision))) throw new Error('Invalid saved review decision.');
      return value;
    },
    save(reference) { target().setItem(key, JSON.stringify(reference)); },
    clear() { target().removeItem(key); },
  };
}
