import { randomUUID } from 'node:crypto';
import { open, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

// A hint contains only a public item ID. The caller revalidates it before use.
export class ParcelSourceHints {
  private readonly memory = new Map<string, string>();
  constructor(private readonly directory?: string) {}
  async get(county: string) {
    if (!/^\d{5}$/.test(county)) return;
    const known = this.memory.get(county);
    if (known || !this.directory) return known;
    try {
      const file = await open(
        join(this.directory, county),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== 32) return;
        const id = await readFile(file, 'utf8');
        if (/^[0-9a-f]{32}$/.test(id)) return id;
      } finally {
        await file.close();
      }
    } catch {
      /* An absent or unreadable hint simply triggers a fresh lookup. */
    }
  }
  async remember(county: string, item: string) {
    if (!/^\d{5}$/.test(county) || !/^[0-9a-f]{32}$/.test(item)) return;
    if (this.memory.size >= 128) this.memory.delete(this.memory.keys().next().value!);
    this.memory.set(county, item);
    if (!this.directory) return;
    const staging = join(this.directory, county + '.' + randomUUID());
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeFile(staging, item, { flag: 'wx', mode: 0o600 });
      await rename(staging, join(this.directory, county));
    } catch {
      await rm(staging, { force: true }).catch(() => {});
    }
  }
}
