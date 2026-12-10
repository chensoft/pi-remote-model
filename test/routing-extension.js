import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export default function (pi) {
  const remote = process.env.FIXTURE_ROUTED;
  const hostname = process.env.FIXTURE_HOSTNAME;
  pi.registerProvider('fixture-local', {
    baseUrl: 'http://fixture.invalid',
    api: 'fixture-local',
    apiKey: 'test',
    models: [
      {
        id: 'reader',
        name: 'Reader',
        reasoning: false,
        input: ['text'],
        contextWindow: 65536,
        maxTokens: 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: 'assistant',
        model: model.id,
        provider: model.provider,
        api: model.api,
        timestamp: Date.now(),
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'local-read', name: 'read', arguments: { path: 'second.txt' } }],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { ...model.cost, total: 0 },
        },
      };
      stream.push({ type: 'done', reason: 'toolUse', message });
      stream.end();
      return stream;
    },
  });
  pi.registerVirtualModel({
    provider: 'fixture-router',
    id: 'auto',
    name: 'Test router',
    route(request, ctx) {
      if (process.env.FIXTURE_ROUTE_LOCAL && request.previous?.model.id === hostname + '/large') {
        return { model: ctx.modelRegistry.find('fixture-local', 'reader'), thinkingLevel: 'off' };
      }
      const id = request.reason === 'user' ? 'large' : 'small';
      return { model: ctx.modelRegistry.find(remote, hostname + '/' + id), thinkingLevel: 'off' };
    },
  });
}
