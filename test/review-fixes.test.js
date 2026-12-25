import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCatalog } from '../lib/connection.js';
import { profileKey, saveProfile } from '../lib/profiles.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const peerScript = fileURLToPath(new URL('../lib/peer.cjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixture-agent.cjs', import.meta.url));
const posix = { skip: process.platform === 'win32' };

function exec(command, args, options) {
  return new Promise((resolve, reject) => {
    const proc = execFile(command, args, options, (err, stdout, stderr) => {
      if (err) reject(new Error(err.message + '\n' + stderr));
      else resolve({ stdout, stderr });
    });
    proc.stdin.end();
  });
}

async function startPeer(t, agentCode, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  const child = spawn(process.execPath, [peerScript], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'close');
  const timeout = setTimeout(() => child.kill(), 15000);
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  t.after(async () => {
    clearTimeout(timeout);
    child.stdin.end();
    await done;
  });
  const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const item = await frames.next();
    assert.equal(item.done, false, stderr);
    return JSON.parse(item.value);
  };
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  assert.equal((await next()).type, 'boot');
  const open = (tools = [], discoverCapabilities = false) => {
    send({
      type: 'open',
      tools,
      discoverCapabilities,
      profile: { driver: 'acp', command: process.execPath, args: ['-e', agentCode] },
    });
    return next();
  };
  return { child, done, next, send, open, stderr: () => stderr };
}

test('empty PATH on POSIX does not prepend a leading delimiter', posix, async (t) => {
  const agent = `
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      } else if (method === 'session/new') {
        send({ id, result: { sessionId: 's1', models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: process.env.PATH || '' }] } } });
      }
    });
  `;
  const peer = await startPeer(t, agent, { PATH: '' });
  const ready = await peer.open();
  assert.equal(ready.type, 'ready');
  const agentPath = ready.models[0].name;
  assert.ok(agentPath.length > 0);
  assert.equal(agentPath.startsWith(path.delimiter), false, agentPath);
});

test('selector options with null names pass catalog validation cleanly', async (t) => {
  const agent = `
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    const configOptions = [
      { id: 'model', type: 'select', category: 'model', currentValue: 'm1', options: [{ value: 'm1', name: 'Model 1' }] },
      { id: 'thought', type: 'select', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: null }, { value: 'high', name: null }] },
      { id: 'mode', type: 'select', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: null }, { value: 'plan', name: 'Plan' }] },
    ];
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      } else if (method === 'session/new') {
        send({ id, result: { sessionId: 's1', configOptions } });
      }
    });
  `;
  const peer = await startPeer(t, agent);
  const ready = await peer.open([], true);
  assert.equal(ready.type, 'ready');
  checkCatalog(ready);
  assert.deepEqual(ready.models[0].thinking, {
    current: 'high',
    options: [{ value: 'low' }, { value: 'high' }],
  });
  assert.equal(ready.models[0].mode, undefined);
});

test('parameter overrides do not leak across model switches on a reused session', async (t) => {
  const agent = `
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let model = 'model-a';
    let temperature = '0.7';
    const options = () => [
      { id: 'model', type: 'select', category: 'model', currentValue: model, options: [{ value: 'model-a' }, { value: 'model-b' }] },
      { id: 'temperature', type: 'select', currentValue: temperature, options: [{ value: '0.2' }, { value: '0.7' }] },
    ];
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      } else if (method === 'session/new') {
        send({ id, result: { sessionId: 's1', configOptions: options() } });
      } else if (method === 'session/set_config_option') {
        if (params.configId === 'model') {
          model = params.value;
          temperature = model === 'model-b' ? '0.2' : '0.7';
        } else if (params.configId === 'temperature') {
          temperature = params.value;
        }
        send({ id, result: { configOptions: options() } });
      } else if (method === 'session/prompt') {
        send({
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: model + ':' + temperature } },
          },
        });
        send({ id, result: { stopReason: 'end_turn' } });
      }
    });
  `;
  const peer = await startPeer(t, agent);
  const ready = await peer.open();
  assert.equal(ready.type, 'ready');

  peer.send({
    type: 'prompt',
    model: 'model-a',
    parameters: { temperature: 0.2 },
    prompt: [{ type: 'text', text: 'first' }],
  });
  assert.equal((await peer.next()).text, 'model-a:0.2');
  assert.equal((await peer.next()).type, 'done');

  peer.send({
    type: 'prompt',
    model: 'model-b',
    parameters: {},
    prompt: [{ type: 'text', text: 'second' }],
  });
  assert.equal((await peer.next()).text, 'model-b:0.2');
  assert.equal((await peer.next()).type, 'done');
});

