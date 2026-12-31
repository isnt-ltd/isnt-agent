import { writeFile, lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const ids = new Set([
  'report-matched',
  'report-difference',
  'report-ambiguous',
  'report-unavailable',
  'module-pinned',
  'capability-revised',
  'module-cited',
  'module-citation-invalid',
  'capability-cited-revised',
]);
export const qualityCaptureEnabled = Boolean(process.env.SCOPED_QUALITY_CAPTURE_DIR);

/** Only called with explicit synthetic observations from controlled fixture tests.
 * The launcher owns the high-entropy private directory; no automatic recording. */
export async function captureQualityCase(id: string, data: object) {
  const dir = process.env.SCOPED_QUALITY_CAPTURE_DIR;
  if (!dir) return;
  if (!ids.has(id) || !isAbsolute(dir)) throw new Error('quality_capture_invalid');
  const info = await lstat(dir);
  if (!info.isDirectory() || info.mode & 0o077) throw new Error('quality_capture_not_private');
  await writeFile(
    join(dir, id + '.json'),
    JSON.stringify({
      version:
        id === 'capability-cited-revised'
          ? 3
          : id === 'module-cited' || id === 'module-citation-invalid'
            ? 2
            : 1,
      id,
      scope: 'controlled-scoped-postgres',
      data,
    }) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
}
