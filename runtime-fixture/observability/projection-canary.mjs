import { randomBytes } from 'node:crypto';
import { attributes } from './projection.mjs';
export const canary = 'SYNTHETIC_PROMPT_TOOL_CONTENT_MUST_NOT_EXPORT';
// Shared synthetic projection probe for standalone and hosted qualification.
// Hosted probes use review_wait to avoid perturbing actual worker counters.
export function projectionCanary(
  operation = 'review_wait',
  now = String(BigInt(Date.now()) * 1000000n),
) {
  const outcome = 'succeeded';
  const traceId = randomBytes(16).toString('hex');
  const trace = {
    resourceSpans: [
      {
        schemaUrl: canary,
        resource: { attributes: [{ key: 'prompt', value: { stringValue: canary } }] },
        scopeSpans: [
          {
            schemaUrl: canary,
            scope: { name: canary },
            spans: [
              {
                traceId,
                spanId: randomBytes(8).toString('hex'),
                name: canary,
                startTimeUnixNano: now,
                endTimeUnixNano: String(BigInt(now) + 1n),
                attributes: [
                  ...attributes(operation, outcome),
                  { key: 'tool.result', value: { stringValue: canary } },
                ],
                status: { message: canary },
                events: [{ name: canary }],
                links: [{ attributes: [{ key: 'input', value: { stringValue: canary } }] }],
              },
            ],
          },
        ],
      },
    ],
  };
  const metric = (session, count) => ({
    resourceMetrics: [
      {
        resource: { attributes: [{ key: 'tenant.id', value: { stringValue: session } }] },
        scopeMetrics: [
          {
            scope: { name: canary },
            metrics: [
              {
                name: 'isnt.fixture.events',
                description: canary,
                unit: canary,
                sum: {
                  aggregationTemporality: 2,
                  isMonotonic: true,
                  dataPoints: [
                    {
                      startTimeUnixNano: now,
                      timeUnixNano: String(BigInt(Date.now()) * 1000000n),
                      asDouble: count,
                      attributes: [
                        ...attributes(operation, outcome),
                        { key: 'session.id', value: { stringValue: session } },
                        { key: 'tool.output', value: { stringValue: canary } },
                      ],
                      exemplars: [
                        { filteredAttributes: [{ key: 'input', value: { stringValue: canary } }] },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  });
  return { traceId, trace, metric };
}