test('concurrent result frames serialize effort/parameter updates without stranding waiters', async (t) => {
  const agent = `
    const http = require('node:http');
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let mcpUrl;
    let thought = 'low';
    let temperature = '0.5';
    const options = () => [
      { id: 'model', type: 'select', category: 'model', currentValue: 'm1', options: [{ value: 'm1' }] },
      { id: 'thought', type: 'select', category: 'thought_level', currentValue: thought, options: [{ value: 'low' }, { value: 'high' }] },
      { id: 'temperature', type: 'select', currentValue: temperature, options: [{ value: '0.5' }, { value: '1' }] },
    ];
    const mcpCall = (reqId, name) => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name, arguments: {} } });
      const req = http.request(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        let data = '';
        res.on('data', (c) => data += c);
        res.on('end', () => resolve(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end(body);
    });
    require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      } else if (method === 'session/new') {
        mcpUrl = params.mcpServers[0].url;
        send({ id, result: { sessionId: 's1', configOptions: options() } });
      } else if (method === 'session/set_config_option') {
        send({ id, result: {} });
        setTimeout(() => {
          if (params.configId === 'thought') thought = params.value;
          if (params.configId === 'temperature') temperature = params.value;
          send({
            method: 'session/update',
            params: { sessionId: 's1', update: { sessionUpdate: 'config_option_update', configOptions: options() } },
          });
        }, 40);
      } else if (method === 'session/prompt') {
        const [r1, r2] = await Promise.all([mcpCall(1, 'tool_a'), mcpCall(2, 'tool_b')]);
        send({
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: [r1.result.content[0].text, r2.result.content[0].text, thought, temperature].join('|') },
            },
          },
        });
        send({ id, result: { stopReason: 'end_turn' } });
      }
    });
  `;
  const peer = await startPeer(t, agent);
  const ready = await peer.open([
    { name: 'tool_a', description: 'a', inputSchema: { type: 'object', properties: {} } },
    { name: 'tool_b', description: 'b', inputSchema: { type: 'object', properties: {} } },
  ]);
  assert.equal(ready.type, 'ready');
  peer.send({
    type: 'prompt',
    model: 'm1',
    thinking: 'low',
    parameters: { temperature: 0.5 },
    prompt: [{ type: 'text', text: 'run both' }],
  });
  const first = await peer.next();
  assert.equal(first.type, 'thinking_level');
  const t1 = await peer.next();
  const t2 = await peer.next();
  assert.equal(t1.type, 'tool');
  assert.equal(t2.type, 'tool');

  // Send both results back-to-back while the first triggers an async config notification.
  peer.send({
    type: 'result',
    id: t1.id,
    thinking: 'high',
    parameters: { temperature: 1 },
    result: { isError: false, content: [{ type: 'text', text: t1.name === 'tool_a' ? 'ok1' : 'ok2' }] },
  });
  peer.send({
    type: 'result',
    id: t2.id,
    thinking: 'high',
    parameters: { temperature: 1 },
    result: { isError: false, content: [{ type: 'text', text: t2.name === 'tool_a' ? 'ok1' : 'ok2' }] },
  });

  const events = [];
  for (;;) {
    const frame = await peer.next();
    events.push(frame);
    if (frame.type === 'done' || frame.type === 'error') break;
  }
  assert.equal(events.at(-1).type, 'done', JSON.stringify(events));
  assert.ok(events.some((e) => e.type === 'text' && e.text === 'ok1|ok2|high|1'), JSON.stringify(events));
});

test('mid-effort tool cancellation still restores parameter drift tracking', async (t) => {
  const agent = `
    const http = require('node:http');
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let mcpUrl;
    let thought = 'low';
    let temperature = '0.5';
    const options = () => [
      { id: 'model', type: 'select', category: 'model', currentValue: 'm1', options: [{ value: 'm1' }] },
      { id: 'thought', type: 'select', category: 'thought_level', currentValue: thought, options: [{ value: 'low' }, { value: 'high' }] },
      { id: 'temperature', type: 'select', currentValue: temperature, options: [{ value: '0.5' }, { value: '0.9' }] },
    ];
    let abortFirst;
    const mcpCall = (reqId, name) => new Promise((resolve) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name, arguments: {} } });
      const req = http.request(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        res.on('data', () => {});
        res.on('end', () => resolve());
      });
      req.on('error', () => resolve());
      if (reqId === 1) abortFirst = () => req.destroy();
      req.end(body);
    });
    require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      } else if (method === 'session/new') {
        mcpUrl = params.mcpServers[0].url;
        send({ id, result: { sessionId: 's1', configOptions: options() } });
      } else if (method === 'session/set_config_option') {
        if (params.configId === 'thought') {
          abortFirst?.();
          setTimeout(() => {
            thought = params.value;
            temperature = '0.9';
            send({ id, result: { configOptions: options() } });
          }, 40);
        } else if (params.configId === 'temperature') {
          temperature = params.value;
          send({ id, result: { configOptions: options() } });
          setTimeout(() => {
            temperature = '0.9';
            send({
              method: 'session/update',
              params: { sessionId: 's1', update: { sessionUpdate: 'config_option_update', configOptions: options() } },
            });
          }, 40);
        }
      } else if (method === 'session/prompt') {
        await mcpCall(1, 'tool_a');
        await new Promise((r) => setTimeout(r, 300));
        send({ id, result: { stopReason: 'end_turn' } });
      }
    });
  `;
  const peer = await startPeer(t, agent);
  const ready = await peer.open([
    { name: 'tool_a', description: 'a', inputSchema: { type: 'object', properties: {} } },
  ]);
  assert.equal(ready.type, 'ready');
  peer.send({
    type: 'prompt',
    model: 'm1',
    thinking: 'low',
    parameters: { temperature: 0.5 },
    prompt: [{ type: 'text', text: 'start' }],
  });
  assert.equal((await peer.next()).type, 'thinking_level');
  const tool = await peer.next();
  assert.equal(tool.type, 'tool');
  peer.send({
    type: 'result',
    id: tool.id,
    thinking: 'high',
    parameters: { temperature: 0.5 },
    result: { isError: false, content: [{ type: 'text', text: 'done' }] },
  });
  let errorFrame;
  for (;;) {
    const frame = await peer.next();
    if (frame.type === 'error') {
      errorFrame = frame;
      break;
    }
    if (frame.type === 'done') break;
  }
  assert.ok(errorFrame, 'Expected parameter drift error after effort change');
  assert.match(errorFrame.message, /changed the requested temperature during the prompt/);
});

async function setupPi(t, peersConfig) {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-review-fix-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, 'pi');
  const peersDir = path.join(agentDir, 'remote-model', 'peers');
  const bin = path.join(root, 'bin');
  await mkdir(bin, { recursive: true });
  await mkdir(peersDir, { recursive: true });
  await writeFile(
    path.join(bin, 'ssh'),
    '#!/bin/sh\nprev=\nfor arg do\n  if [ "$prev" = "-R" ]; then p=${arg##*:}; printf \'Allocated port %s for remote forward to 127.0.0.1:%s\\n\' "$p" "$p" >&2; fi\n  prev=$arg; command=$arg\ndone\nexec sh -c "$command"\n',
    { mode: 0o755 },
  );
  for (const p of peersConfig) saveProfile(peersDir, p);
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PATH: bin + path.delimiter + process.env.PATH,
  };
  return { root, agentDir, peersDir, env };
}

