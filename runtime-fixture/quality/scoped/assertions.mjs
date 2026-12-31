import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonical, digest } from '../assertions.mjs';

const equal = (a, b) => assert.equal(canonical(a), canonical(b));
const exact = (value, keys) => {
  assert(value && typeof value === 'object' && !Array.isArray(value));
  equal(Object.keys(value).sort(), keys.split(' ').sort());
};
const uuid = (value) =>
  assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const hex = (value) => assert.match(value, /^[0-9a-f]{64}$/);
const legacyIds = [
  'report-matched',
  'report-difference',
  'report-ambiguous',
  'report-unavailable',
  'module-pinned',
  'capability-revised',
];
const citationIds = ['module-cited', 'module-citation-invalid'];
const citedCapabilityId = 'capability-cited-revised';
const scope = 'controlled-scoped-postgres';
const counts = { effects: 0, proposals: 0, decisions: 0 };
const shaText = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
function report(spec, d) {
  exact(d, 'runId input sourceDigest persistedResult snapshot reads ledger destination');
  const source = { sourceId: 'inspection-note-1', text: spec.text };
  equal(d.input, source);
  equal(d.sourceDigest, digest(source));
  const result = {
    version: 1,
    sourceId: source.sourceId,
    sourceDigest: d.sourceDigest,
    status: spec.disposition,
    sourceEvidence:
      spec.observedValue === null
        ? null
        : {
            recordId: 'record-001',
            recordLine: 'Record: record-001',
            observedLine: 'Observed value: ' + spec.observedValue,
            observedValue: spec.observedValue,
          },
  };
  if (spec.recordValue !== null) {
    const record = { recordId: 'record-001', value: spec.recordValue };
    result.recordEvidence = { ...record, digest: digest(record) };
  }
  equal(d.persistedResult, result);
  exact(d.snapshot, 'version id definition status terminal outcome expiresAt');
  equal(d.snapshot, {
    version: 1,
    id: d.runId,
    definition: 'document-report@1',
    status: 'succeeded',
    terminal: true,
    outcome: { kind: 'document-report', report: result },
    expiresAt: d.snapshot.expiresAt,
  });
  assert(Number.isSafeInteger(d.snapshot.expiresAt) && d.snapshot.expiresAt > 0);
  equal(
    d.reads,
    spec.readStatus === null
      ? []
      : [
          {
            runId: d.runId,
            method: 'GET',
            path: '/records/document-unit_41/record-001',
            status: spec.readStatus,
            record:
              spec.recordValue === null
                ? null
                : { recordId: 'record-001', value: spec.recordValue },
          },
        ],
  );
  equal(d.ledger, counts);
  equal(d.destination, { writes: 0, dispatches: 0 });
}
function moduleReport(spec, d) {
  exact(
    d,
    'runId tenantId input sourceDigest evidenceContext persistedResult snapshot hostCalls counts events ledger',
  );
  equal(d.tenantId, spec.tenant);
  const ref = {
    version: 1,
    sourceId: spec.referenceId,
    revision: 1,
    sha256: shaText(spec.evidenceContent),
    mediaType: 'text/plain',
  };
  const module = {
    id: spec.moduleId,
    digest: digest({
      id: spec.moduleId,
      implementationSha256: digest('controlled-application-v1'),
      readCapability: spec.read,
      modelRoute: spec.model,
      deadlineMs: 3000,
      evidencePolicy: 'source-selection@1',
    }),
  };
  const source = { sourceId: spec.sourceId, text: spec.text, module, evidence: [ref] };
  equal(d.input, source);
  equal(d.sourceDigest, digest(source));
  const contextDigest = digest([
    'evidence-context-v1',
    spec.tenant,
    d.runId,
    d.sourceDigest,
    [ref],
  ]);
  equal(d.evidenceContext, {
    digest: contextDigest,
    snapshots: [{ reference: ref, content: spec.evidenceContent }],
  });
  const operationKey = digest(['report-module-v1', spec.tenant, d.runId, d.sourceDigest]);
  const result = {
    module,
    sourceDigest: digest({ sourceId: spec.sourceId, text: spec.text, evidence: [ref] }),
    operationKey,
    evidence: [ref],
    contextDigest,
    status: 'module_completed',
    output: spec.output,
    outputDigest: digest(spec.output),
  };
  equal(d.persistedResult, result);
  exact(d.snapshot, 'version id definition module status terminal outcome expiresAt');
  equal(d.snapshot, {
    version: 1,
    id: d.runId,
    definition: 'document-report@1',
    module,
    status: 'succeeded',
    terminal: true,
    outcome: { kind: 'module-report', report: result },
    expiresAt: d.snapshot.expiresAt,
  });
  assert(Number.isSafeInteger(d.snapshot.expiresAt) && d.snapshot.expiresAt > 0);
  equal(d.counts, { catalog: 1, read: 1, model: 1 });
  assert.equal(d.hostCalls.length, 2);
  for (const call of d.hostCalls) {
    exact(call, 'kind name operationKey result');
    equal(call.operationKey, digest([operationKey, call.kind, call.name]));
    equal(call.result, { status: 'ready' });
  }
  equal(
    d.hostCalls.map((c) => [c.kind, c.name]),
    [
      ['read', spec.read],
      ['model', spec.model],
    ],
  );
  assert.notEqual(d.hostCalls[0].operationKey, d.hostCalls[1].operationKey);
  equal(
    d.events.map((e) => {
      exact(e, 'source_key type');
      return [e.source_key, e.type];
    }),
    [
      ['admission', 'admitted'],
      ['report/start', 'report_started'],
      ['module/read', 'module_read_reserved'],
      ['module/model', 'module_model_reserved'],
      ['terminal', 'succeeded'],
    ],
  );
  equal(d.ledger, counts);
}
function citedModule(spec, d) {
  exact(
    d,
    'runId tenantId input sourceDigest expiresAt evidenceContext persistedStatus persistedResult snapshot candidates counts events ledger',
  );
  equal(d.tenantId, spec.tenant);
  const ref = {
    version: 1,
    sourceId: spec.referenceId,
    revision: spec.sourceRevision,
    sha256: shaText(spec.evidenceContent),
    mediaType: 'text/plain',
  };
  const module = {
    id: spec.moduleId,
    digest: digest({
      id: spec.moduleId,
      implementationSha256: digest('controlled-application-v1'),
      evidencePolicy: 'source-selection@1',
      citedOutputFields: spec.citedFields,
      deadlineMs: 3000,
    }),
  };
  const source = { sourceId: spec.sourceId, text: spec.text, module, evidence: [ref] };
  equal(d.input, source);
  equal(d.sourceDigest, digest(source));
  const contextDigest = digest([
    'evidence-context-v1',
    spec.tenant,
    d.runId,
    d.sourceDigest,
    [ref],
  ]);
  equal(d.evidenceContext, {
    digest: contextDigest,
    snapshots: [{ reference: ref, content: spec.evidenceContent }],
  });
  const content = Buffer.from(spec.evidenceContent, 'utf8');
  const locator = Buffer.from(spec.citationText, 'utf8');
  const startByte = content.indexOf(locator);
  assert(startByte >= 0 && content.indexOf(locator, startByte + 1) === -1);
  const endByte = startByte + locator.length;
  equal(
    new TextDecoder('utf-8', { fatal: true }).decode(content.subarray(startByte, endByte)),
    spec.citationText,
  );
  assert.throws(() =>
    new TextDecoder('utf-8', { fatal: true }).decode(content.subarray(startByte + 1, endByte)),
  );
  const citations = spec.citedFields.map((field) => ({
    field,
    reference: ref,
    startByte,
    endByte,
    sha256: shaText(spec.citationText),
  }));
  const accepted = spec.disposition === 'module_completed';
  const candidateCitations = accepted
    ? citations
    : [{ ...citations[0], startByte: startByte + 1 }, ...citations.slice(1)];
  equal(d.candidates, [{ output: spec.output, citations: candidateCitations }]);
  const result = {
    module,
    sourceDigest: digest({ sourceId: spec.sourceId, text: spec.text, evidence: [ref] }),
    operationKey: digest(['report-module-v1', spec.tenant, d.runId, d.sourceDigest]),
    evidence: [ref],
    contextDigest,
    status: spec.disposition,
    ...(accepted
      ? {
          output: spec.output,
          outputDigest: digest(spec.output),
          citations,
          citationsDigest: digest([
            'report-citations-v1',
            contextDigest,
            digest(spec.output),
            citations,
          ]),
        }
      : { reason: 'invalid_module_output' }),
  };
  equal(d.persistedResult, result);
  const status = accepted ? 'succeeded' : 'failed';
  equal(d.persistedStatus, status);
  assert(Number.isSafeInteger(d.expiresAt) && d.expiresAt > 0);
  equal(d.snapshot, {
    version: 1,
    id: d.runId,
    definition: 'document-report@1',
    module,
    status,
    terminal: true,
    expiresAt: d.expiresAt,
    outcome: accepted
      ? { kind: 'module-report', report: result }
      : { kind: 'refusal', reason: 'invalid_module_output' },
  });
  equal(d.counts, { catalog: 1, read: 0, model: 0, module: 1 });
  equal(d.events, [
    { source_key: 'admission', type: 'admitted' },
    { source_key: 'report/start', type: 'report_started' },
    { source_key: 'terminal', type: status },
  ]);
  equal(d.ledger, counts);
}
function cap(spec, d) {
  const cited = spec.id === citedCapabilityId;
  exact(
    d,
    'runId run originalEffect revisedEffect originalReview revisedReview decisions revisions reconciled events effects denials beforeApproval independent snapshot' +
      (cited
        ? ' proposals evidenceContext unknownSnapshot catalogReads receiptLookups dispatchAttempts'
        : ''),
  );
  const owner = { tenantId: spec.tenant, actorId: spec.owner, role: 'runner' };
  const reviewer = { tenantId: spec.tenant, actorId: spec.reviewer, role: 'reviewer' };
  const reconciler = cited ? { ...reviewer, actorId: spec.reconciler } : reviewer;
  const crossRunner = { ...owner, tenantId: spec.otherTenant },
    crossReviewer = { ...crossRunner, role: 'reviewer' };
  const destinationBindingDigest = digest(['reviewed-destination-v1', spec.destination]);
  const capability = {
    id: spec.capability,
    digest: digest({
      id: spec.capability,
      implementationSha256: digest('synthetic adapter v1'),
      contractSha256: digest('resource args receipt v1'),
      destinationBindingDigest,
      deadlineMs: 1000,
      ...(cited
        ? { evidencePolicy: 'asset-proof@1', citedArgumentFields: ['quantity', 'note'] }
        : {}),
    }),
  };
  const { originalEffect: o, revisedEffect: r } = d;
  const ref = cited
    ? {
        version: 1,
        sourceId: spec.referenceId,
        revision: spec.sourceRevision,
        mediaType: 'text/plain',
        sha256: shaText(spec.evidenceContent),
      }
    : undefined;
  const binding = cited
    ? {
        evidence: [ref],
        contextDigest: digest([
          'evidence-context-v1',
          spec.tenant,
          d.runId,
          digest(['reviewed-capability-context-v1', capability, spec.resource, [ref]]),
          [ref],
        ]),
      }
    : undefined;
  const locators = (ranges) =>
    ranges.map(({ field, startByte, endByte }) => {
      const bytes = Buffer.from(spec.evidenceContent, 'utf8');
      assert(
        Number.isInteger(startByte) &&
          Number.isInteger(endByte) &&
          startByte >= 0 &&
          endByte > startByte &&
          endByte <= bytes.length,
      );
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        bytes.subarray(startByte, endByte),
      );
      return { field, reference: ref, startByte, endByte, sha256: shaText(text) };
    });
  const originalCitations = cited ? locators(spec.originalRanges) : undefined;
  const revisedCitations = cited ? locators(spec.revisedRanges) : undefined;
  if (cited) {
    equal(spec.originalArgs, spec.approvedArgs);
    assert.notEqual(canonical(originalCitations), canonical(revisedCitations));
    equal(d.evidenceContext, {
      digest: binding.contextDigest,
      snapshots: [{ reference: ref, content: spec.evidenceContent }],
    });
  }
  for (const [effect, args, citations] of [
    [o, spec.originalArgs, originalCitations],
    [r, spec.approvedArgs, revisedCitations],
  ]) {
    exact(
      effect,
      'version type operationId tenantId capability destinationBindingDigest resource args' +
        (cited ? ' evidence contextDigest citations' : ''),
    );
    uuid(effect.operationId);
    hex(effect.destinationBindingDigest);
    equal(effect, {
      version: 1,
      type: 'effect.reviewed-capability',
      operationId: effect.operationId,
      tenantId: spec.tenant,
      capability,
      destinationBindingDigest,
      resource: spec.resource,
      args,
      ...(cited ? { ...binding, citations } : {}),
    });
  }
  assert.notEqual(o.operationId, r.operationId);
  const oldDigest = digest(o),
    newDigest = digest(r);
  assert.notEqual(oldDigest, newDigest);
  if (cited) {
    assert.equal(d.proposals.length, 2);
    const firstRequest = d.proposals[0].input.command.requestId;
    uuid(firstRequest);
    for (const [index, effect, proposalDigest] of [
      [0, o, oldDigest],
      [1, r, newDigest],
    ]) {
      const proposal = d.proposals[index];
      equal(proposal, {
        digest: proposalDigest,
        revision: index + 1,
        input: {
          version: 2,
          runId: d.runId,
          tenantId: spec.tenant,
          operationId: effect.operationId,
          command: {
            version: 1,
            type: 'run.reviewed-capability',
            requestId: firstRequest,
            capability,
            resource: spec.resource,
            args: effect.args,
            evidence: [ref],
            citations: effect.citations,
          },
          effect,
          proposalDigest,
          expiresAt: d.proposals[0].input.expiresAt,
        },
      });
    }
    assert(
      Number.isSafeInteger(d.proposals[0].input.expiresAt) && d.proposals[0].input.expiresAt > 0,
    );
  }
  for (const [review, effect, revision] of [
    [d.originalReview, o, 1],
    [d.revisedReview, r, 2],
  ]) {
    equal(review, {
      kind: 'capability-review',
      tenantId: spec.tenant,
      proposalDigest: digest(effect),
      proposalRevision: revision,
      operationId: effect.operationId,
      capability,
      destinationBindingDigest,
      resource: spec.resource,
      args: effect.args,
      ...(cited ? { ...binding, citations: effect.citations } : {}),
    });
  }
  equal(d.run, {
    id: d.runId,
    tenant_id: spec.tenant,
    principal: owner,
    current_digest: newDigest,
    status: 'unknown_external_result',
  });
  if (cited) {
    const empty = (operationId) => ({ operationId, dispatches: 0, receipts: 0, receipt: null });
    equal(d.beforeApproval, {
      original: empty(o.operationId),
      current: empty(r.operationId),
      decisions: 0,
      attempts: [],
    });
    equal(d.dispatchAttempts, [{ operationId: r.operationId, proposalDigest: newDigest }]);
    equal(d.catalogReads, 1);
    equal(d.receiptLookups, 1);
  } else equal(d.beforeApproval, { dispatches: 0, receipts: 0, decisions: 0 });
  exact(d.denials, 'crossRead self stale crossApprove');
  for (const [name, principal, status, proposalDigest] of [
    ['crossRead', crossRunner, 404, null],
    ['self', { ...owner, role: 'reviewer' }, 403, cited ? newDigest : oldDigest],
    ['stale', reconciler, 409, oldDigest],
    ['crossApprove', crossReviewer, 404, newDigest],
  ]) {
    const denial = d.denials[name];
    exact(denial, 'principal status command');
    equal(denial.principal, principal);
    equal(denial.status, status);
    if (proposalDigest === null) equal(denial.command, null);
    else {
      uuid(denial.command.requestId);
      equal(denial.command, {
        version: 1,
        type: 'review.decide',
        requestId: denial.command.requestId,
        proposalDigest,
        decision: 'approve',
      });
    }
  }
  assert.equal(d.decisions.length, 1);
  const decision = d.decisions[0];
  exact(decision, 'run_id tenant_id command principal id');
  uuid(decision.id);
  uuid(decision.command.requestId);
  equal(decision, {
    run_id: d.runId,
    tenant_id: spec.tenant,
    id: decision.id,
    principal: reviewer,
    command: {
      version: 1,
      type: 'review.decide',
      requestId: decision.command.requestId,
      proposalDigest: newDigest,
      decision: 'approve',
    },
  });
  assert.equal(d.revisions.length, 1);
  const revision = d.revisions[0];
  exact(revision, 'id run_id tenant_id command principal');
  uuid(revision.id);
  uuid(revision.command.requestId);
  equal(revision, {
    id: revision.id,
    run_id: d.runId,
    tenant_id: spec.tenant,
    principal: owner,
    command: {
      version: 1,
      type: 'proposal.revise-capability',
      requestId: revision.command.requestId,
      expectedDigest: oldDigest,
      args: spec.approvedArgs,
      ...(cited ? { citations: revisedCitations } : {}),
    },
  });
  const events = d.events;
  let prior = 0n;
  for (const e of events) {
    exact(e, 'id source_key type');
    assert.match(e.id, /^[1-9][0-9]*$/);
    assert(BigInt(e.id) > prior);
    prior = BigInt(e.id);
  }
  const approved = events.filter((e) => e.type === 'approved'),
    started = events.filter((e) => e.type === 'effect_started');
  assert.equal(approved.length, 1);
  assert.equal(started.length, 1);
  assert.equal(approved[0].source_key, 'decision/' + decision.id);
  assert(BigInt(approved[0].id) < BigInt(started[0].id));
  const uniqueEvent = (key, type) => {
    const matching = events.filter((e) => e.source_key === key);
    assert.equal(matching.length, 1);
    assert.equal(matching[0].type, type);
    return BigInt(matching[0].id);
  };
  const proposed = uniqueEvent('revise/' + revision.id, 'proposal_revised');
  const applied = uniqueEvent('revision-applied/' + revision.id, 'revision_applied');
  assert(proposed < applied && applied < BigInt(approved[0].id));
  assert.equal(events.filter((e) => e.type === 'revision_applied').length, 1);
  assert.equal(events.filter((e) => e.source_key === 'effect/result').length, 1);
  assert.equal(events.filter((e) => e.source_key === 'terminal').length, 1);
  assert.equal(d.effects.length, 2);
  const old = d.effects.find((e) => e.operation_id === o.operationId),
    next = d.effects.find((e) => e.operation_id === r.operationId);
  for (const e of d.effects) exact(e, 'operation_id status epoch result');
  assert.equal(old.status, 'superseded');
  assert.equal(old.epoch, 0);
  assert.equal(old.result, null);
  assert.equal(next.status, 'unknown_external_result');
  assert.equal(next.epoch, 1);
  equal(next.result, { status: 'unknown_external_result' });
  assert.equal(d.independent.length, 2);
  const priorDestination = d.independent.find((e) => e.operationId === o.operationId),
    current = d.independent.find((e) => e.operationId === r.operationId);
  equal(priorDestination, {
    operationId: o.operationId,
    dispatches: 0,
    receipts: 0,
    receipt: null,
  });
  uuid(current.receipt.evidence.transactionId);
  const receipt = {
    kind: 'capability-receipt',
    operationId: r.operationId,
    tenantId: spec.tenant,
    proposalDigest: newDigest,
    capability,
    evidence: {
      transactionId: current.receipt.evidence.transactionId,
      updatedQuantity: spec.approvedArgs.quantity,
    },
  };
  equal(current, { operationId: r.operationId, dispatches: 1, receipts: 1, receipt });
  const snap = d.snapshot;
  exact(snap, 'version id definition status terminal operationId outcome reconciliation expiresAt');
  uuid(snap.reconciliation.attempt.commandId);
  assert.equal(d.reconciled.length, 1);
  const reconciliation = d.reconciled[0];
  exact(reconciliation, 'id run_id tenant_id command principal result');
  uuid(reconciliation.command.requestId);
  equal(reconciliation, {
    id: snap.reconciliation.attempt.commandId,
    run_id: d.runId,
    tenant_id: spec.tenant,
    principal: reconciler,
    command: {
      version: 1,
      type: 'effect.reconcile',
      requestId: reconciliation.command.requestId,
      proposalDigest: newDigest,
      operationId: r.operationId,
    },
    result: { status: spec.receiptDisposition, receipt },
  });

  assert(Number.isSafeInteger(snap.expiresAt) && snap.expiresAt > 0);
  if (cited) {
    equal(d.unknownSnapshot, {
      version: 1,
      id: d.runId,
      definition: 'reviewed-capability@1',
      status: 'unknown',
      terminal: true,
      operationId: r.operationId,
      outcome: { kind: 'unknown' },
      reconciliation: { proposalDigest: newDigest, operationId: r.operationId },
      expiresAt: d.proposals[0].input.expiresAt,
    });
    assert.equal(snap.expiresAt, d.proposals[0].input.expiresAt);
    uniqueEvent('terminal', 'unknown_external_result');
    const reconciled = events.filter((event) => event.type === 'receipt_reconciled');
    assert.equal(reconciled.length, 1);
    const requested = uniqueEvent(
      'reconciliation/' + reconciliation.id,
      'reconciliation_requested',
    );
    const recovered = uniqueEvent(
      'reconciliation-result/' + reconciliation.id,
      'receipt_reconciled',
    );
    assert(uniqueEvent('terminal', 'unknown_external_result') < requested && requested < recovered);
  }
  equal(snap, {
    version: 1,
    id: d.runId,
    definition: 'reviewed-capability@1',
    status: spec.result,
    terminal: true,
    operationId: r.operationId,
    outcome: { kind: 'unknown' },
    reconciliation: {
      proposalDigest: newDigest,
      operationId: r.operationId,
      attempt: {
        commandId: snap.reconciliation.attempt.commandId,
        result: { status: spec.receiptDisposition, receipt },
        expiresAt: snap.reconciliation.attempt.expiresAt,
      },
    },
    expiresAt: snap.expiresAt,
  });
}

