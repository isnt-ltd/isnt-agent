/** The fixture destination protocol has small, bounded records and receipts. */
const MAX_RESPONSE_BYTES = 4096;

/** Use the configured destination only, with a deadline that covers response reads. */
export function destinationRequest(
  destination: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const timeout = AbortSignal.timeout(5000);
  const signal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
  return fetch(destination + path, { ...init, redirect: 'error', signal });
}

export async function discardDestinationResponse(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/** Bound decoded wire bytes before buffering or parsing untrusted JSON. */
export async function readDestinationJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new SyntaxError('destination_response_missing');
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('destination_response_too_large');
      }
      chunks.push(value);
    }
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    ) as unknown;
  } finally {
    reader.releaseLock();
  }
}