test('uppercase peer hostnames work with CLI disambiguation references', posix, async (t) => {
  const models = [
    { id: 'large', name: 'Large Model' },
  ];
  const peerA = { host: 'host-a', driver: 'acp', command: process.execPath, args: [fixture], hostname: 'DESKTOP-ALPHA', models };
  const peerB = { host: 'host-b', driver: 'acp', command: process.execPath, args: [fixture], hostname: 'DESKTOP-BETA', models };
  const { root, peersDir, env } = await setupPi(t, [peerA, peerB]);
  await writeFile(path.join(root, 'marker.txt'), 'alpha-marker');
  const cliCatalog = 'ssh-' + createHash('sha256').update(peersDir).digest('hex').slice(0, 16);
  const disambiguated = `${cliCatalog}/remote-${profileKey(peerA)}/DESKTOP-ALPHA/large`;
  const result = await exec(
    'pi',
    ['-ne', '-e', project, '--no-skills', '--no-session', '--model', disambiguated, '-p', 'Read marker.txt'],
    { cwd: root, env, timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
  );
  assert.match(result.stdout, /Local tool returned alpha-marker/);
});

test('explicit request temperature and maxTokens override model defaults without leaking undefined temperature', posix, async (t) => {
  const peer = {
    host: 'sampling-host',
    driver: 'acp',
    command: process.execPath,
    args: [fixture],
    hostname: 'sampling-peer',
    models: [
      {
        id: 'large',
        name: 'Large',
        thinking: { current: 'medium', options: [{ value: 'medium' }, { value: 'xhigh' }] },
      },
    ],
  };
  const { root, agentDir, env } = await setupPi(t, [peer]);
  env.FIXTURE_FEATURES = 'enabled';
  env.FIXTURE_SAMPLING = '1';
  await writeFile(
    path.join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        acp: {
          modelOverrides: {
            'large sampling-peer': {
              samplingParams: { max_tokens: 4096, temperature: 1, top_p: 0.75 },
              samplingParamsByThinkingLevel: {
                medium: { max_output_tokens: 4096, temperature: 1 },
              },
            },
          },
        },
      },
    }),
  );
  const ext = path.join(root, 'check-params.mjs');
  await writeFile(
    ext,
    `export default (pi) => {
      pi.registerCommand('check-explicit', {
        handler: async (_, ctx) => {
          try {
            const messages = [{ role: 'user', content: 'Which parameters?', timestamp: Date.now() }];
            const s1 = ctx.modelRegistry.streamSimple(ctx.model, { messages }, {
              reasoning: 'medium',
              temperature: 0.5,
              maxTokens: 2048,
            });
            const r1 = await s1.result();
            if (r1.stopReason === 'error') throw new Error(r1.errorMessage);
            let sawUndefinedTemp = false;
            const s2 = ctx.modelRegistry.streamSimple(
              { ...ctx.model, samplingParams: undefined, samplingParamsByThinkingLevel: undefined },
              { messages },
              {
                reasoning: 'medium',
                onPayload: (payload) => {
                  sawUndefinedTemp = Object.hasOwn(payload.parameters, 'temperature');
                  return payload;
                },
              },
            );
            const r2 = await s2.result();
            if (r2.stopReason === 'error') throw new Error(r2.errorMessage);
            ctx.ui.notify(JSON.stringify({
              explicit: Object.fromEntries(JSON.parse(r1.content[0].text)),
              sawUndefinedTemp,
            }), 'info');
          } catch (error) {
            ctx.ui.notify(JSON.stringify({ error: error.message }), 'error');
          }
        },
      });
    };`,
  );
  const child = spawn(
    'pi',
    ['-ne', '-e', project, '-e', ext, '--no-skills', '--no-session', '--mode', 'rpc', '--model', 'acp/large sampling-peer'],
    { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const lines = createInterface({ input: child.stdout });
  child.stdin.write(JSON.stringify({ type: 'prompt', message: '/check-explicit' }) + '\n');
  let reported;
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.method === 'notify') {
      reported = JSON.parse(frame.message);
      break;
    }
  }
  assert.ok(reported, stderr);
  assert.equal(reported.error, undefined, reported.error);
  assert.equal(reported.explicit.temperature, '0.5');
  assert.equal(reported.explicit.max_output_tokens, '2048');
  assert.equal(reported.explicit.top_p, '0.75');
  assert.equal(reported.sawUndefinedTemp, false);
});

test('blocking a remote tool_call in a downstream hook does not abort a steered continuation', posix, async (t) => {
  const peer = {
    host: 'block-host',
    driver: 'acp',
    command: process.execPath,
    args: [fixture],
    hostname: 'block-peer',
    models: [{ id: 'large', name: 'Large' }],
  };
  const { root, env } = await setupPi(t, [peer]);
  await writeFile(path.join(root, 'marker.txt'), 'secret');
  const blocker = path.join(root, 'blocker.mjs');
  await writeFile(
    blocker,
    `export default (pi) => {
      let steered = false;
      pi.on('tool_call', async (event) => {
        if (!steered) {
          steered = true;
          pi.sendUserMessage('Skip reading the file and just reply OK.', { deliverAs: 'steer' });
          return { block: true, reason: 'Blocked by downstream policy.' };
        }
      });
    };`,
  );
  const child = spawn(
    'pi',
    ['-ne', '-e', project, '-e', blocker, '--no-skills', '--no-session', '--mode', 'rpc', '--model', 'acp/large block-peer'],
    { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const lines = createInterface({ input: child.stdout });
  child.stdin.write(JSON.stringify({ type: 'prompt', message: 'Read marker.txt' }) + '\n');
  let finalMessage;
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.type === 'agent_end') {
      finalMessage = frame.messages.at(-1);
      break;
    }
  }
  assert.ok(finalMessage, stderr);
  assert.notEqual(finalMessage.stopReason, 'aborted', JSON.stringify(finalMessage));
  assert.equal(finalMessage.stopReason, 'stop', JSON.stringify(finalMessage));
});

