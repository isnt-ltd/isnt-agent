import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  linkSync,
  realpathSync,
  truncateSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadScopedReplayBundle } from './replay-scoped-histories.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const executionId = '10000000-0000-4000-8000-000000000001';
const workflowId = 'isnt-fixture/synthetic/10000000-0000-4000-8000-000000000002';
function fixture(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'isnt-replay-contract-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const history = {
    events: [
      {
        eventId: '1',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
        workflowExecutionStartedEventAttributes: {
          workflowId,
          originalExecutionRunId: executionId,
          workflowType: { name: 'reviewedUpdate' },
        },
      },
    ],
  };
  const manifest = {
    version: 1,
    mode: 'synthetic',
    sdkVersion: '1.28.0',
    negativeControl: 'one',
    entries: [],
  };
  function add(id, phase, body = history, override = {}) {
    const bytes = JSON.stringify(body);
    const entry = {
      id,
      phase,
      workflowId,
      executionId,
      file: id + '.json',
      eventCount: body.events.length,
      sha256: sha(bytes),
      ...override,
    };
    writeFileSync(join(directory, id + '.json'), bytes, { mode: 0o600 });
    manifest.entries.push(entry);
    return entry;
  }
  add('one', 'parked');
  function pin() {
    const bytes = JSON.stringify(manifest);
    writeFileSync(join(directory, 'manifest.json'), bytes, { mode: 0o600 });
    return sha(bytes);
  }
  return {
    directory,
    manifest,
    history,
    add,
    pin,
    load: () => loadScopedReplayBundle(directory, pin()),
  };
}
test('scoped replay loader verifies the pinned inventory and distinct captures of the same execution', (t) => {
  const f = fixture(t);
  const later = structuredClone(f.history);
  later.events.push({ eventId: '2', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED' });
  f.add('two', 'cancelled', later);
  const result = f.load();
  assert.deepEqual(
    result.entries.map((entry) => [entry.id, entry.phase, entry.eventCount]),
    [
      ['one', 'parked', 1],
      ['two', 'cancelled', 2],
    ],
  );
  assert.equal(result.negativeControl, 'one');
  assert.throws(() => loadScopedReplayBundle(f.directory, 'a'.repeat(64)), /manifest_pin/);
});
test('scoped replay loader rejects malformed version, duplicate identities, escaped or extra paths', async (t) => {
  for (const change of [
    (f) => {
      f.manifest.sdkVersion = '0.1.0';
    },
    (f) => {
      f.manifest.entries[0].file = '../one.json';
    },
    (f) => {
      f.manifest.entries[0].id = 'one\n';
    },
    (f) => {
      f.manifest.negativeControl = 'missing';
    },
    (f) => {
      f.manifest.entries.push(f.manifest.entries[0]);
    },
    (f) => {
      const later = structuredClone(f.history);
      later.events.push({ eventId: '2' });
      f.add('two', 'parked', later);
    },
    (f) => {
      const later = structuredClone(f.history);
      later.events.push({ eventId: '2' });
      f.add('two', 'cancelled', later, { executionId: '10000000-0000-4000-8000-000000000003' });
    },
    (f) => {
      f.add('two', 'cancelled');
    },
    (f) => {
      writeFileSync(join(f.directory, 'unlisted.json'), '{}');
    },
    (f) => {
      f.manifest.entries[0].unexpected = 'value';
    },
  ]) {
    await t.test('invalid bundle', (sub) => {
      const f = fixture(sub);
      change(f);
      assert.throws(() => f.load());
    });
  }
});
test('scoped replay loader rejects altered history, event count/order and identity binding', async (t) => {
  for (const change of [
    (f) => {
      writeFileSync(join(f.directory, 'one.json'), '{}');
    },
    (f) => {
      f.manifest.entries[0].eventCount = 2;
    },
    (f) => {
      f.history.events[0].eventId = '2';
    },
    (f) => {
      f.history.events[0].workflowExecutionStartedEventAttributes.originalExecutionRunId =
        '10000000-0000-4000-8000-000000000003';
    },
    (f) => {
      f.history.events[0].workflowExecutionStartedEventAttributes.workflowId =
        'isnt-fixture/another/10000000-0000-4000-8000-000000000002';
    },
    (f) => {
      f.history.events[0].workflowExecutionStartedEventAttributes.workflowType.name =
        'documentReport';
    },
  ]) {
    await t.test('invalid history', (sub) => {
      const f = fixture(sub);
      const original = JSON.stringify(f.history);
      change(f);
      if (JSON.stringify(f.history) !== original) {
        const bytes = JSON.stringify(f.history);
        writeFileSync(join(f.directory, 'one.json'), bytes);
        f.manifest.entries[0].sha256 = sha(bytes);
      }
      assert.throws(() => f.load());
    });
  }
});
test('scoped replay loader refuses symlink, hardlink and over-limit inputs', async (t) => {
  for (const mutate of [
    (f) => {
      const p = join(f.directory, 'one.json');
      rmSync(p);
      symlinkSync('/dev/null', p);
    },
    (f, sub) => {
      const sibling = mkdtempSync(join(realpathSync(tmpdir()), 'isnt-replay-hardlink-'));
      sub.after(() => rmSync(sibling, { recursive: true, force: true }));
      const p = join(f.directory, 'one.json');
      const outside = join(sibling, 'outside.json');
      writeFileSync(outside, readFileSync(p));
      rmSync(p);
      linkSync(outside, p);
    },
    (f) => {
      truncateSync(join(f.directory, 'one.json'), 2 * 1024 * 1024 + 1);
    },
    (f) => {
      f.manifest.entries[0].eventCount = 10001;
    },
    (f) => {
      f.manifest.entries = Array(251).fill(f.manifest.entries[0]);
    },
  ]) {
    await t.test('invalid bounded file', (sub) => {
      const f = fixture(sub);
      mutate(f, sub);
      assert.throws(() => f.load());
    });
  }
});
