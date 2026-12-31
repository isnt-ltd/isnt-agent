// Freeze the baseline before clicking "Check photos with vision". All files stay in a private local directory.
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const [action, link, folder] = process.argv.slice(2);
if (!['prepare', 'score'].includes(action) || !link)
  throw Error('Use prepare SEARCH_URL or score SEARCH_URL PRIVATE_FOLDER.');
const url = new URL(link);
const id = url.searchParams.get('search');
if (
  url.protocol !== 'http:' ||
  url.hostname !== '127.0.0.1' ||
  url.username ||
  url.password ||
  !id ||
  !/^[a-f0-9-]{36}$/.test(id)
)
  throw Error('Use the local Pool Shark search link.');
const path = url.origin + '/api/discovery/' + id;
const get = async (url) => {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw Error('Local search unavailable.');
  return res;
};
const job = await (await get(path)).json();
if (job.status !== 'succeeded' || !job.result?.imageryDigest)
  throw Error('Complete the search before comparing its photos.');
const candidates = job.result.candidates.map((c) => ({
  id: c.id,
  key: createHash('sha256')
    .update('pool-shark-blind-v1' + c.id)
    .digest('hex')
    .slice(0, 12),
}));
if (candidates.length <= 20)
  throw Error('Choose a search with more than 20 candidates to compare shortlist membership.');
const binding = JSON.stringify({ runId: job.runId, digest: job.result.imageryDigest, candidates });
if (action === 'prepare') {
  const directory = await mkdtemp(join(tmpdir(), 'pool-shark-score-'));
  await mkdir(join(directory, 'photos'));
  const labels = {};
  for (const { id: candidate, key } of [...candidates].sort((a, b) => a.key.localeCompare(b.key))) {
    const image = await get(path + '/evidence/' + encodeURIComponent(candidate));
    await writeFile(
      join(directory, 'photos', key + '.png'),
      new Uint8Array(await image.arrayBuffer()),
      { mode: 0o600 },
    );
    labels[key] = '';
  }
  await writeFile(join(directory, 'binding.json'), binding, { mode: 0o600 });
  await writeFile(join(directory, 'labels.json'), JSON.stringify(labels, null, 2), { mode: 0o600 });
  console.log(directory);
  console.log(
    'Review the anonymous photos before opening model results. Label the center pool, not_pool, or uncertain in labels.json. Then check the photos in the app and run score.',
  );
} else {
  if (!folder || (await readFile(join(folder, 'binding.json'), 'utf8')) !== binding)
    throw Error('Choose the private packet for this exact completed run.');
  const labels = JSON.parse(await readFile(join(folder, 'labels.json'), 'utf8'));
  const order = { pool: 0, uncertain: 1, not_pool: 2 };
  if (
    candidates.some(
      (c) =>
        !Object.hasOwn(order, labels[c.key]) || !Object.hasOwn(order, job.vision?.[c.id]?.verdict),
    )
  )
    throw Error('Finish every visual label and model check before scoring.');
  const ranked = [...candidates].sort(
    (a, b) => order[job.vision[a.id].verdict] - order[job.vision[b.id].verdict],
  );
  function count(items) {
    const scores = { pool: 0, uncertain: 0, not_pool: 0 };
    for (const c of items.slice(0, 20)) scores[labels[c.key]]++;
    return scores;
  }
  console.log(
    JSON.stringify(
      {
        candidates: candidates.length,
        baselineTop20: count(candidates),
        visionTop20: count(ranked),
        modelCalls: candidates.reduce((sum, c) => sum + job.vision[c.id].calls, 0),
      },
      null,
      2,
    ),
  );
}
