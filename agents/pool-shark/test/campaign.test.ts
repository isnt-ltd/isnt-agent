import assert from 'node:assert/strict';
import { test } from 'node:test';
import { areaSquareMiles, createCampaignDraft, parseCampaignDraft } from '../src/campaign.ts';

const area = {
  name: 'Orange neighborhood',
  center: { lat: 33.78, lng: -117.85 },
  centerLabel: 'Map center',
  radiusMiles: 0.5,
};

test('a saved area round-trips through the versioned campaign contract', () => {
  const draft = createCampaignDraft(area);
  assert.equal(draft.version, 1);
  assert.deepEqual(parseCampaignDraft(JSON.parse(JSON.stringify(draft))), draft);
  assert.equal(areaSquareMiles(area.radiusMiles), Math.PI * 0.25);
});

test('invalid geography, unsupported radius, malformed storage and blank names fail closed', () => {
  for (const input of [
    { ...area, name: ' ' },
    { ...area, name: 'x'.repeat(81) },
    { ...area, center: { lat: 91, lng: 0 } },
    { ...area, center: { lat: 33, lng: 181 } },
    { ...area, center: { lat: NaN, lng: 0 } },
    { ...area, radiusMiles: 0 },
    { ...area, radiusMiles: 6 },
    { ...area, radiusMiles: Infinity },
  ])
    assert.throws(() => createCampaignDraft(input));
  assert.equal(parseCampaignDraft({ version: 2, ...area }), null);
  assert.equal(parseCampaignDraft({ ...createCampaignDraft(area), savedAt: 'invalid' }), null);
  assert.throws(() => areaSquareMiles(6));
});