export function evaluateScopedQuality(manifest, observations) {
  const ids =
    manifest?.version === 3
      ? [...legacyIds, ...citationIds, citedCapabilityId]
      : manifest?.version === 2
        ? [...legacyIds, ...citationIds]
        : legacyIds;
  const checks = [];
  const check = (id, fn) => {
    try {
      fn();
      checks.push({ id, pass: true });
    } catch {
      checks.push({ id, pass: false });
    }
  };
  check('manifest-and-case-completeness', () => {
    exact(manifest, 'version suite scope cases');
    assert([1, 2, 3].includes(manifest.version));
    equal(manifest.suite, 'scoped-controlled-quality');
    equal(manifest.scope, scope);
    equal(
      manifest.cases.map((c) => c.id),
      ids,
    );
    for (const c of manifest.cases) {
      if (c.id.startsWith('report-')) {
        exact(c, 'id kind text disposition observedValue readStatus recordValue');
        equal(c.kind, 'builtin-report');
      } else if (c.id === 'module-pinned') {
        exact(
          c,
          'id kind tenant sourceId text referenceId evidenceContent moduleId output read model',
        );
        equal(c.kind, 'protected-module');
      } else if (citationIds.includes(c.id)) {
        exact(
          c,
          'id kind tenant sourceId text referenceId sourceRevision evidenceContent moduleId output citedFields citationText disposition',
        );
        equal(c.kind, 'protected-cited-module');
        equal(c.disposition, c.id === 'module-cited' ? 'module_completed' : 'module_refused');
      } else {
        const cited = c.id === citedCapabilityId;
        exact(
          c,
          'id kind tenant otherTenant owner reviewer capability resource originalArgs approvedArgs result receiptDisposition destination' +
            (cited
              ? ' reconciler evidenceContent referenceId sourceRevision originalRanges revisedRanges'
              : ''),
        );
        equal(c.kind, cited ? 'protected-cited-capability' : 'protected-reviewed-capability');
      }
    }
    assert(Array.isArray(observations));
    equal(observations.map((o) => o.id).sort(), [...ids].sort());
    const runIds = observations.map((o) => o.data.runId);
    runIds.forEach(uuid);
    assert.equal(new Set(runIds).size, ids.length);
  });
  for (const id of ids)
    check(id, () => {
      const spec = manifest.cases.find((c) => c.id === id),
        observation = observations.find((o) => o.id === id);
      exact(observation, 'version id scope data');
      equal(observation.version, id === citedCapabilityId ? 3 : citationIds.includes(id) ? 2 : 1);
      equal(observation.scope, scope);
      uuid(observation.data.runId);
      if (id.startsWith('report-')) report(spec, observation.data);
      else if (id === 'module-pinned') moduleReport(spec, observation.data);
      else if (citationIds.includes(id)) citedModule(spec, observation.data);
      else cap(spec, observation.data);
    });
  const passed = checks.filter((c) => c.pass).length;
  return {
    passed: passed === checks.length,
    checks,
    metrics: { requiredChecks: { numerator: passed, denominator: checks.length } },
  };
}
