import { access, lstat, open, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { constants } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  runClient,
  type SyntheticSubmit,
  type ReportSubmit,
  type ReviewedCapabilitySubmit,
} from '@isnt/contracts/shared-run';

const tokenVariable = 'ISNT_AGENT_RUN_TOKEN';
const maxInputBytes = 64 * 1024;
const maxBatchItems = 25;
const root = fileURLToPath(new URL('../../../', import.meta.url));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The batch preflight follows the host's RFC UUID validation, including its nil and max values.
const batchUuid =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$(?![\s\S])/;
const tokenPattern = /^[A-Za-z0-9_-]{43,256}$/;
const workflows = ['synthetic-update', 'document-report', 'reviewed-capability'];
export const developerCommands = ['doctor', 'validate', 'run', 'inspect', 'batch'] as const;
type Submit = SyntheticSubmit | ReportSubmit | ReviewedCapabilitySubmit;

class DeveloperError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
  ) {
    super(code);
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Check only the public envelope and required value types. Host schemas own nested validation and policy. */
export function validateSubmission(value: unknown): Submit {
  if (
    !object(value) ||
    Object.keys(value).some(
      (key) => !['version', 'requestId', 'workflow', 'input'].includes(key),
    ) ||
    value.version !== 1 ||
    typeof value.requestId !== 'string' ||
    !uuid.test(value.requestId) ||
    typeof value.workflow !== 'string' ||
    !workflows.includes(value.workflow) ||
    !object(value.input)
  ) {
    throw new DeveloperError('invalid_submission_envelope');
  }
  const input = value.input;
  if (
    value.workflow === 'synthetic-update' &&
    (typeof input.value !== 'string' ||
      (input.scenario !== 'normal' && input.scenario !== 'commit_then_hold'))
  )
    throw new DeveloperError('invalid_submission_input');
  if (
    value.workflow === 'document-report' &&
    (typeof input.sourceId !== 'string' || typeof input.text !== 'string')
  )
    throw new DeveloperError('invalid_submission_input');
  if (
    value.workflow === 'reviewed-capability' &&
    (!object(input.capability) ||
      typeof input.capability.id !== 'string' ||
      typeof input.capability.digest !== 'string' ||
      !object(input.args) ||
      !object(input.resource))
  )
    throw new DeveloperError('invalid_submission_input');
  return value as Submit;
}

async function readInput(path: string): Promise<unknown> {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > maxInputBytes)
    throw new DeveloperError('input_file_required_or_too_large');
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => undefined);
  if (!file) throw new DeveloperError('input_file_unavailable');
  let data: Buffer;
  try {
    const current = await file.stat();
    if (
      !current.isFile() ||
      current.size > maxInputBytes ||
      current.ino !== info.ino ||
      current.dev !== info.dev
    )
      throw new DeveloperError('input_file_required_or_too_large');
    data = Buffer.alloc(maxInputBytes + 1);
    let offset = 0;
    while (offset < data.length) {
      const result = await file.read(data, offset, data.length - offset, null);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    if (offset > maxInputBytes) throw new DeveloperError('input_file_required_or_too_large');
    data = data.subarray(0, offset);
  } finally {
    await file.close();
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    throw new DeveloperError('invalid_input_json');
  }
  return value;
}

async function readSubmission(path: string): Promise<Submit> {
  return validateSubmission(await readInput(path));
}

function validSourceId(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$(?![\s\S])/.test(value);
}

function validSha256(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$(?![\s\S])/.test(value);
}

/** Batch-only syntax checks mirror the public reportSource, moduleReference and evidenceReference. */
function validBatchReportInput(input: ReportSubmit['input']) {
  const { sourceId, text, module, evidence } = input;
  if (
    Object.keys(input).some((key) => !['sourceId', 'text', 'module', 'evidence'].includes(key)) ||
    !validSourceId(sourceId) ||
    text.length < 1 ||
    text.length > 4096 ||
    text.includes('\0') ||
    /[\uD800-\uDFFF]/u.test(text) ||
    (module !== undefined &&
      (!object(module) ||
        Object.keys(module).length !== 2 ||
        typeof module.id !== 'string' ||
        module.id.length > 80 ||
        !/^[a-z][a-z0-9_-]*@[1-9][0-9]*$(?![\s\S])/.test(module.id) ||
        !validSha256(module.digest)))
  )
    return false;
  if (evidence === undefined) return true;
  if (!module || !Array.isArray(evidence) || evidence.length < 1 || evidence.length > 4)
    return false;
  const references = new Set<string>();
  for (const ref of evidence) {
    if (
      !object(ref) ||
      Object.keys(ref).length !== 5 ||
      ref.version !== 1 ||
      !validSourceId(ref.sourceId) ||
      !Number.isSafeInteger(ref.revision) ||
      ref.revision < 1 ||
      (ref.mediaType !== 'text/plain' && ref.mediaType !== 'application/json') ||
      !validSha256(ref.sha256)
    )
      return false;
    const identity = JSON.stringify([ref.sourceId, ref.revision]);
    if (references.has(identity)) return false;
    references.add(identity);
  }
  return true;
}

