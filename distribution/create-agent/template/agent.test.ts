import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRoutingJournal, type TurnInput } from '@isntltd/agent';
import { checkStock } from './agent.ts';

const input: TurnInput = {
  turnId: 'test-count',
  messages: [{ role: 'user', content: '12', dataClass: 'synthetic' }],
};

test('the recommendation replays without calling a provider again', async () => {
  const journal = new MemoryRoutingJournal();
  const events = await Array.fromAsync(checkStock(input, journal));
  assert.equal(events.at(-1)?.type, 'completed');
  assert.equal(events.find((event) => event.type === 'text-delta')?.text, 'Order 8 boxes.');
  const replay = await Array.fromAsync(checkStock(input, journal, []));
  assert.deepEqual(replay, events);
});

test('a restricted message is rejected before the local rule runs', async () => {
  const restricted: TurnInput = {
    turnId: 'denial',
    messages: [{ role: 'user', content: '12', dataClass: 'restricted' }],
  };
  await assert.rejects(Array.fromAsync(checkStock(restricted)), { code: 'data_class_denied' });
});
