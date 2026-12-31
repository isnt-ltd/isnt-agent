import {
  createCompatibleChatHttpTransport,
  LOCAL_POLICY,
  MemoryRoutingJournal,
  OpenAICompatibleChatAdapter,
  runRoutedTurn,
  type BackendProfile,
} from '@isntltd/agent';

// Opt in to a loopback model for an explanation. The rule still owns the recommendation.
export function explainStock(count: string, recommendation: string, model: string, port = '11434') {
  if (!model || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Usage: npm start -- --explain MODEL [PORT]');
  }
  const origin = 'http://127.0.0.1:' + Number(port);
  const profile: BackendProfile = {
    protocol: 'openai-chat',
    deployment: 'local-v1',
    models: [model],
    capabilities: ['text'],
    limits: {
      maxInputChars: 1024,
      maxOutputTokens: 256,
      maxImages: 0,
      maxImageBytes: 0,
      maxTools: 0,
      maxSchemaBytes: 0,
    },
  };
  const transport = createCompatibleChatHttpTransport({
    endpoint: origin + '/v1/chat/completions',
    allowedOrigin: origin,
  });
  const adapter = new OpenAICompatibleChatAdapter(transport, { id: 'local-model', profile });
  return runRoutedTurn({
    input: {
      turnId: 'explain-demo',
      messages: [
        {
          role: 'user',
          dataClass: 'synthetic',
          content: `Explain this stock recommendation in one sentence. Target 20, on hand ${count}. ${recommendation}`,
        },
      ],
    },
    adapters: [adapter],
    journal: new MemoryRoutingJournal(),
    policy: {
      ...LOCAL_POLICY,
      version: 'explain-v1',
      allowedProviderIds: [adapter.id],
      allowNetwork: true,
    },
    catalog: [
      {
        id: 'explain',
        provider: adapter.id,
        model,
        configVersion: '1',
        network: true,
        backend: profile,
        capabilities: profile.capabilities,
        allowedDataClasses: ['synthetic'],
        quality: 1,
        expectedLatencyMs: 2000,
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
      },
    ],
  });
}