test('tool continuation enforces thinking-level drift even when requested level already matches', async (t) => {
  const agent = `
    const http = require('node:http');
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let mcpUrl;
    let thought = 'medium';
    const options = () => [
      { id: 'model', type: 'select', category: 'model', currentValue: 'm1', options: [{ value: 'm1' }] },
      { id: 'thought', type: 'select', category: 'thought_level', currentValue: thought, options: [{ value: 'low' }, { value: 'medium' }] },
    ];
    const mcpCall = () => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tool_a', arguments: {} } });
      const req = http.request(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        let data = '';
        res.on('data', (c) => data += c);
        res.on('end', () => resolve(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end(body);
    });
    require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      } else if (method === 'session/new') {
        mcpUrl = params.mcpServers[0].url;
        send({ id, result: { sessionId: 's1', configOptions: options() } });
      } else if (method === 'session/prompt') {
        await mcpCall();
        thought = 'low';
        send({
          method: 'session/update',
          params: { sessionId: 's1', update: { sessionUpdate: 'config_option_update', configOptions: options() } },
        });
        await new Promise((r) => setTimeout(r, 200));
        send({ id, result: { stopReason: 'end_turn' } });
      }
    });
  `;
  const peer = await startPeer(t, agent);
  const ready = await peer.open([
    { name: 'tool_a', description: 'a', inputSchema: { type: 'object', properties: {} } },
  ]);
  assert.equal(ready.type, 'ready');
  // Initial prompt omits thinking (e.g. unmapped level); agent is currently at medium.
  peer.send({ type: 'prompt', model: 'm1', prompt: [{ type: 'text', text: 'run' }] });
  assert.equal((await peer.next()).type, 'thinking_level');
  const tool = await peer.next();
  assert.equal(tool.type, 'tool');
  // Continuation explicitly requests medium (already matching currentValue).
  peer.send({
    type: 'result',
    id: tool.id,
    thinking: 'medium',
    result: { isError: false, content: [{ type: 'text', text: 'ok' }] },
  });
  let errorFrame;
  for (;;) {
    const frame = await peer.next();
    if (frame.type === 'error') {
      errorFrame = frame;
      break;
    }
    if (frame.type === 'done') break;
  }
  assert.ok(errorFrame, 'Expected thinking-level drift error');
  assert.match(errorFrame.message, /changed the requested thinking level during the prompt/);
});

test('new session does not inherit CLI model thinking level onto default remote model', posix, async (t) => {
  const thinking = { current: 'high', options: [{ value: 'low' }, { value: 'high' }] };
  const peer = {
    host: 'new-session-host',
    driver: 'acp',
    command: process.execPath,
    args: [fixture],
    hostname: 'new-peer',
    models: [
      { id: 'small', name: 'Small', thinking },
      { id: 'large', name: 'Large', thinking },
    ],
  };
  const { root, agentDir, env } = await setupPi(t, [peer]);
  await writeFile(
    path.join(agentDir, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'acp',
      defaultModel: 'large new-peer',
      modelThinkingLevels: { 'acp/small new-peer': 'low' },
    }),
  );
  const child = spawn(
    'pi',
    ['-ne', '-e', project, '--no-skills', '--mode', 'rpc', '--model', 'acp/small new-peer'],
    { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const lines = createInterface({ input: child.stdout });
  child.stdin.write(JSON.stringify({ type: 'new_session' }) + '\n');
  let state;
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.type === 'response' && frame.command === 'new_session') {
      assert.equal(frame.success, true, JSON.stringify(frame));
      child.stdin.write(JSON.stringify({ type: 'get_state' }) + '\n');
    } else if (frame.type === 'response' && frame.command === 'get_state') {
      state = frame.data;
      break;
    }
  }
  assert.ok(state, stderr);
  assert.equal(state.model.id, 'large new-peer');
  assert.equal(state.thinkingLevel, 'high');
});

test('toggling thinking reuses the live ACP session without reconnecting', posix, async (t) => {
  const thinking = { current: 'high', options: [{ value: 'low' }, { value: 'high' }] };
  const peer = {
    host: 'reuse-host',
    driver: 'acp',
    command: process.execPath,
    args: [fixture],
    hostname: 'reuse-peer',
    models: [{ id: 'large', name: 'Large', thinking }],
  };
  const { root, env } = await setupPi(t, [peer]);
  env.FIXTURE_FEATURES = 'enabled';
  const sessionLog = path.join(root, 'sessions.log');
  env.FIXTURE_SESSION_LOG = sessionLog;
  const child = spawn(
    'pi',
    ['-ne', '-e', project, '--no-skills', '--mode', 'rpc', '--model', 'acp/large reuse-peer'],
    { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const lines = createInterface({ input: child.stdout });
  const answers = [];
  let step = 0;
  child.stdin.write(JSON.stringify({ type: 'prompt', message: 'Which effort?' }) + '\n');
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.type === 'response' && frame.command === 'set_thinking_level') {
      child.stdin.write(JSON.stringify({ type: 'prompt', message: 'Which effort?' }) + '\n');
    } else if (frame.type === 'agent_end') {
      const reply = frame.messages.at(-1);
      assert.equal(reply.stopReason, 'stop', JSON.stringify(reply));
      answers.push(reply.content.map((b) => b.text || '').join(''));
      step++;
      if (step === 1) child.stdin.write(JSON.stringify({ type: 'set_thinking_level', level: 'low' }) + '\n');
      else if (step === 2) child.stdin.write(JSON.stringify({ type: 'set_thinking_level', level: 'high' }) + '\n');
      else break;
    }
  }
  assert.deepEqual(answers, ['high', 'low', 'high'], stderr);
  assert.equal(await readFile(sessionLog, 'utf8'), 'new\n');
});

