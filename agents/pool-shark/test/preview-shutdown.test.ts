import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coordinatePreviewClose } from '../host/preview-shutdown.ts';

test('Vite-triggered close awaits host cleanup while the host can close preview directly', async () => {
  let finishCleanup!: () => void;
  const cleanupDone = new Promise<void>((resolve) => {
    finishCleanup = resolve;
  });
  const controller = new AbortController();
  const server = {
    closes: 0,
    async close() {
      this.closes++;
    },
  };
  const closePreview = coordinatePreviewClose(server, () => controller.abort(), cleanupDone);
  let viteMayExit = false;
  // Vite's SIGTERM and stdin-end handler awaits this exact method before exiting.
  const viteShutdown = server.close().then(() => {
    viteMayExit = true;
  });
  assert.equal(controller.signal.aborted, true);
  assert.equal(server.closes, 0);
  await closePreview();
  assert.equal(server.closes, 1);
  assert.equal(viteMayExit, false);
  // Remaining jobs, API, database connections and the owned cluster have finished.
  finishCleanup();
  await viteShutdown;
  assert.equal(viteMayExit, true);
});
