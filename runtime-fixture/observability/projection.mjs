/** Fixed synthetic OTLP boundary. Never pass raw application objects to an exporter. */
export const SERVICE = 'isnt-observability-fixture';
export const OPERATIONS = Object.freeze(['fixture_read', 'fixture_write', 'review_wait']);
export const OUTCOMES = Object.freeze(['succeeded', 'failed', 'refused']);
export const BOUNDS = Object.freeze([.001, .005, .01, .05, .1, .5, 1, 5, 30, 120]);
const require = condition => { if (!condition) throw new Error('invalid_fixture_telemetry'); };
const integer = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
const list = (v, max) => { require(Array.isArray(v) && v.length > 0 && v.length <= max); return v; };
const id = (v, width) => { require(typeof v === 'string' && new RegExp(`^[0-9a-f]{${width}}$`).test(v) && !/^0+$/.test(v)); return v; };
const nano = v => { require(typeof v === 'string' && /^[0-9]{16,20}$/.test(v)); const n = BigInt(v); require(n > 0n && n <= BigInt(Date.now() + 86400000) * 1000000n); return v; };
export const attributes = (operation, outcome) => {
  require(OPERATIONS.includes(operation) && OUTCOMES.includes(outcome));
  return [{key: 'isnt.operation', value: {stringValue: operation}}, {key: 'isnt.outcome', value: {stringValue: outcome}}];
};
function labels(input) {
  require(Array.isArray(input) && input.length <= 32);
  const pick = key => { const matches = input.filter(a => a?.key === key); require(matches.length === 1); return matches[0]?.value?.stringValue; };
  return attributes(pick('isnt.operation'), pick('isnt.outcome'));
}
const resource = () => ({attributes: [{key: 'service.name', value: {stringValue: SERVICE}}]});
const scope = () => ({name: 'isnt.fixture.telemetry', version: '1'});
export function projectTraces(input) {
  const projected = list(input?.resourceSpans, 1).map(rs => ({resource: resource(), scopeSpans: list(rs.scopeSpans, 1).map(ss => ({scope: scope(), spans: list(ss.spans, 64).map(s => {
    const a = labels(s.attributes), operation = a[0].value.stringValue, outcome = a[1].value.stringValue;
    const start = nano(s.startTimeUnixNano), end = nano(s.endTimeUnixNano);
    require(BigInt(end) >= BigInt(start) && BigInt(end) - BigInt(start) <= 120000000000n);
    return {traceId: id(s.traceId, 32), spanId: id(s.spanId, 16), ...(s.parentSpanId ? {parentSpanId: id(s.parentSpanId, 16)} : {}),
      name: `isnt.fixture.${operation}`, kind: 1, startTimeUnixNano: start, endTimeUnixNano: end,
      attributes: a, status: {code: outcome === 'failed' ? 2 : 0}};
  })}))}));
  return {resourceSpans: projected};
}
export function projectMetrics(input) {
  return {resourceMetrics: list(input?.resourceMetrics, 1).map(rm => ({resource: resource(), scopeMetrics: list(rm.scopeMetrics, 1).map(sm => ({scope: scope(), metrics: list(sm.metrics, 2).map(m => {
    require(m.name === 'isnt.fixture.events' || m.name === 'isnt.fixture.duration');
    const histogram = m.name.endsWith('duration'), value = histogram ? m.histogram : m.sum;
    require(value?.aggregationTemporality === 2 && (histogram || value.isMonotonic === true));
    const points = list(value.dataPoints, 9).map(p => {
      const base = {attributes: labels(p.attributes), startTimeUnixNano: nano(p.startTimeUnixNano), timeUnixNano: nano(p.timeUnixNano)};
      require(BigInt(base.timeUnixNano) >= BigInt(base.startTimeUnixNano));
      if (!histogram) { require(integer(p.asDouble)); return {...base, asDouble: p.asDouble}; }
      require(integer(p.count) && typeof p.sum === 'number' && Number.isFinite(p.sum) && p.sum >= 0 && p.sum <= 120 * p.count);
      require(Array.isArray(p.explicitBounds) && JSON.stringify(p.explicitBounds) === JSON.stringify(BOUNDS));
      require(Array.isArray(p.bucketCounts) && p.bucketCounts.length === BOUNDS.length + 1 && p.bucketCounts.every(integer) && p.bucketCounts.reduce((a,b) => a+b, 0) === p.count);
      return {...base, count: p.count, sum: p.sum, explicitBounds: [...BOUNDS], bucketCounts: [...p.bucketCounts]};
    });
    return histogram ? {name: m.name, unit: 's', histogram: {aggregationTemporality: 2, dataPoints: points}} :
      {name: m.name, unit: '{event}', sum: {aggregationTemporality: 2, isMonotonic: true, dataPoints: points}};
  })}))}))};
}
