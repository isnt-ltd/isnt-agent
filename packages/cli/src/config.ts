import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { AgentManifest } from '@isnt/contracts';

export interface GenerateOptions {
  name: string;
  chat: boolean;
  review: boolean;
  tools?: boolean;
}
export function createManifest(options: GenerateOptions): AgentManifest {
  if (typeof options.name !== 'string' || !/^[a-z][a-z0-9-]{0,62}$(?![\s\S])/.test(options.name))
    throw new Error(
      'Name must be lowercase letters, numbers and hyphens, starting with a letter (max 63).',
    );
  if (
    typeof options.chat !== 'boolean' ||
    typeof options.review !== 'boolean' ||
    (options.tools !== undefined && typeof options.tools !== 'boolean')
  )
    throw new Error('Feature flags must be boolean.');
  return {
    schemaVersion: 1,
    name: options.name,
    features: { chat: options.chat, review: options.review, tools: options.tools ?? true },
    runtime: { provider: 'local', persistence: 'postgres' },
  };
}
/** Generate a configuration bundle. Refuse overwrites and keep code generation explicit. */
export async function generate(destination: string, options: GenerateOptions): Promise<string> {
  const manifest = createManifest(options);
  const target = resolve(destination);
  await mkdir(target); // intentionally fails if any destination already exists
  await writeFile(resolve(target, 'agent.config.json'), JSON.stringify(manifest, null, 2) + '\n', {
    flag: 'wx',
  });
  await writeFile(
    resolve(target, '.env.example'),
    `CHAT_ENABLED=${manifest.features.chat}\nREVIEW_ENABLED=${manifest.features.review}\nVITE_CHAT_ENABLED=${manifest.features.chat}\nTOOLS_ENABLED=${manifest.features.tools}\nVITE_TOOLS_ENABLED=${manifest.features.tools}\n`,
    { flag: 'wx' },
  );
  await writeFile(
    resolve(target, 'README.md'),
    `# ${manifest.name}\n\nConfiguration bundle for Isn't Agent. This does not copy the starter's source or install dependencies.\n\nCopy agent.config.json to the existing starter root and apply the flags in .env.example to its environment. Rebuild the web app when changing VITE_CHAT_ENABLED or VITE_TOOLS_ENABLED.\n\nchat=false hides the teaching composer after the web rebuild and disables teaching chat submissions. Session history remains readable. The separate scoped service provides headless admission. review=false disables the teaching demo review gate; scoped authorization and review continue to apply.\n\nThe backend reads the root agent.config.json, with CHAT_ENABLED and REVIEW_ENABLED environment overrides. The web build reads VITE_CHAT_ENABLED. Use the opt-in --source option from the framework checkout to generate a runnable local source scaffold.\n`,
    { flag: 'wx' },
  );
  return target;
}
