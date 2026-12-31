import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';

// Run against the installed consumer, so repo dependencies cannot hide a broken tarball.
const dir = await mkdtemp(resolve('runtime-consumer-'));
try {
  const file = join(dir, 'consumer.mts');
  await copyFile(new URL('./consumer.mts', import.meta.url), file);
  execFileSync(
    process.execPath,
    [
      resolve('node_modules/typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--module',
      'nodenext',
      '--target',
      'es2022',
      file,
    ],
    { stdio: 'inherit' },
  );
  execFileSync(process.execPath, [file], { stdio: 'inherit' });
} finally {
  await rm(dir, { recursive: true, force: true });
}
