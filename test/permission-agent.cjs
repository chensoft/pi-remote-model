const { createInterface } = require('node:readline');
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
let promptId, remaining;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize')
    return send({
      id,
      result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
    });
  if (method === 'session/new')
    return send({
      id,
      result: {
        sessionId: 'test',
        models: { currentModelId: 'model', availableModels: [{ modelId: 'model' }] },
      },
    });
  if (method === 'session/prompt') {
    promptId = id;
    const frames = JSON.parse(params.prompt[0].text);
    remaining = frames.filter((frame) => frame.method === 'session/request_permission').length;
    for (const frame of frames) send(frame);
    return;
  }
  if (!method && result) {
    send({
      method: 'session/update',
      params: {
        sessionId: 'test',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(result.outcome) },
        },
      },
    });
    if (--remaining === 0) send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
});