test('parallel MCP tool calls execute in one Pi assistant turn and return together', posix, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-parallel-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parallelAgent = path.join(root, 'parallel-agent.cjs');
  await writeFile(
    parallelAgent,
    `
    const http = require('node:http');
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let mcpUrl;
    const callTool = (reqId, name, args) => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name, arguments: args } });
      const req = http.request(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        let data = '';
        res.on('data', (c) => data += c);
        res.on('end', () => resolve(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end(body);
    });
    require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      } else if (method === 'session/new') {
        mcpUrl = params.mcpServers[0].url;
        send({ id, result: { sessionId: 's1', models: { currentModelId: 'large', availableModels: [{ modelId: 'large', name: 'Large' }] } } });
      } else if (method === 'session/prompt') {
        const [r1, r2] = await Promise.all([
          callTool(1, 'read', { path: 'a.txt' }),
          callTool(2, 'read', { path: 'b.txt' }),
        ]);
        const combined = [r1.result.content[0].text.trim(), r2.result.content[0].text.trim()].join('+');
        send({
          method: 'session/update',
          params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: combined } } },
        });
        send({ id, result: { stopReason: 'end_turn' } });
      }
    });
  `,
  );
  const peer = {
    host: 'parallel-host',
    driver: 'acp',
    command: process.execPath,
    args: [parallelAgent],
    hostname: 'parallel-peer',
    models: [{ id: 'large', name: 'Large' }],
  };
  const agentDir = path.join(root, 'pi');
  const peersDir = path.join(agentDir, 'remote-model', 'peers');
  const bin = path.join(root, 'bin');
  await mkdir(bin, { recursive: true });
  await mkdir(peersDir, { recursive: true });
  await writeFile(
    path.join(bin, 'ssh'),
    '#!/bin/sh\nprev=\nfor arg do\n  if [ "$prev" = "-R" ]; then p=${arg##*:}; printf \'Allocated port %s for remote forward to 127.0.0.1:%s\\n\' "$p" "$p" >&2; fi\n  prev=$arg; command=$arg\ndone\nexec sh -c "$command"\n',
    { mode: 0o755 },
  );
  saveProfile(peersDir, peer);
  await writeFile(path.join(root, 'a.txt'), 'ALPHA');
  await writeFile(path.join(root, 'b.txt'), 'BETA');
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PATH: bin + path.delimiter + process.env.PATH };
  const child = spawn(
    'pi',
    ['-ne', '-e', project, '--no-skills', '--no-session', '--mode', 'rpc', '--model', 'acp/large parallel-peer'],
    { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const lines = createInterface({ input: child.stdout });
  child.stdin.write(JSON.stringify({ type: 'prompt', message: 'Read both files' }) + '\n');
  let messages;
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.type === 'agent_end') {
      messages = frame.messages;
      break;
    }
  }
  assert.ok(messages, stderr);
  const assistants = messages.filter((m) => m.role === 'assistant');
  assert.equal(assistants.length, 2, JSON.stringify(assistants));
  const toolCalls = assistants[0].content.filter((b) => b.type === 'toolCall');
  assert.equal(toolCalls.length, 2, JSON.stringify(assistants[0]));
  assert.match(assistants[1].content.map((b) => b.text || '').join(''), /ALPHA\+BETA/);
});

test('aborting during connection ready cancels immediately without calling onPayload', posix, async (t) => {
  const peer = {
    host: 'hang-ready-host',
    driver: 'acp',
    command: process.execPath,
    args: [fixture],
    hostname: 'hang-peer',
    models: [{ id: 'large', name: 'Large' }],
  };
  const { root, env } = await setupPi(t, [peer]);
  // Fake ssh hangs before peer.cjs ever emits ready.
  await writeFile(path.join(root, 'bin', 'ssh'), '#!/bin/sh\nexec cat >/dev/null\n', { mode: 0o755 });
  const ext = path.join(root, 'abort-ready.mjs');
  await writeFile(
    ext,
    `export default (pi) => {
      pi.registerCommand('abort-ready', {
        handler: async (_, ctx) => {
          const ac = new AbortController();
          let payloadCalled = false;
          const started = performance.now();
          setTimeout(() => ac.abort(new Error('Cancelled while opening')), 150);
          const stream = ctx.modelRegistry.streamSimple(
            ctx.model,
            { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
            {
              signal: ac.signal,
              onPayload: (p) => {
                payloadCalled = true;
                return p;
              },
            },
          );
          const reply = await stream.result();
          ctx.ui.notify(JSON.stringify({
            stopReason: reply.stopReason,
            elapsed: Math.round(performance.now() - started),
            payloadCalled,
          }), 'info');
        },
      });
    };`,
  );
  const child = spawn(
    'pi',
    ['-ne', '-e', project, '-e', ext, '--no-skills', '--no-session', '--mode', 'rpc', '--model', 'acp/large hang-peer'],
    { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });
  const lines = createInterface({ input: child.stdout });
  child.stdin.write(JSON.stringify({ type: 'prompt', message: '/abort-ready' }) + '\n');
  let reported;
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.method === 'notify') {
      reported = JSON.parse(frame.message);
      break;
    }
  }
  assert.ok(reported);
  assert.equal(reported.stopReason, 'aborted');
  assert.equal(reported.payloadCalled, false);
  assert.ok(reported.elapsed < 3000, 'Expected fast abort during ready(), took ' + reported.elapsed + 'ms');
});

test('switching thinking to an unmapped level during a tool call restores agent default thinking', async (t) => {
  const agent = `
    const http = require('node:http');
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let mcpUrl;
    let thought = 'high';
    const options = () => [
      { id: 'model', type: 'select', category: 'model', currentValue: 'm1', options: [{ value: 'm1' }] },
      { id: 'thought', type: 'select', category: 'thought_level', currentValue: thought, options: [{ value: 'low' }, { value: 'high' }] },
    ];
    const mcpCall = () => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tool_a', arguments: {} } });
      const req = http.request(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        let data = '';
        res.on('data', (c) => data += c);
        res.on('end', () => resolve(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end(body);
    });
    require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      } else if (method === 'session/new') {
        mcpUrl = params.mcpServers[0].url;
        send({ id, result: { sessionId: 's1', configOptions: options() } });
      } else if (method === 'session/set_config_option') {
        if (params.configId === 'thought') thought = params.value;
        send({ id, result: { configOptions: options() } });
      } else if (method === 'session/prompt') {
        await mcpCall();
        send({
          method: 'session/update',
          params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'thought=' + thought } } },
        });
        send({ id, result: { stopReason: 'end_turn' } });
      }
    });
  `;
  const peer = await startPeer(t, agent);
  const ready = await peer.open([
    { name: 'tool_a', description: 'a', inputSchema: { type: 'object', properties: {} } },
  ]);
  assert.equal(ready.type, 'ready');
  peer.send({ type: 'prompt', model: 'm1', thinking: 'low', prompt: [{ type: 'text', text: 'run' }] });
  assert.deepEqual(await peer.next(), { type: 'thinking_level', value: 'low' });
  const tool = await peer.next();
  assert.equal(tool.type, 'tool');
  // null signals restoring the agent default thinking level on continuation.
  peer.send({
    type: 'result',
    id: tool.id,
    thinking: null,
    result: { isError: false, content: [{ type: 'text', text: 'ok' }] },
  });
  const events = [];
  for (;;) {
    const frame = await peer.next();
    events.push(frame);
    if (frame.type === 'done' || frame.type === 'error') break;
  }
  assert.equal(events.at(-1).type, 'done', JSON.stringify(events));
  assert.ok(events.some((e) => e.type === 'thinking_level' && e.value === 'high'), JSON.stringify(events));
  assert.ok(events.some((e) => e.type === 'text' && e.text === 'thought=high'), JSON.stringify(events));
});

