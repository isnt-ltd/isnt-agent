import { test, expect } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { developerCommand } from './developer.js';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'isnt-cli-dev-'));
  const path = join(directory, 'input.json');
  const submission = {
    version: 1,
    requestId: randomUUID(),
    workflow: 'document-report',
    input: { sourceId: 'fixture', text: 'Synthetic text' },
  };
  await writeFile(path, JSON.stringify(submission));
  return { directory, path, submission };
}

test('validates local public shape without claiming host validation or disclosing content', async () => {
  const { directory, path, submission } = await fixture();
  try {
    expect(await developerCommand(['validate', '--input', path], {})).toEqual({
      ok: true,
      validation: 'local_public_shape',
      hostValidation: 'not_checked',
      workflow: submission.workflow,
      requestId: submission.requestId,
    });
    await writeFile(path, JSON.stringify({ ...submission, requestId: 'not-a-uuid' }));
    expect(await developerCommand(['validate', '--input', path], {})).toMatchObject({
      ok: false,
      error: 'invalid_submission_envelope',
    });
    await writeFile(path, JSON.stringify({ ...submission, input: { sourceId: 'fixture' } }));
    expect(await developerCommand(['validate', '--input', path], {})).toMatchObject({
      ok: false,
      error: 'invalid_submission_input',
    });
    await writeFile(path, '{');
    expect(await developerCommand(['validate', '--input', path], {})).toMatchObject({
      ok: false,
      error: 'invalid_input_json',
    });
    await writeFile(path, Buffer.alloc(64 * 1024 + 1));
    expect(await developerCommand(['validate', '--input', path], {})).toMatchObject({
      ok: false,
      error: 'input_file_required_or_too_large',
    });
    const alias = join(directory, 'symlink.json');
    await symlink(path, alias);
    expect(await developerCommand(['validate', '--input', alias], {})).toMatchObject({ ok: false });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('submits exact explicit request identity, inspects read-only, and reports sanitized authorization/host errors', async () => {
  const { directory, path, submission } = await fixture();
  const token = randomBytes(32).toString('base64url');
  const env = { ISNT_AGENT_RUN_TOKEN: token };
  const id = randomUUID();
  const receipt = {
    version: 1,
    id,
    definition: 'document-report@1',
    links: {
      self: '/v1/runs/' + id,
      events: '/v1/runs/' + id + '/events',
      commands: '/v1/runs/' + id + '/commands',
    },
  };
  const snapshot = {
    version: 1,
    id,
    definition: 'document-report@1',
    status: 'queued',
    terminal: false,
    expiresAt: Date.now() + 10000,
  };
  const seen: { method?: string; url?: string; authorization?: string; body: string }[] = [];
  let mode = 'success';
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    seen.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body: Buffer.concat(chunks).toString(),
    });
    response.setHeader('content-type', 'application/json');
    if (mode === 'denied') {
      response.statusCode = 401;
      response.end(JSON.stringify({ error: token }));
    } else if (mode === 'denied-html') {
      response.statusCode = 401;
      response.setHeader('content-type', 'text/html');
      response.end(`<p>${token}</p>`);
    } else if (mode === 'denied-empty') {
      response.statusCode = 403;
      response.end();
    } else if (mode === 'echo') response.end(JSON.stringify({ token }));
    else if (mode === 'invalid') response.end(JSON.stringify({ error: 'busy' }));
    else if (mode === 'wrong-id') response.end(JSON.stringify({ ...snapshot, id: randomUUID() }));
    else if (mode === 'wrong-definition')
      response.end(JSON.stringify({ ...receipt, definition: 'synthetic-update@1' }));
    else response.end(JSON.stringify(request.method === 'POST' ? receipt : snapshot));
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test listener failed');
    const host = 'http://127.0.0.1:' + address.port;
    const run = ['run', '--host', host, '--input', path];
    expect(await developerCommand(run, {})).toMatchObject({
      ok: false,
      error: 'runner_token_missing_or_invalid',
    });
    expect(
      await developerCommand(['run', '--host', 'https://example.invalid', '--input', path], env),
    ).toMatchObject({ ok: false, error: 'loopback_host_required' });
    expect(seen).toHaveLength(0);
    expect(await developerCommand(run, env)).toEqual({
      ok: true,
      requestId: submission.requestId,
      receipt,
    });
    expect(await developerCommand(run, env)).toEqual({
      ok: true,
      requestId: submission.requestId,
      receipt,
    });
    expect(seen.slice(0, 2).map((item) => JSON.parse(item.body))).toEqual([submission, submission]);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: '/v1/runs',
      authorization: 'Bearer ' + token,
    });
    const inspect = ['inspect', '--host', host, '--run-id', id];
    expect(await developerCommand(inspect, env)).toEqual({ ok: true, run: snapshot });
    expect(seen[2]).toMatchObject({ method: 'GET', url: '/v1/runs/' + id, body: '' });
    for (const [denial, status] of [
      ['denied', 401],
      ['denied-html', 401],
      ['denied-empty', 403],
    ] as const) {
      mode = denial;
      const expected = { ok: false, error: 'host_authorization_denied', status };
      expect(await developerCommand(inspect, env)).toEqual(expected);
      expect(await developerCommand(run, env)).toEqual(expected);
    }
    mode = 'echo';
    expect(await developerCommand(inspect, env)).toMatchObject({
      ok: false,
      error: 'credential_in_host_response',
    });
    mode = 'invalid';
    expect(await developerCommand(run, env)).toMatchObject({
      ok: false,
      error: 'invalid_host_response',
    });
    expect(await developerCommand(inspect, env)).toMatchObject({
      ok: false,
      error: 'invalid_host_response',
    });
    mode = 'wrong-id';
    expect(await developerCommand(inspect, env)).toMatchObject({
      ok: false,
      error: 'invalid_host_response',
    });
    mode = 'wrong-definition';
    expect(await developerCommand(run, env)).toMatchObject({
      ok: false,
      error: 'invalid_host_response',
    });
    expect(seen).toHaveLength(14);
    const doctor = await developerCommand(['doctor', '--host', host, '--json'], env);
    expect(doctor).toMatchObject({ scope: 'local-prerequisites', hostReachability: 'not_checked' });
    expect(JSON.stringify(doctor)).not.toContain(token);
    expect(seen).toHaveLength(14);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('batch validates the complete bounded report array before making any request', async () => {
  const { directory, path, submission } = await fixture();
  const env = { ISNT_AGENT_RUN_TOKEN: randomBytes(32).toString('base64url') };
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.method ?? '');
    response.setHeader('content-type', 'application/json').end('{}');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test listener failed');
    const host = 'http://127.0.0.1:' + address.port;
    const args = ['batch', '--host', host, '--input', path, '--json'];
    const first = { ...submission, requestId: 'ab12cd34-ab12-4b12-ab12-ab12cd34ef56' };
    const invalidCases = [
      { value: [], error: 'invalid_batch_size' },
      { value: first, error: 'invalid_batch_size' },
      {
        value: Array.from({ length: 26 }, () => ({ ...first, requestId: randomUUID() })),
        error: 'invalid_batch_size',
      },
      { value: [first, { ...first, requestId: 'missing' }], error: 'invalid_submission_envelope' },
      {
        value: [first, { ...first, requestId: 'ab12cd34-ab12-ab12-ab12-ab12cd34ef56' }],
        error: 'invalid_submission_envelope',
      },
      {
        value: [first, { ...first, requestId: 'ab12cd34-ab12-4b12-0b12-ab12cd34ef56' }],
        error: 'invalid_submission_envelope',
      },
      {
        value: [first, { ...first, requestId: randomUUID(), input: { sourceId: 'fixture' } }],
        error: 'invalid_submission_input',
      },
      { value: [first, first], error: 'duplicate_batch_request_id' },
      {
        value: [first, { ...first, requestId: first.requestId.toUpperCase() }],
        error: 'duplicate_batch_request_id',
      },
      {
        value: [
          first,
          {
            ...first,
            requestId: randomUUID(),
            workflow: 'synthetic-update',
            input: { value: 'proposed', scenario: 'normal' },
          },
        ],
        error: 'batch_report_only',
      },
      {
        value: [
          first,
          {
            ...first,
            requestId: randomUUID(),
            workflow: 'reviewed-capability',
            input: { capability: { id: 'cap@1', digest: 'a'.repeat(64) }, args: {}, resource: {} },
          },
        ],
        error: 'batch_report_only',
      },
    ];
    for (const { value, error } of invalidCases) {
      await writeFile(path, JSON.stringify(value));
      expect(await developerCommand(args, env)).toEqual({ ok: false, error });
      expect(seen).toHaveLength(0);
    }
    const source = first.input;
    const module = { id: 'region-check@1', digest: 'a'.repeat(64) };
    const ref = {
      version: 1,
      sourceId: 'notice-1',
      revision: 1,
      mediaType: 'text/plain',
      sha256: 'b'.repeat(64),
    };
    const pinned = { ...source, module, evidence: [ref] };
    const malformedInputs = [
      { ...source, unexpected: true },
      ...['', '_start', 'has space', 'x'.repeat(81), 'source\n'].map((sourceId) => ({
        ...source,
        sourceId,
      })),
      ...['', 'x'.repeat(4097), 'bad\u0000text', 'bad\ud800', '\udfff'].map((text) => ({
        ...source,
        text,
      })),
      ...[
        'module',
        null,
        { id: module.id },
        { ...module, unexpected: true },
        { ...module, id: 'bad@0' },
        { ...module, id: 'x'.repeat(79) + '@1' },
        { ...module, id: 'bad@1\n' },
        { ...module, digest: 'A'.repeat(64) },
        { ...module, digest: module.digest + '\n' },
      ].map((badModule) => ({ ...source, module: badModule })),
      { ...source, evidence: [ref] },
      ...[
        null,
        {},
        [],
        Array.from({ length: 5 }, (_, i) => ({ ...ref, revision: i + 1 })),
        [ref, { ...ref, sha256: 'c'.repeat(64) }],
        [null],
      ].map((evidence) => ({ ...pinned, evidence })),
      ...[
        { ...ref, unexpected: true },
        { ...ref, version: 2 },
        { ...ref, sourceId: 'bad source' },
        { ...ref, sourceId: 'x'.repeat(81) },
        { ...ref, sourceId: 'bad\n' },
        { ...ref, revision: 0 },
        { ...ref, revision: 1.5 },
        { ...ref, revision: Number.MAX_SAFE_INTEGER + 1 },
        { ...ref, revision: '1' },
        { ...ref, mediaType: 'text/html' },
        { ...ref, sha256: '0' },
        { ...ref, sha256: ref.sha256 + '\n' },
      ].map((invalidRef) => ({ ...pinned, evidence: [invalidRef] })),
    ];
    for (const input of malformedInputs) {
      await writeFile(path, JSON.stringify([first, { ...first, requestId: randomUUID(), input }]));
      expect(await developerCommand(args, env)).toEqual({
        ok: false,
        error: 'invalid_submission_input',
      });
      expect(seen).toHaveLength(0);
    }
    await writeFile(path, Buffer.alloc(64 * 1024 + 1));
    expect(await developerCommand(args, env)).toEqual({
      ok: false,
      error: 'input_file_required_or_too_large',
    });
    await writeFile(path, JSON.stringify([first]));
    const alias = join(directory, 'batch-symlink.json');
    await symlink(path, alias);
    expect(await developerCommand(['batch', '--host', host, '--input', alias], env)).toEqual({
      ok: false,
      error: 'input_file_required_or_too_large',
    });
    expect(await developerCommand(args, {})).toEqual({
      ok: false,
      error: 'runner_token_missing_or_invalid',
    });
    expect(
      await developerCommand(['batch', '--host', 'https://example.invalid', '--input', path], env),
    ).toEqual({ ok: false, error: 'loopback_host_required' });
    expect(seen).toHaveLength(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('batch submits in file order, preserves exact retries, validates receipts and stops on authorization denial', async () => {
  const { directory, path, submission } = await fixture();
  const token = randomBytes(32).toString('base64url');
  const env = { ISNT_AGENT_RUN_TOKEN: token };
  const submissions = [
    submission,
    {
      ...submission,
      requestId: randomUUID(),
      input: {
        ...submission.input,
        text: 'Synthetic text 🙂',
        module: { id: 'region-check@1', digest: 'a'.repeat(64) },
        evidence: [
          {
            version: 1,
            sourceId: 'notice-1',
            revision: 1,
            mediaType: 'text/plain',
            sha256: 'b'.repeat(64),
          },
          {
            version: 1,
            sourceId: 'notice-1',
            revision: Number.MAX_SAFE_INTEGER,
            mediaType: 'application/json',
            sha256: 'c'.repeat(64),
          },
        ],
      },
    },
    { ...submission, requestId: randomUUID() },
  ];
  const receipts = submissions.map((command) => {
    const id = randomUUID();
    return {
      version: 1,
      id,
      definition: 'document-report@1',
      ...('module' in command.input ? { module: command.input.module } : {}),
      links: {
        self: '/v1/runs/' + id,
        events: '/v1/runs/' + id + '/events',
        commands: '/v1/runs/' + id + '/commands',
      },
    };
  });
  const seen: { method?: string; url?: string; authorization?: string; body: unknown }[] = [];
  let mode = '503';
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body,
    });
    const index = submissions.findIndex((item) => item.requestId === body.requestId);
    const receipt = receipts[index];
    response.setHeader('content-type', 'application/json');
    if (index === 1 && ['401', '403', '503'].includes(mode)) {
      response.statusCode = Number(mode);
      response.end(JSON.stringify({ error: `private host error ${token}` }));
    } else if (index === 1 && mode === '401-html') {
      response.statusCode = 401;
      response.setHeader('content-type', 'text/html');
      response.end(`<p>private host error ${token}</p>`);
    } else if (index === 1 && mode === '403-empty') {
      response.statusCode = 403;
      response.end();
    } else if (index === 1 && mode === 'wrong-pin') {
      response.end(
        JSON.stringify({ ...receipt, module: { id: 'region-check@1', digest: 'b'.repeat(64) } }),
      );
    } else if (index === 1 && mode === 'credential') {
      response.end(JSON.stringify({ ...receipt, detail: token }));
    } else if (index === 1 && mode === 'disconnect') {
      request.socket.destroy();
    } else {
      response.end(JSON.stringify(receipt));
    }
  });
  try {
    await writeFile(path, JSON.stringify(submissions));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test listener failed');
    const host = 'http://127.0.0.1:' + address.port;
    const args = ['batch', '--host', host, '--input', path, '--json'];
    const success = submissions.map((item, index) => ({
      requestId: item.requestId,
      ok: true,
      admission: 'confirmed',
      receipt: receipts[index],
    }));
    const failure = (error: string, status?: number) => ({
      requestId: submissions[1]!.requestId,
      ok: false,
      admission: 'unconfirmed',
      error,
      ...(status === undefined ? {} : { status }),
    });
    const expectRequests = (from: number, commands: typeof submissions) => {
      expect(seen.slice(from)).toEqual(
        commands.map((body) => ({
          method: 'POST',
          url: '/v1/runs',
          authorization: 'Bearer ' + token,
          body,
        })),
      );
    };
    const report = await developerCommand(args, env);
    expect(report).toEqual({
      ok: false,
      results: [success[0], failure('host_request_rejected', 503), success[2]],
    });
    expect(JSON.stringify(report)).not.toContain(token);
    expect(JSON.stringify(report)).not.toContain('private host error');
    expectRequests(0, submissions);
    mode = 'success';
    expect(await developerCommand(args, env)).toEqual({ ok: true, results: success });
    expectRequests(3, submissions);
    for (const [denial, deniedStatus] of [
      ['401', 401],
      ['403', 403],
      ['401-html', 401],
      ['403-empty', 403],
    ] as const) {
      const start = seen.length;
      mode = denial;
      const denied = await developerCommand(args, env);
      expect(denied).toEqual({
        ok: false,
        results: [
          success[0],
          failure('host_authorization_denied', deniedStatus),
          {
            requestId: submissions[2]!.requestId,
            ok: false,
            admission: 'not_attempted',
            error: 'not_attempted_after_authorization_denied',
          },
        ],
      });
      expect(JSON.stringify(denied)).not.toContain(token);
      expectRequests(start, submissions.slice(0, 2));
    }
    for (const [nextMode, error] of [
      ['wrong-pin', 'invalid_host_response'],
      ['credential', 'credential_in_host_response'],
      ['disconnect', 'host_connection_failed'],
    ]) {
      const start = seen.length;
      mode = nextMode!;
      const result = await developerCommand(args, env);
      expect(result).toEqual({ ok: false, results: [success[0], failure(error!), success[2]] });
      expect(JSON.stringify(result)).not.toContain(token);
      expectRequests(start, submissions);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
