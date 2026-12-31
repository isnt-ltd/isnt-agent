import { runClient, type RunSnapshot, type ScopedRunEventData } from '@isnt/contracts/shared-run';
export type { RunSnapshot } from '@isnt/contracts/shared-run';

export const validRunId = (id: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export function refusalLabel(reason: string) {
  return reason === 'role_revoked' ? 'A required role was withdrawn.' : reason;
}

export function replayLabel(data: ScopedRunEventData, fallback: string) {
  if (data.type === 'effect_role_revoked') return 'Effect blocked by role withdrawal';
  if (data.type === 'succeeded' && data.subject)
    return data.subject === 'effect' ? 'Effect succeeded' : 'Run succeeded';
  if (data.type === 'unknown_external_result' && data.subject)
    return data.subject === 'effect' ? 'Effect outcome unknown' : 'Run outcome unknown';
  return data.type?.replaceAll('_', ' ').replaceAll('.', ' · ') || fallback;
}
export function parseSnapshot(value: unknown, id: string): RunSnapshot {
  if (!value || typeof value !== 'object') throw new Error('invalid_snapshot');
  const v = value as Record<string, unknown>;
  if (
    v.version !== 1 ||
    v.id !== id ||
    typeof v.definition !== 'string' ||
    typeof v.status !== 'string' ||
    typeof v.terminal !== 'boolean' ||
    typeof v.operationId !== 'string' ||
    typeof v.expiresAt !== 'number' ||
    !Number.isFinite(v.expiresAt) ||
    (v.outcome !== undefined &&
      (!v.outcome ||
        typeof v.outcome !== 'object' ||
        typeof (v.outcome as Record<string, unknown>).kind !== 'string'))
  )
    throw new Error('invalid_snapshot');
  return v as unknown as RunSnapshot;
}
/** Only the existing transport's GET is exposed to this page. */
export const readRun = (id: string): Promise<unknown> => runClient().get(id);
export type InspectorState = {
  status: 'idle' | 'loading' | 'ready' | 'error';
  id?: string;
  snapshot?: RunSnapshot;
  message?: string;
};
export function createRunLoader(
  read: (id: string) => Promise<unknown>,
  update: (state: InspectorState) => void,
) {
  let generation = 0;
  return {
    invalidate() {
      generation++;
    },
    async load(rawId: string) {
      const current = ++generation,
        id = rawId.trim().toLowerCase();
      if (!validRunId(id)) {
        update({ status: 'error', message: 'Enter a complete run UUID.' });
        return;
      }
      update({ status: 'loading', id });
      try {
        const snapshot = parseSnapshot(await read(id), id);
        if (current === generation) update({ status: 'ready', id, snapshot });
      } catch (error) {
        if (current !== generation) return;
        const code =
          error && typeof error === 'object' && 'status' in error ? error.status : undefined;
        update({
          status: 'error',
          id,
          message:
            code === 404
              ? 'Run not found for this fixture identity.'
              : code === 403
                ? 'This run is unavailable to the fixture identity.'
                : 'Could not read this run. Check the local shared-run service, then try again.',
        });
      }
    },
  };
}