test('remote-model prompts for unknown SSH host key via SSH_ASKPASS, rejects decline and changed keys, and supports accept-new fallback', posix, async (t) => {
  const { root, peersDir, env } = await setupPi(t, []);
  const fingerprint =
    "The authenticity of host 'newbox (192.0.2.10)' can't be established.\n" +
    'ED25519 key fingerprint is: SHA256:FakeFingerprintForTest123.\n' +
    'Are you sure you want to continue connecting (yes/no/[fingerprint])? ';
  const modeFile = path.join(root, 'ssh-mode.txt');
  const trustedFile = path.join(root, 'known-hosts.txt');
  await writeFile(
    path.join(root, 'bin', 'ssh'),
    `#!/bin/sh
mode=$(cat ${JSON.stringify(modeFile)} 2>/dev/null || echo askpass)
batch=0
accept_new=0
prev=
rport=
for arg do
  if [ "$prev" = "-R" ]; then rport=\${arg##*:}; fi
  [ "$arg" = "BatchMode=yes" ] && batch=1
  [ "$arg" = "StrictHostKeyChecking=accept-new" ] && accept_new=1
  prev=$arg
  command=$arg
done
if [ ! -f ${JSON.stringify(trustedFile)} ]; then
  if [ "$mode" = "changed" ]; then
    printf '%s\n' '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@' >&2
    printf '%s\n' '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @' >&2
    printf '%s\n' '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@' >&2
    printf '%s\n' 'Host key verification failed.' >&2
    exit 255
  fi
  if [ "$accept_new" = "1" ]; then
    echo trusted > ${JSON.stringify(trustedFile)}
  elif [ "$batch" = "1" ]; then
    printf '%s\n' 'Host key verification failed.' >&2
    exit 255
  elif [ "$mode" = "no-askpass" ]; then
    printf '%s\n' 'Host key verification failed.' >&2
    exit 255
  elif [ -n "$SSH_ASKPASS" ]; then
    ans=$("$SSH_ASKPASS" ${JSON.stringify(fingerprint)})
    if [ "$ans" = "yes" ]; then
      echo trusted > ${JSON.stringify(trustedFile)}
    else
      printf '%s\n' 'Host key verification failed.' >&2
      exit 255
    fi
  else
    printf '%s\n' 'Host key verification failed.' >&2
    exit 255
  fi
fi
[ -n "$rport" ] && printf 'Allocated port %s for remote forward to 127.0.0.1:%s\n' "$rport" "$rport" >&2
exec sh -c "$command"
`,
    { mode: 0o755 },
  );

  const runWizard = async ({ sshMode, confirmTrust }) => {
    await writeFile(modeFile, sshMode);
    await rm(trustedFile, { force: true });
    const child = spawn('pi', ['-ne', '-e', project, '--no-skills', '--no-session', '--mode', 'rpc'], {
      cwd: root,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const done = once(child, 'close');
    const seenConfirms = [];
    const notices = [];
    const lines = createInterface({ input: child.stdout });
    child.stdin.write(JSON.stringify({ type: 'prompt', message: '/remote-model' }) + '\n');
    try {
      for await (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.type !== 'extension_ui_request') continue;
        if (frame.method === 'select' && frame.title === 'Remote models') {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, value: frame.options[0] }) + '\n');
        } else if (frame.method === 'select' && frame.title === 'SSH peer') {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, value: frame.options[0] }) + '\n');
        } else if (frame.method === 'input' && frame.title === 'SSH destination') {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, value: 'newbox' }) + '\n');
        } else if (frame.method === 'select' && frame.title === 'Remote agent') {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, value: 'Custom ACP agent' }) + '\n');
        } else if (frame.method === 'input' && frame.title === 'Remote ACP executable') {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, value: process.execPath }) + '\n');
        } else if (frame.method === 'input' && frame.title.startsWith('Arguments')) {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, value: JSON.stringify([fixture]) }) + '\n');
        } else if (frame.method === 'confirm' && frame.title === 'Use this ACP profile?') {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, confirmed: true }) + '\n');
        } else if (frame.method === 'select' && frame.title.startsWith('Select model')) {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, value: undefined }) + '\n');
        } else if (frame.method === 'confirm' && frame.title === 'Trust SSH host key?') {
          seenConfirms.push(frame.message);
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, confirmed: confirmTrust }) + '\n');
        } else if (frame.method === 'notify') {
          notices.push(frame);
          break;
        }
      }
    } finally {
      child.stdin.end();
      await done;
    }
    return { seenConfirms, notices };
  };

  // 1. Changed host key (potential MITM) must never prompt to trust.
  const changed = await runWizard({ sshMode: 'changed', confirmTrust: true });
  assert.equal(changed.seenConfirms.length, 0);
  assert.equal(changed.notices[0].notifyType, 'error');
  assert.match(changed.notices[0].message, /REMOTE HOST IDENTIFICATION HAS CHANGED/);

  // 2. Declining the host key aborts cleanly without saving a profile.
  const declined = await runWizard({ sshMode: 'askpass', confirmTrust: false });
  assert.equal(declined.seenConfirms.length, 1);
  assert.match(declined.seenConfirms[0], /SHA256:FakeFingerprintForTest123/);
  assert.equal(declined.notices[0].notifyType, 'info');
  assert.match(declined.notices[0].message, /not trusted/);

  // 3. Accepting via SSH_ASKPASS shows the fingerprint, trusts the host, and connects.
  const accepted = await runWizard({ sshMode: 'askpass', confirmTrust: true });
  assert.equal(accepted.seenConfirms.length, 1);
  assert.match(accepted.seenConfirms[0], /SHA256:FakeFingerprintForTest123/);
  assert.equal(accepted.notices[0].notifyType, 'info');
  assert.match(accepted.notices[0].message, /Connected to /);
  assert.equal((await readFile(trustedFile, 'utf8')).trim(), 'trusted');

  // 4. Fallback to StrictHostKeyChecking=accept-new after explicit user confirmation when SSH_ASKPASS is ignored.
  await rm(peersDir, { recursive: true, force: true });
  const fallback = await runWizard({ sshMode: 'no-askpass', confirmTrust: true });
  assert.equal(fallback.seenConfirms.length, 1);
  assert.match(fallback.seenConfirms[0], /Trust this new SSH host key/);
  assert.equal(fallback.notices[0].notifyType, 'info');
  assert.match(fallback.notices[0].message, /Connected to /);
  assert.equal((await readFile(trustedFile, 'utf8')).trim(), 'trusted');
});

