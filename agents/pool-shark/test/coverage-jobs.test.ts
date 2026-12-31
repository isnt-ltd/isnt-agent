import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DiscoveryJobs } from '../host/jobs.ts';
import { CoverageError } from '../src/coverage.ts';

test('uncovered areas and provider failures keep a safe, repeatable failed search', async () => {
  for (const [failure, code, message] of [
    [
      new CoverageError('property_unavailable', 'No verified parcel records for this county.'),
      'property_unavailable',
      'No verified parcel records for this county.',
    ],
    [
      new Error('private upstream diagnostic'),
      'source_unavailable',
      'A geographic data source did not respond as expected. Try the search again.',
    ],
  ] as const) {
    let preparations = 0;
    const unexpected = async (): Promise<never> => {
      throw new Error('Unexpected run admission');
    };
    const jobs = new DiscoveryJobs(
      {
        async prepare() {
          preparations++;
          throw failure;
        },
        submit: unexpected,
        deliver: unexpected,
        get: unexpected,
      },
      new Map(),
    );
    const input = {
      requestId: randomUUID(),
      center: { lat: 35.17, lng: -80.82 },
      radiusMiles: 0.25,
    };
    jobs.start(input);
    await jobs.close();
    jobs.start(input);
    const job = await jobs.get(input.requestId);
    assert.equal(preparations, 1);
    assert.equal(job.status, 'failed');
    assert.equal(job.coverageCode, code);
    assert.equal(job.error, message);
    assert.equal(job.result, undefined);
    assert.equal(job.runId, undefined);
  }
});