async function readBatch(path: string): Promise<ReportSubmit[]> {
  const value = await readInput(path);
  if (!Array.isArray(value) || value.length === 0 || value.length > maxBatchItems)
    throw new DeveloperError('invalid_batch_size');
  const ids = new Set<string>();
  return value.map((item) => {
    const submission = validateSubmission(item);
    if (submission.workflow !== 'document-report') throw new DeveloperError('batch_report_only');
    if (!batchUuid.test(submission.requestId))
      throw new DeveloperError('invalid_submission_envelope');
    if (!validBatchReportInput(submission.input))
      throw new DeveloperError('invalid_submission_input');
    const id = submission.requestId.toLowerCase();
    if (ids.has(id)) throw new DeveloperError('duplicate_batch_request_id');
    ids.add(id);
    return submission;
  });
}

function localClient(host: string | undefined, token: string | undefined) {
  if (!host) throw new DeveloperError('host_required');
  if (!token || !tokenPattern.test(token))
    throw new DeveloperError('runner_token_missing_or_invalid');
  try {
    return runClient(host, {
      bearerToken: token,
      entry: 'headless',
      fetch: async (input, init) => {
        const response = await globalThis.fetch(input, init);
        if (response.status === 401 || response.status === 403) {
          // Preserve the authorization status even if the server did not send JSON.
          await response.body?.cancel().catch(() => undefined);
          throw new DeveloperError('host_authorization_denied', response.status);
        }
        return response;
      },
    });
  } catch {
    throw new DeveloperError('loopback_host_required');
  }
}

function validateReceipt(value: unknown, submission: Submit) {
  if (
    !object(value) ||
    value.version !== 1 ||
    typeof value.id !== 'string' ||
    !uuid.test(value.id) ||
    value.definition !== submission.workflow + '@1' ||
    !object(value.links) ||
    value.links.self !== '/v1/runs/' + value.id ||
    value.links.events !== '/v1/runs/' + value.id + '/events' ||
    value.links.commands !== '/v1/runs/' + value.id + '/commands'
  )
    throw new DeveloperError('invalid_host_response');
  if (submission.workflow === 'document-report') {
    const pin = submission.input.module;
    if (
      value.operationId !== undefined ||
      (pin
        ? !object(value.module) || value.module.id !== pin.id || value.module.digest !== pin.digest
        : value.module !== undefined)
    )
      throw new DeveloperError('invalid_host_response');
  } else if (typeof value.operationId !== 'string' || !uuid.test(value.operationId)) {
    throw new DeveloperError('invalid_host_response');
  }
}

async function submitValidated(
  client: ReturnType<typeof localClient>,
  submission: Submit,
  token: string | undefined,
) {
  const receipt =
    submission.workflow === 'synthetic-update'
      ? await client.submit(submission)
      : submission.workflow === 'document-report'
        ? await client.submit(submission)
        : await client.submit(submission);
  if (token && JSON.stringify(receipt).includes(token))
    throw new DeveloperError('credential_in_host_response');
  validateReceipt(receipt, submission);
  return receipt;
}

function validateSnapshot(value: unknown, requestedId: string) {
  if (
    !object(value) ||
    value.version !== 1 ||
    value.id !== requestedId ||
    typeof value.definition !== 'string' ||
    !workflows.some((workflow) => value.definition === workflow + '@1') ||
    typeof value.status !== 'string' ||
    !value.status ||
    typeof value.terminal !== 'boolean' ||
    typeof value.expiresAt !== 'number' ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= 0 ||
    (value.operationId !== undefined &&
      (typeof value.operationId !== 'string' || !uuid.test(value.operationId)))
  )
    throw new DeveloperError('invalid_host_response');
}