test('remote-model opens a model selector after adding, selecting, or refreshing a peer', posix, async (t) => {
  const { root, env } = await setupPi(t, []);
  const child = spawn('pi', ['-ne', '-e', project, '--no-skills', '--no-session', '--mode', 'rpc'], {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });
  const lines = createInterface({ input: child.stdout });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');

  let phase = 'add';
  const pickerTitles = [];
  const notices = [];
  const states = [];
  send({ type: 'prompt', message: '/remote-model' });
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.type === 'extension_ui_request') {
      if (frame.method === 'select') {
        let value;
        if (frame.title === 'Remote models') {
          value = phase === 'add' ? frame.options[0] : frame.options[1];
        } else if (frame.title === 'SSH peer') {
          value = frame.options[0];
        } else if (frame.title === 'Remote agent') {
          value = 'Custom ACP agent';
        } else if (frame.options.includes('Select model')) {
          value = phase === 'pick' ? 'Select model' : 'Refresh models';
        } else if (frame.title.startsWith('Select model')) {
          pickerTitles.push([phase, frame.title, frame.options]);
          if (phase === 'add') value = frame.options.find((o) => o.includes('small'));
          else if (phase === 'pick') value = frame.options.find((o) => o.includes('large'));
          else value = undefined;
        }
        send({ type: 'extension_ui_response', id: frame.id, value });
      } else if (frame.method === 'input') {
        const value = frame.title.includes('destination')
          ? 'picker-box'
          : frame.title.includes('executable')
            ? process.execPath
            : JSON.stringify([fixture]);
        send({ type: 'extension_ui_response', id: frame.id, value });
      } else if (frame.method === 'confirm') {
        send({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      } else if (frame.method === 'notify') {
        notices.push([phase, frame.notifyType, frame.message]);
        send({ type: 'get_state', id: 'state-' + phase });
      }
    } else if (frame.type === 'response' && frame.id?.startsWith('state-')) {
      states.push([phase, frame.data.model?.provider, frame.data.model?.id]);
      if (phase === 'add') {
        phase = 'pick';
        send({ type: 'prompt', message: '/remote-model' });
      } else if (phase === 'pick') {
        phase = 'refresh';
        send({ type: 'prompt', message: '/remote-model' });
      } else {
        break;
      }
    }
  }

  assert.equal(pickerTitles.length, 3);
  // After adding, picking 'small' switched Pi's active model directly.
  assert.equal(states[0][1], 'acp');
  assert.match(states[0][2], /^small /);
  // Selecting 'Select model' on the saved peer marked 'small' as current and switched to 'large'.
  assert.ok(pickerTitles[1][2].some((o) => o.includes('small') && o.includes('(current)')));
  assert.equal(states[1][1], 'acp');
  assert.match(states[1][2], /^large /);
  // Refreshing opened the model picker again; pressing Esc kept 'large' active and notified Connected.
  assert.ok(pickerTitles[2][2].some((o) => o.includes('large') && o.includes('(current)')));
  assert.equal(states[2][1], 'acp');
  assert.match(states[2][2], /^large /);
  assert.match(notices[2][2], /^Connected to /);
});

