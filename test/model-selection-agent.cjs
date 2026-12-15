// A wire-level ACP agent that changes models in requests and unsolicited snapshots.
const { createInterface } = require('node:readline');
const scenario = process.argv[2];
const send = (...frames) =>
  process.stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n');
let current = 'small',
  windowSize = '32768',
  selectorId = scenario === 'id-only-model' ? 'model' : 'engine',
  promptCount = 0;
const snapshot = () => [
  {
    id: selectorId,
    name: 'Model',
    type: 'select',
    category: scenario === 'id-only-model' ? undefined : 'model',
    currentValue: current,
    options: ['small', scenario === 'literal-default' ? 'default' : 'large'].map((value) => ({
      value,
      name: value,
    })),
  },
  ...(scenario === 'window-on-return' || (scenario === 'delayed-second-window' && current === 'small') ? [{
    id: 'context_size', category: 'model_config', type: 'select', currentValue: windowSize,
    options: [{ value: '32768' }, { value: '65536' }],
  }] : []),
  ...(scenario === 'effort-removes-model' ? [{
    id: 'effort', category: 'thought_level', type: 'select', currentValue: 'high',
    options: [{ value: 'low' }, { value: 'high' }],
  }] : []),
];
const notification = (sessionId = 'session') => ({
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: snapshot() } },
});
const usage = (sessionId, size) => ({
  method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', size, used: 0 } },
});
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      return reply({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
    case 'session/new':
      if (scenario === 'early-window-switch') {
        const initial = notification();
        current = 'large';
        return send(usage('session', 48000), initial, { id, result: { sessionId: 'session', configOptions: snapshot() } });
      }
      if (scenario === 'early-usage' || scenario === 'delayed-usage') {
        if (scenario === 'early-usage')
          return send(usage('session', 48000), usage('other', 96000), { id, result: { sessionId: 'session', configOptions: snapshot() } });
        reply({ sessionId: 'session', configOptions: snapshot() });
        return setTimeout(() => send(usage('session', 48000)), 30);
      }
      if (['speed-selector-first', 'uncategorized-selector-first', 'speed-only'].includes(scenario)) {
        const speed = {
          id: 'model',
          name: 'Inference speed',
          type: 'select',
          category: scenario === 'uncategorized-selector-first' ? undefined : 'speed',
          currentValue: 'standard',
          options: ['standard', 'fast'].map((value) => ({ value, name: value })),
        };
        const configOptions = scenario === 'speed-only' ? [speed] : [speed, ...snapshot()];
        return reply({ sessionId: 'session', configOptions });
      }
      if (scenario.startsWith('early-')) {
        const first = notification();
        first.params.update.configOptions[0].id = 'obsolete';
        const foreign = notification('other');
        foreign.params.update.configOptions[0].options = [{ value: 'foreign', name: 'Foreign' }];
        if (scenario === 'early-foreign-only') return send(foreign, { id, result: { sessionId: 'session' } });
        if (scenario === 'early-response-supersedes')
          return send(first, { id, result: { sessionId: 'session', configOptions: snapshot() } });
        if (scenario === 'early-legacy-supersedes') {
          const models = {
            currentModelId: 'small',
            availableModels: ['small', 'large'].map((modelId) => ({ modelId })),
          };
          return send(first, { id, result: { sessionId: 'session', models } });
        }
        if (scenario === 'early-response-clears')
          return send(first, { id, result: { sessionId: 'session', configOptions: [] } });
        return send(first, notification(), foreign, { id, result: { sessionId: 'session' } });
      }
      if (scenario === 'partial-selector' || scenario === 'later-prompt-catalog') {
        const partial = notification();
        partial.params.update.configOptions[0].options = snapshot()[0].options.slice(0, 1);
        if (scenario === 'later-prompt-catalog') {
          reply({ sessionId: 'session', configOptions: [{ ...snapshot()[0], options: [] }] });
          return setTimeout(() => send(partial), 100);
        }
        reply({ sessionId: 'session', configOptions: partial.params.update.configOptions });
        setTimeout(() => send(partial), 100);
        return setTimeout(() => send(notification()), 850);
      }
      if (scenario === 'legacy' || scenario === 'stalled-legacy')
        return reply({
          sessionId: 'session',
          models: {
            currentModelId: current,
            availableModels: ['small', 'large'].map((modelId) => ({ modelId, name: modelId })),
          },
        });
      if (
        ['delayed-selector', 'slow-selector', 'empty-then-populated', 'empty-update-then-populated'].includes(
          scenario,
        )
      ) {
        const configOptions =
          scenario === 'empty-then-populated' ? [{ ...snapshot()[0], options: [] }] : undefined;
        reply({ sessionId: 'session', configOptions });
        if (scenario === 'empty-update-then-populated') {
          const pending = notification();
          pending.params.update.configOptions[0].options = [];
          setTimeout(() => send(pending), 25);
        }
        return setTimeout(() => send(notification()), scenario === 'delayed-selector' ? 25 : 850);
      }
      if (['selector-on-prompt', 'fallback-after-first-selector'].includes(scenario))
        return reply({ sessionId: 'session' });
      if (scenario === 'late-selector') {
        return send({ id, result: { sessionId: 'session' } }, notification());
      }
      return reply({ sessionId: 'session', configOptions: snapshot() });
    case 'session/set_model':
      if (scenario === 'stalled-legacy') return;
      current = params.modelId;
      return reply({});
    case 'session/set_config_option': {
      if (scenario === 'effort-removes-model' && params.configId === 'effort') {
        current = 'small';
        return reply({ configOptions: [{ ...snapshot()[1], currentValue: params.value }] });
      }
      if (params.configId !== selectorId)
        return send({ id, error: { code: -32602, message: 'Stale selector ID' } });
      if (scenario === 'unconfirmed') return reply({});
      if (scenario === 'stalled-selection') return;
      if (scenario === 'late-confirmation') {
        current = params.value;
        setTimeout(() => reply({}), 1400);
        return setTimeout(() => send(notification()), 2700);
      }
      if (scenario === 'delayed-conflict') {
        reply({});
        return setTimeout(() => send(notification()), 25);
      }
      if (scenario === 'rejected-selection') return reply({ configOptions: snapshot() });
      current = params.value;
      if (scenario === 'delayed-second-window' && current === 'large')
        setTimeout(() => send(usage('session', 96000)), 25);
      if (scenario === 'delayed-confirmation' || scenario === 'foreign-confirmation') {
        reply({});
        return setTimeout(
          () => send(notification(scenario === 'foreign-confirmation' ? 'other' : 'session')),
          25,
        );
      }
      if (scenario === 'notification-only') return send(notification(), { id, result: {} });
      if (scenario === 'ack-then-fallback') {
        const ack = { id, result: { configOptions: snapshot() } };
        current = 'small';
        return send(ack, notification());
      }
      return reply({ configOptions: snapshot() });
    }
    case 'session/prompt': {
      promptCount++;
      if (['selector-on-prompt', 'fallback-after-first-selector'].includes(scenario)) send(notification());
      if (scenario === 'fallback-after-first-selector') {
        current = 'large';
        send(notification());
      }
      if (scenario === 'mid-turn-fallback') {
        current = 'small';
        send(notification());
      }
      if (scenario === 'unrelated-session') {
        const other = notification('other');
        other.params.update.configOptions[0].currentValue = 'small';
        send(other);
      }
      const output = {
        method: 'session/update',
        params: {
          sessionId: 'session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: current },
          },
        },
      };
      const end = { id, result: { stopReason: 'end_turn' } };
      if (scenario === 'window-on-return' && promptCount === 1) {
        current = 'small';
        windowSize = '65536';
        return send(output, usage('session', 48000), end, notification());
      }
      if (scenario === 'later-prompt-catalog' && promptCount === 1) {
        // Finish the first prompt after the discovery deadline, then announce the second model.
        return setTimeout(() => {
          send(output, end);
          setTimeout(() => send(notification()), 1000);
        }, 5100);
      }
      if (scenario === 'idle-fallback' && promptCount === 1) {
        // All frames arrive together; the model change belongs to the next prompt.
        current = 'small';
        selectorId = 'new-engine';
        return send(output, end, notification());
      }
      return send(output, end);
    }
    default:
      return send({ id, error: { code: -32601, message: method } });
  }
});
