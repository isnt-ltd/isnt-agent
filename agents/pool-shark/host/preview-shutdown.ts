/** Vite preview awaits its public close() before exiting on SIGTERM or stdin end. */
export function coordinatePreviewClose(
  server: { close(): Promise<void> },
  requestStop: () => void,
  cleanupDone: Promise<void>,
): () => Promise<void> {
  const closePreview = server.close.bind(server);
  server.close = async () => {
    requestStop();
    await cleanupDone;
  };
  return closePreview;
}
