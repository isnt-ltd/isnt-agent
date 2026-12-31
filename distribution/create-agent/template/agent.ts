import {
  LOCAL_POLICY,
  MemoryRoutingJournal,
  runRoutedTurn,
  type ModelRoute,
  type ProviderAdapter,
  type RoutingJournal,
  type TurnInput,
} from '@isntltd/agent';

// This local provider accepts only the synthetic stock count from our example.
const inventory: ProviderAdapter = {
  id: 'inventory',
  async *stream(input) {
    const count = input.messages[0]?.content;
    if (typeof count !== 'string' || !/^\d{1,6}$/.test(count)) {
      yield { type: 'text-delta', text: 'Check the stock count before ordering.' };
    } else {
      const shortfall = Math.max(0, 20 - Number(count));
      yield {
        type: 'text-delta',
        text: shortfall ? `Order ${shortfall} boxes.` : 'Stock is sufficient.',
      };
    }
    yield { type: 'finish' };
  },
};

const route: ModelRoute = {
  id: 'stock-check',
  provider: inventory.id,
  model: 'stock-rule-v1',
  configVersion: '1',
  network: false,
  capabilities: ['text'],
  allowedDataClasses: ['synthetic'],
  quality: 1,
  expectedLatencyMs: 1,
  inputUsdPerMillion: 0,
  outputUsdPerMillion: 0,
};

export function checkStock(
  input: TurnInput,
  journal: RoutingJournal = new MemoryRoutingJournal(),
  adapters: ProviderAdapter[] = [inventory],
) {
  return runRoutedTurn({
    input,
    journal,
    adapters,
    catalog: [route],
    policy: { ...LOCAL_POLICY, version: 'stock-v1', allowedProviderIds: [inventory.id] },
  });
}
