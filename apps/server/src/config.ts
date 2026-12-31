import { readFile } from 'node:fs/promises';
export interface Features {chatEnabled: boolean; reviewEnabled: boolean; toolsEnabled: boolean}
function flag(value: string | undefined, fallback: boolean) {
  if (value === undefined) return fallback;
  if (value !== 'true' && value !== 'false') throw new Error('Feature environment flags must be true or false.');
  return value === 'true';
}
export async function loadFeatures(env = process.env): Promise<Features> {
  let features: {chat?: boolean; review?: boolean; tools?: boolean} = {};
  try {
    const manifest = JSON.parse(await readFile(new URL('../../../agent.config.json', import.meta.url), 'utf8'));
    if (manifest.schemaVersion !== 1 || typeof manifest.features !== 'object' || manifest.features === null) throw new Error('Invalid starter manifest.');
    features = manifest.features;
    if (typeof features.chat !== 'boolean' || typeof features.review !== 'boolean') throw new Error('Invalid starter feature flags.');
    if (features.tools !== undefined && typeof features.tools !== 'boolean') throw new Error('Invalid starter tool flag.');
    if (manifest.runtime?.provider !== 'local' || manifest.runtime?.persistence !== 'postgres') throw new Error('This starter supports only local synthetic runs and PostgreSQL.');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return {chatEnabled: flag(env.CHAT_ENABLED, features.chat !== false), reviewEnabled: flag(env.REVIEW_ENABLED, features.review !== false), toolsEnabled: flag(env.TOOLS_ENABLED, features.tools !== false)};
}
