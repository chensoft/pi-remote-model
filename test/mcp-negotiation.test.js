import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Expose the same URL that an ACP agent receives in session/new to the test client.
const agent = `
  require('node:readline').createInterface({input: process.stdin}).on('line', (line) => {
    const {id, method, params} = JSON.parse(line);
    const result = method === 'initialize'
      ? {protocolVersion: 1, agentCapabilities: {mcpCapabilities: {http: true}}}
      : {sessionId: 'test', models: {
          currentModelId: 'test', availableModels: [{modelId: 'test', name: params.mcpServers[0].url}]
        }};
    process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, result}) + '\\n');
  });
`;

test('MCP negotiates single-message revisions and rejects unsupported HTTP requests', async (t) => {
  const peer = spawn(process.execPath, [fileURLToPath(new URL('../lib/peer.cjs', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const done = once(peer, 'close');
  const timer = setTimeout(() => peer.kill(), 15000);
  t.after(async () => {
    peer.stdin.end();
    await done;
    clearTimeout(timer);
  });
  const frames = createInterface({ input: peer.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await frames.next()).value);
  assert.equal((await next()).type, 'boot');
  const tool = { name: 'read', description: 'Read a file', inputSchema: { type: 'object' } };
  const profile = { driver: 'acp', command: process.execPath, args: ['-e', agent] };
  peer.stdin.write(JSON.stringify({ type: 'open', profile, tools: [tool] }) + '\n');
  const ready = await next();
  assert.equal(ready.type, 'ready');
  const endpoint = new URL(ready.models[0].name);
  const post = (body, version, origin) =>
    fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(version && { 'MCP-Protocol-Version': version }),
        ...(origin !== undefined && { Origin: origin }),
      },
      body: JSON.stringify(body),
    });
  for (const [offer, expected] of [
    ['2025-03-26', '2025-11-25'],
    ['2025-06-18', '2025-06-18'],
    ['2025-11-25', '2025-11-25'],
    ['2099-01-01', '2025-11-25'],
  ]) {
    const response = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: offer, capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.protocolVersion, expected);
  }
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
  assert.equal((await post(notification, '2025-11-25')).status, 202);
  const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
  const ok = await post(list, '2025-11-25');
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).result.tools, [tool]);
  assert.equal((await post(list, '2025-11-25', endpoint.origin)).status, 200);
  for (const origin of ['https://example.com', 'http://127.0.0.1', 'null']) {
    assert.equal((await post(list, '2025-11-25', origin)).status, 403);
  }
  const batch = [list, { jsonrpc: '2.0', id: 3, method: 'ping' }];
  assert.equal((await post(batch, '2025-11-25')).status, 400);
  assert.equal((await post(list, '2025-03-26')).status, 400);
  const listen = (accept) => fetch(endpoint, { headers: { Accept: accept } });
  assert.equal((await listen('application/json, text/event-stream;q=0')).status, 406);
  // Leave the listener open to exercise peer shutdown with an active stream.
  const events = await listen('text/event-stream');
  assert.equal(events.status, 200);
  assert.equal(events.headers.get('content-type'), 'text/event-stream');
  assert.equal((await listen('text/event-stream')).status, 409);
});