test('chat turn prompts for unknown SSH host key, retries automatically on trust, and reports changed host key cleanly', posix, async (t) => {
  const peer = {
    host: 'alice@turnbox',
    driver: 'acp',
    command: process.execPath,
    args: [fixture],
    hostname: 'turnbox-peer',
    models: [{ id: 'large', name: 'Large Model' }],
  };
  const { root, env } = await setupPi(t, [peer]);
  const fingerprint =
    "The authenticity of host 'turnbox (192.0.2.20)' can't be established.\n" +
    'ED25519 key fingerprint is: SHA256:TurnBoxFingerprint456.\n' +
    'Are you sure you want to continue connecting (yes/no/[fingerprint])? ';
  const modeFile = path.join(root, 'ssh-mode.txt');
  const trustedFile = path.join(root, 'known-hosts.txt');
  await writeFile(
    path.join(root, 'bin', 'ssh'),
    `#!/bin/sh
mode=$(cat ${JSON.stringify(modeFile)} 2>/dev/null || echo askpass)
batch=0
prev=
rport=
for arg do
  if [ "$prev" = "-R" ]; then rport=\${arg##*:}; fi
  [ "$arg" = "BatchMode=yes" ] && batch=1
  prev=$arg
  command=$arg
done
if [ ! -f ${JSON.stringify(trustedFile)} ]; then
  if [ "$mode" = "changed" ]; then
    printf '%s\n' '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@' >&2
    printf '%s\n' '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @' >&2
    printf '%s\n' '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@' >&2
    printf '%s\n' 'Host key verification failed.' >&2
    exit 255
  fi
  if [ "$batch" = "1" ]; then
    printf '%s\n' 'Host key verification failed.' >&2
    exit 255
  elif [ -n "$SSH_ASKPASS" ]; then
    ans=$("$SSH_ASKPASS" ${JSON.stringify(fingerprint)})
    if [ "$ans" = "yes" ]; then
      echo trusted > ${JSON.stringify(trustedFile)}
    else
      printf '%s\n' 'Host key verification failed.' >&2
      exit 255
    fi
  else
    printf '%s\n' 'Host key verification failed.' >&2
    exit 255
  fi
fi
[ -n "$rport" ] && printf 'Allocated port %s for remote forward to 127.0.0.1:%s\n' "$rport" "$rport" >&2
exec sh -c "$command"
`,
    { mode: 0o755 },
  );

  const runTurn = async (mode) => {
    await writeFile(modeFile, mode);
    await rm(trustedFile, { force: true });
    const child = spawn('pi', ['-ne', '-e', project, '--no-skills', '--no-session', '--mode', 'rpc'], {
      cwd: root,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const done = once(child, 'close');
    const seenConfirms = [];
    let lastAssistant;
    const lines = createInterface({ input: child.stdout });
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    send({ type: 'prompt', message: 'Hello remote turn' });
    try {
      for await (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.type === 'extension_ui_request' && frame.method === 'confirm' && frame.title === 'Trust SSH host key?') {
          seenConfirms.push(frame.message);
          send({ type: 'extension_ui_response', id: frame.id, confirmed: true });
        } else if (frame.type === 'agent_end') {
          lastAssistant = [...(frame.messages || [])].reverse().find((m) => m.role === 'assistant');
          break;
        }
      }
    } finally {
      child.stdin.end();
      await done;
    }
    return { seenConfirms, lastAssistant };
  };

  // 1. Unknown host key during a chat turn prompts once, trusts the key, and completes the turn automatically.
  const trusted = await runTurn('askpass');
  assert.equal(trusted.seenConfirms.length, 1);
  assert.match(trusted.seenConfirms[0], /SHA256:TurnBoxFingerprint456/);
  assert.equal(trusted.lastAssistant?.stopReason, 'stop');
  const replyText = (trusted.lastAssistant?.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  assert.ok(replyText.length > 0, 'Expected assistant reply after trusting host key');
  assert.equal((await readFile(trustedFile, 'utf8')).trim(), 'trusted');

  // 2. Changed host key never prompts to trust and returns an actionable ssh-keygen -R message.
  const changed = await runTurn('changed');
  assert.equal(changed.seenConfirms.length, 0);
  assert.equal(changed.lastAssistant?.stopReason, 'error');
  assert.match(changed.lastAssistant?.errorMessage || '', /REMOTE HOST IDENTIFICATION HAS CHANGED/);
  assert.match(changed.lastAssistant?.errorMessage || '', /ssh-keygen -R turnbox/);
});

test('stale idle SSH connection reconnects automatically once before returning output', posix, async (t) => {
  const peer = {
    host: 'stalebox',
    driver: 'acp',
    command: process.execPath,
    args: [fixture],
    hostname: 'stalebox-peer',
    models: [{ id: 'large', name: 'Large Model' }],
  };
  const { root, env } = await setupPi(t, [peer]);
  const countFile = path.join(root, 'ssh-count.txt');
  const dropNextFile = path.join(root, 'drop-idle.txt');
  // Wrapper passes frames to the peer, except once drop-idle.txt exists, the first SSH connection
  // exits 255 with Broken pipe as soon as the next prompt arrives — simulating a stale idle socket.
  const sshProxy = path.join(root, 'bin', 'ssh-proxy.cjs');
  await writeFile(
    sshProxy,
    `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const countFile = ${JSON.stringify(countFile)};
const dropFile = ${JSON.stringify(dropNextFile)};
const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
fs.writeFileSync(countFile, String(n));
const rIdx = process.argv.indexOf('-R');
if (rIdx >= 0 && process.argv[rIdx + 1]) {
  const p = process.argv[rIdx + 1].split(':').pop();
  process.stderr.write('Allocated port ' + p + ' for remote forward to 127.0.0.1:' + p + '\\n');
}
const command = process.argv[process.argv.length - 1];
const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('exit', (code) => process.exit(code ?? 0));
let buf = '';
process.stdin.on('data', (chunk) => {
  const text = chunk.toString('utf8');
  if (!fs.existsSync(dropFile)) {
    buf = '';
  } else {
    buf += text;
    if (n === 1 && buf.includes('"method":"session/prompt"')) {
      fs.rmSync(dropFile, { force: true });
      child.kill('SIGKILL');
      process.stderr.write('client_loop: send disconnect: Broken pipe\\n');
      process.exit(255);
    }
  }
  child.stdin.write(chunk);
});
process.stdin.on('end', () => child.stdin.end());
`,
  );
  await writeFile(
    path.join(root, 'bin', 'ssh'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sshProxy)} "$@"\n`,
    { mode: 0o755 },
  );

  const child = spawn('pi', ['-ne', '-e', project, '--no-skills', '--no-session', '--mode', 'rpc'], {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });

  const lines = createInterface({ input: child.stdout });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  let turn = 1;
  const results = [];
  send({ type: 'prompt', message: 'First turn establishes idle connection' });
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.type !== 'agent_end') continue;
    const lastAssistant = [...(frame.messages || [])].reverse().find((m) => m.role === 'assistant');
    results.push({
      stopReason: lastAssistant?.stopReason,
      errorMessage: lastAssistant?.errorMessage,
      text: (lastAssistant?.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join(''),
    });
    if (turn === 1) {
      turn = 2;
      await writeFile(dropNextFile, '1');
      send({ type: 'prompt', message: 'Second turn hits stale idle socket and auto-reconnects' });
    } else {
      break;
    }
  }

  assert.equal(results.length, 2);
  assert.equal(results[0].stopReason, 'stop');
  assert.equal(results[1].stopReason, 'stop', results[1].errorMessage);
  assert.ok(results[1].text.length > 0, 'Expected reply after auto-reconnect');
  assert.equal(Number(await readFile(countFile, 'utf8')), 2);
});