async function doctor(host?: string, token?: string, workspace = true) {
  const checks = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({ id: 'node', ok: nodeMajor >= 24, required: true, detail: 'Node 24 or newer' });
  if (workspace) {
    const exists = async (path: string) =>
      (await stat(join(root, path)).catch(() => undefined)) !== undefined;
    checks.push({
      id: 'workspace_dependencies',
      ok: await exists('node_modules/tsx/package.json'),
      required: true,
    });
    checks.push({
      id: 'runtime_dependencies',
      ok: await exists('runtime-fixture/node_modules/@temporalio/client/package.json'),
      required: true,
    });
  }
  const pg = spawnSync('pg_config', ['--bindir'], {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const pgBin = pg.status === 0 ? pg.stdout.trim() : '';
  const postgresServerTools = await Promise.all(
    ['initdb', 'pg_ctl', 'createdb'].map(async (name) => {
      if (!pgBin) return false;
      try {
        await access(join(pgBin, name), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }),
  );
  checks.push({
    id: 'postgres_tools',
    ok: postgresServerTools.every(Boolean),
    required: workspace,
    detail: 'pg_config plus executable initdb, pg_ctl and createdb for disposable local Postgres',
  });
  if (host) {
    let validHost = false;
    try {
      runClient(host, { bearerToken: 'A'.repeat(43) });
      validHost = true;
    } catch {
      /* report only the check */
    }
    checks.push({ id: 'loopback_host', ok: validHost, required: true });
  }
  checks.push({
    id: 'runner_token',
    ok: typeof token === 'string' && tokenPattern.test(token),
    required: Boolean(host),
    detail: tokenVariable,
  });
  return {
    ok: checks.every((check) => !check.required || check.ok),
    checks,
    scope: 'local-prerequisites',
    hostReachability: 'not_checked',
  };
}

function errorReport(error: unknown) {
  if (error instanceof DeveloperError)
    return {
      ok: false,
      error: error.code,
      ...(error.status === undefined ? {} : { status: error.status }),
    };
  if (
    object(error) &&
    typeof error.status === 'number' &&
    Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status <= 599
  ) {
    return {
      ok: false,
      error:
        error.status === 401 || error.status === 403
          ? 'host_authorization_denied'
          : 'host_request_rejected',
      status: error.status,
    };
  }
  if (object(error) && typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS'))
    return { ok: false, error: 'invalid_command_arguments' };
  if (error instanceof TypeError) return { ok: false, error: 'host_connection_failed' };
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return { ok: false, error: 'host_deadline_exceeded' };
  return { ok: false, error: 'developer_command_failed' };
}

async function submitBatch(
  client: ReturnType<typeof localClient>,
  submissions: readonly ReportSubmit[],
  token: string | undefined,
) {
  const results = [];
  let authorizationDenied = false;
  for (const submission of submissions) {
    const requestId = submission.requestId;
    if (authorizationDenied) {
      results.push({
        requestId,
        ok: false,
        admission: 'not_attempted',
        error: 'not_attempted_after_authorization_denied',
      });
      continue;
    }
    try {
      const receipt = await submitValidated(client, submission, token);
      results.push({ requestId, ok: true, admission: 'confirmed', receipt });
    } catch (error) {
      const failure = errorReport(error);
      results.push({ requestId, ...failure, admission: 'unconfirmed' });
      authorizationDenied = failure.error === 'host_authorization_denied';
    }
  }
  return { ok: results.every((item) => item.ok), results };
}

export async function developerCommand(args: string[], env = process.env, workspace = true) {
  const command = args[0];
  try {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        json: { type: 'boolean', default: false },
        host: { type: 'string' },
        input: { type: 'string' },
        'run-id': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    });
    if (values.help)
      return {
        ok: true,
        usage:
          'doctor [--host ORIGIN] [--json] | validate --input FILE [--json] | run --host ORIGIN --input FILE [--json] | inspect --host ORIGIN --run-id UUID [--json] | batch --host ORIGIN --input FILE [--json]',
      };
    const token = env[tokenVariable];
    if (command === 'doctor' && !values.input && !values['run-id'])
      return await doctor(values.host, token, workspace);
    if (command === 'validate' && values.input && !values.host && !values['run-id']) {
      const submission = await readSubmission(values.input);
      return {
        ok: true,
        validation: 'local_public_shape',
        hostValidation: 'not_checked',
        workflow: submission.workflow,
        requestId: submission.requestId,
      };
    }
    if (command === 'run' && values.input && !values['run-id']) {
      const submission = await readSubmission(values.input);
      const receipt = await submitValidated(localClient(values.host, token), submission, token);
      return { ok: true, requestId: submission.requestId, receipt };
    }
    if (command === 'batch' && values.input && !values['run-id']) {
      const submissions = await readBatch(values.input);
      return await submitBatch(localClient(values.host, token), submissions, token);
    }
    if (command === 'inspect' && values['run-id'] && !values.input) {
      if (!uuid.test(values['run-id'])) throw new DeveloperError('invalid_run_id');
      const run = await localClient(values.host, token).get(values['run-id']);
      if (token && JSON.stringify(run).includes(token))
        throw new DeveloperError('credential_in_host_response');
      validateSnapshot(run, values['run-id']);
      return { ok: true, run };
    }
    throw new DeveloperError('invalid_command_arguments');
  } catch (error) {
    return errorReport(error);
  }
}
