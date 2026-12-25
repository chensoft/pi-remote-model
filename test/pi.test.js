import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const peerScript = path.join(project, 'lib', 'peer.cjs');
const posix = { skip: process.platform === 'win32' };

async function startFakeOpenAiServer(t) {
  const requests = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const payload = JSON.parse(body);
      requests.push(payload);

      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
      const extractText = (content) =>
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .filter((b) => b.type === 'text')
                .map((b) => b.text)
                .join('\n')
            : '';
      const isToolImageUser = (m) =>
        m.role === 'user' && extractText(m.content).includes('Attached image(s) from tool result:');
      const lastUser = [...messages].reverse().find((m) => m.role === 'user' && !isToolImageUser(m));
      const userText = extractText(lastUser?.content);
      const lastUserIndex = messages.lastIndexOf(lastUser);
      const toolResultsSinceUser = messages.slice(lastUserIndex + 1).filter((m) => m.role === 'tool');
      const hasImages = messages
        .slice(lastUserIndex)
        .some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'image_url'));

      if (userText.includes('TRIGGER_HTTP_ERROR')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Upstream remote Pi error' } }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
      const id = 'chatcmpl-' + requests.length;

      if (userText.includes('TRIGGER_LENGTH')) {
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'truncated' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (userText.includes('PARALLEL_AND_UPDATE') && toolResultsSinceUser.length === 0) {
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', reasoning_content: 'Running local tools.' },
              finish_reason: null,
            },
          ],
        });
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_a',
                    type: 'function',
                    function: { name: 'tool_a', arguments: '{"k":1}' },
                  },
                  {
                    index: 1,
                    id: 'call_b',
                    type: 'function',
                    function: { name: 'tool_b', arguments: '{"k":2}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (userText.includes('CALL_DYNAMIC_C') && toolResultsSinceUser.length === 0) {
        const hasC = (payload.tools || []).some((t) => t.function?.name === 'tool_c');
        if (!hasC) {
          send({
            id,
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'MISSING_TOOL_C' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_c',
                    type: 'function',
                    function: { name: 'tool_c', arguments: '{"v":"dyn"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (userText.includes('READ_SECRET') && toolResultsSinceUser.length === 0) {
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_read',
                    type: 'function',
                    function: { name: 'read', arguments: '{"path":"secret.txt"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 60, completion_tokens: 15, total_tokens: 75 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (userText.includes('STEER_TEST') && toolResultsSinceUser.length === 0) {
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_wait',
                    type: 'function',
                    function: { name: 'tool_a', arguments: '{"wait":true}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        send({
          id,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const toolSummary = toolResultsSinceUser
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('|');
      const reply = [
        'MODEL=' + payload.model,
        'SYS=' + String(systemMsg).slice(0, 40),
        'USER=' + userText,
        'IMG=' + (hasImages ? '1' : '0'),
        'MSGS=' + messages.length,
        ...(toolSummary ? ['TOOLS=' + toolSummary] : []),
      ].join(';');

      send({
        id,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
      });
      send({
        id,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
      });
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return {
    port: server.address().port,
    requests,
  };
}

async function createRemotePiAgentDir(t, port, { empty = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-remote-agent-'));
  const agentDir = path.join(root, 'agent');
  const stateDir = path.join(root, 'state');
  await mkdir(agentDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  if (!empty) {
    await writeFile(
      path.join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          demo: {
            baseUrl: 'http://localhost:' + port + '/v1',
            apiKey: 'dummy-key',
            api: 'openai-completions',
            models: [
              {
                id: 'm-plain',
                name: 'Plain Model',
                reasoning: false,
                input: ['text'],
                contextWindow: 64000,
                maxTokens: 4096,
                cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
              },
              {
                id: 'm-think',
                name: 'Think Model',
                reasoning: true,
                input: ['text', 'image'],
                contextWindow: 200000,
                maxTokens: 16384,
                cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              },
            ],
          },
          'corp/gw': {
            baseUrl: 'http://localhost:' + port + '/v1',
            apiKey: 'dummy-key',
            api: 'openai-completions',
            models: [
              {
                id: 'm-gw',
                name: 'Gateway Model',
                reasoning: false,
                input: ['text'],
                contextWindow: 32000,
                maxTokens: 2048,
              },
            ],
          },
        },
      }),
      'utf8',
    );
  }
  return { root, agentDir, stateDir };
}

async function startPiPeer(t, env = {}) {
  const child = spawn(process.execPath, [peerScript], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const done = once(child, 'close');
  const timeout = setTimeout(() => child.kill(), 30_000);
  t.after(async () => {
    clearTimeout(timeout);
    child.stdin.end();
    await done;
  });

  const queue = [];
  let waiter;
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const frame = JSON.parse(line);
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(frame);
    } else {
      queue.push(frame);
    }
  });
  const next = () =>
    queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => (waiter = resolve));
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  const boot = await next();
  assert.equal(boot.type, 'boot');

  const profile = { driver: 'pi', host: 'pi-box', command: 'pi', args: ['--offline'] };
  return { profile, next, send, done, stderr: () => stderr };
}

test('real pi peer handles discovery, parallel bridge tools, dynamic tools, thinking clamping, steering, usage, cost, and fork', posix, async (t) => {
  const api = await startFakeOpenAiServer(t);
  const { agentDir, stateDir } = await createRemotePiAgentDir(t, api.port);
  const env = {
    PI_CODING_AGENT_DIR: agentDir,
    XDG_STATE_HOME: stateDir,
    // Verify 127.0.0.1 loopback tool bridge bypasses HTTP_PROXY even when 127.0.0.1 is NOT in NO_PROXY.
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: 'localhost',
  };

  // 1. Discovery uses --no-session and returns multi-provider catalog without forkSource.
  {
    const peer = await startPiPeer(t, env);
    peer.send({ type: 'open', profile: peer.profile, tools: [], discoverCapabilities: true });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forkSource, undefined);
    assert.equal(ready.supportsSteering, true);
    assert.deepEqual(
      ready.models.map((m) => m.id),
      ['demo/m-plain', 'demo/m-think', 'corp/gw/m-gw'],
    );
    assert.equal(ready.models[0].thinking, undefined);
    assert.equal(ready.models[0].image, false);
    assert.equal(ready.models[0].contextWindow, 64000);
    assert.equal(ready.models[1].image, true);
    assert.equal(ready.models[1].contextWindow, 200000);
    assert.equal(ready.models[1].maxTokens, 16384);
    assert.equal(ready.models[1].thinking.current, 'medium');
  }

  // 2. Full session: parallel tools + isError + image + workspaceInstructions + dynamic tool_c + thinking clamp + steering + slash prompt
  let session1ForkSource;
  {
    const peer = await startPiPeer(t, env);
    peer.send({ type: 'prepare', profile: peer.profile });
    assert.equal((await peer.next()).type, 'prepared');
    peer.send({
      type: 'open',
      system: 'LOCAL_PI_SYSTEM_PROMPT',
      tools: [
        { name: 'tool_a', description: 'Tool A', inputSchema: { type: 'object', properties: { k: { type: 'number' } } } },
        { name: 'tool_b', description: 'Tool B', inputSchema: { type: 'object', properties: { k: { type: 'number' } } } },
      ],
    });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.systemApplied, true);
    assert.equal(ready.forked, false);
    assert.ok(ready.forkSource);
    session1ForkSource = ready.forkSource;

    // Request xhigh on a model supporting up to high -> clamped cleanly to high.
    peer.send({
      type: 'prompt',
      model: 'demo/m-think',
      thinking: 'xhigh',
      prompt: [
        { type: 'text', text: 'PARALLEL_AND_UPDATE' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      ],
    });
    const toolCalls = [];
    let thinking = '';
    let thinkingLevel;
    while (toolCalls.length < 2) {
      const f = await peer.next();
      if (f.type === 'thinking_level') thinkingLevel = f.value;
      if (f.type === 'thinking') thinking += f.text;
      if (f.type === 'tool') toolCalls.push(f);
    }
    assert.equal(thinkingLevel, 'high');
    assert.equal(thinking, 'Running local tools.');
    assert.deepEqual(
      toolCalls.map((c) => c.name).sort(),
      ['tool_a', 'tool_b'],
    );

    const callA = toolCalls.find((c) => c.name === 'tool_a');
    const callB = toolCalls.find((c) => c.name === 'tool_b');
    peer.send({ type: 'admit_tool', id: callA.id });
    assert.deepEqual(await peer.next(), { type: 'tool_admission', id: callA.id, allowed: true });

    peer.send({
      type: 'result',
      id: callA.id,
      result: {
        isError: true,
        content: [
          { type: 'text', text: 'err-a' },
          { type: 'image', mimeType: 'image/png', data: 'QUJD' },
        ],
      },
    });
    peer.send({
      type: 'result',
      id: callB.id,
      thinking: 'low',
      tools: [
        { name: 'tool_a', description: 'Tool A', inputSchema: { type: 'object', properties: {} } },
        { name: 'tool_b', description: 'Tool B', inputSchema: { type: 'object', properties: {} } },
        { name: 'tool_c', description: 'Dynamic Tool C', inputSchema: { type: 'object', properties: { v: { type: 'string' } } } },
      ],
      result: {
        isError: false,
        content: [{ type: 'text', text: 'ok-b' }],
        workspaceInstructions: 'UPDATED_PI_SYSTEM_PROMPT',
      },
    });

    let answer1 = '';
    let midTurnThinking;
    let done1;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'thinking_level') midTurnThinking = f.value;
      if (f.type === 'text') answer1 += f.text;
      if (f.type === 'done') {
        done1 = f;
        break;
      }
    }
    assert.equal(midTurnThinking, 'low');
    assert.equal(done1.reason, 'end_turn');
    assert.equal(done1.contextWindow, 200000);
    assert.ok(done1.cost > 0, 'Expected non-zero USD cost from remote Pi model');
    assert.equal(done1.usage.inputTokens, 220);
    assert.equal(done1.usage.outputTokens, 55);
    assert.equal(done1.usage.totalTokens, 275);
    assert.match(answer1, /SYS=LOCAL_PI_SYSTEM_PROMPT/);
    assert.match(answer1, /IMG=1/);
    assert.match(answer1, /err-a/);
    assert.match(answer1, /ok-b/);
    assert.match(answer1, /Updated instructions from the Pi workspace/);

    // Next turn uses dynamically registered tool_c AND updated systemPrompt without reconnecting.
    peer.send({
      type: 'prompt',
      model: 'demo/m-think',
      thinking: null,
      prompt: [{ type: 'text', text: 'CALL_DYNAMIC_C' }],
    });
    let dynCall;
    let answer2 = '';
    for (;;) {
      const f = await peer.next();
      if (f.type === 'tool') {
        dynCall = f;
        peer.send({
          type: 'result',
          id: f.id,
          result: { isError: false, content: [{ type: 'text', text: 'DYN_OK:' + f.args.v }] },
        });
      }
      if (f.type === 'text') answer2 += f.text;
      if (f.type === 'done') break;
    }
    assert.equal(dynCall.name, 'tool_c');
    assert.match(answer2, /SYS=UPDATED_PI_SYSTEM_PROMPT/);
    assert.match(answer2, /DYN_OK:dyn/);

    // Steering during an active tool turn injects cleanly into the running remote Pi session.
    peer.send({
      type: 'prompt',
      model: 'demo/m-plain',
      prompt: [{ type: 'text', text: 'STEER_TEST' }],
    });
    let waitCall;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'tool') {
        waitCall = f;
        break;
      }
    }
    // Steering rejects mismatched tool batch IDs, then succeeds with matching ids.
    peer.send({
      type: 'steer',
      id: 'wrong-id',
      ids: ['wrong-id'],
      prompt: [{ type: 'text', text: 'SHOULD_NOT_INJECT' }],
    });
    assert.deepEqual(await peer.next(), { type: 'steer_ack', id: 'wrong-id', injected: false });

    peer.send({
      type: 'steer',
      id: waitCall.id,
      ids: [waitCall.id],
      prompt: [{ type: 'text', text: 'STEERED_NOW' }],
    });
    assert.deepEqual(await peer.next(), { type: 'steer_ack', id: waitCall.id, injected: true });
    peer.send({
      type: 'result',
      id: waitCall.id,
      result: { isError: false, content: [{ type: 'text', text: 'waited' }] },
    });
    let answer3 = '';
    for (;;) {
      const f = await peer.next();
      if (f.type === 'text') answer3 += f.text;
      if (f.type === 'done') break;
    }
    assert.match(answer3, /USER=STEERED_NOW/);

    // Provider with "/" in provider name works via rawModelTargets, and stopReason=length maps to max_tokens.
    peer.send({
      type: 'prompt',
      model: 'corp/gw/m-gw',
      prompt: [{ type: 'text', text: 'TRIGGER_LENGTH' }],
    });
    let lenDone;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'done') {
        lenDone = f;
        break;
      }
    }
    assert.equal(lenDone.reason, 'max_tokens');

    // Slash-prefixed user prompt and Unicode line separators (U+2028/U+2029) reach the model intact.
    peer.send({
      type: 'prompt',
      model: 'demo/m-plain',
      prompt: [{ type: 'text', text: '/help\u2028line2\u2029line3' }],
    });
    let answer4 = '';
    for (;;) {
      const f = await peer.next();
      if (f.type === 'text') answer4 += f.text;
      if (f.type === 'done') break;
    }
    assert.match(answer4, /USER=\/help\u2028line2\u2029line3/);
  }

  // 2b. Upstream provider error surfaces cleanly as an error frame.
  {
    const peer = await startPiPeer(t, env);
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({
      type: 'prompt',
      model: 'demo/m-plain',
      prompt: [{ type: 'text', text: 'TRIGGER_HTTP_ERROR' }],
    });
    let err;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'error') {
        err = f;
        break;
      }
    }
    assert.match(err.message, /Upstream remote Pi error|400|Remote Pi turn failed/i);
  }

  // 3. Cross-process fork via --fork=<session1ForkSource> preserves remote session history with a new forkSource.
  {
    const peer = await startPiPeer(t, env);
    peer.send({
      type: 'open',
      profile: peer.profile,
      tools: [],
      forkFrom: session1ForkSource,
    });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forked, true);
    assert.ok(ready.forkSource);
    assert.notEqual(ready.forkSource, session1ForkSource);

    peer.send({
      type: 'prompt',
      model: 'demo/m-plain',
      prompt: [{ type: 'text', text: 'AFTER_FORK' }],
    });
    let answer = '';
    for (;;) {
      const f = await peer.next();
      if (f.type === 'text') answer += f.text;
      if (f.type === 'done') break;
    }
    const msgsMatch = /MSGS=(\d+)/.exec(answer);
    assert.ok(msgsMatch && Number(msgsMatch[1]) > 5, 'Expected forked session history in prompt: ' + answer);
  }

  // 4. Missing forkFrom falls back cleanly to a fresh session, and flag-shaped forkFrom is rejected.
  for (const badFork of ['00000000-0000-0000-0000-000000000000', '--tools=bash']) {
    const peer = await startPiPeer(t, env);
    peer.send({ type: 'open', profile: peer.profile, tools: [], forkFrom: badFork });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forked, false);
    assert.ok(ready.forkSource);
  }

  // 5. Empty remote Pi catalog returns clear setup guidance.
  {
    const empty = await createRemotePiAgentDir(t, api.port, { empty: true });
    const peer = await startPiPeer(t, { PI_CODING_AGENT_DIR: empty.agentDir, XDG_STATE_HOME: empty.stateDir });
    peer.send({ type: 'open', profile: peer.profile, tools: [], discoverCapabilities: true });
    const err = await peer.next();
    assert.equal(err.type, 'error');
    assert.match(err.message, /No models are configured in remote Pi/);
  }
});

test('local Pi /remote-model connects to remote Pi over SSH, selects model, and executes local read tool', posix, async (t) => {
  const api = await startFakeOpenAiServer(t);
  const remote = await createRemotePiAgentDir(t, api.port);

  const localRoot = await mkdtemp(path.join(tmpdir(), 'pi-local-e2e-'));
  const bin = path.join(localRoot, 'bin');
  const localAgentDir = path.join(localRoot, 'agent');
  await mkdir(bin, { recursive: true });
  await mkdir(localAgentDir, { recursive: true });
  await writeFile(path.join(localRoot, 'secret.txt'), 'PI_REMOTE_LOCAL_SECRET_42\n', 'utf8');
  t.after(() => rm(localRoot, { recursive: true, force: true }));

  // Fake SSH wrapper runs the peer command with the remote Pi's agentDir & stateDir isolated from local Pi.
  const sshBin = path.join(bin, 'ssh');
  await writeFile(
    sshBin,
    `#!/bin/sh
prev=
for arg do
  if [ "$prev" = "-R" ]; then p=\${arg##*:}; printf 'Allocated port %s for remote forward to 127.0.0.1:%s\\n' "$p" "$p" >&2; fi
  prev=$arg; command=$arg
done
export PI_CODING_AGENT_DIR=${JSON.stringify(remote.agentDir)}
export XDG_STATE_HOME=${JSON.stringify(remote.stateDir)}
exec sh -c "$command"
`,
    'utf8',
  );
  await chmod(sshBin, 0o755);

  const child = spawn('pi', ['-ne', '-e', project, '--no-skills', '--mode', 'rpc'], {
    cwd: localRoot,
    env: {
      ...process.env,
      PATH: bin + ':' + process.env.PATH,
      HOME: localRoot,
      PI_CODING_AGENT_DIR: localAgentDir,
      PI_OFFLINE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const done = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await done;
  });

  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
  });

  const rpcLines = createInterface({ input: child.stdout });
  const writeCmd = (cmd) => child.stdin.write(JSON.stringify(cmd) + '\n');

  writeCmd({ type: 'prompt', message: '/remote-model' });

  let addedModel = false;
  let prompted = false;
  let stateAfterSelect;
  let finalReply = '';

  for await (const line of rpcLines) {
    const frame = JSON.parse(line);
    if (frame.type === 'extension_ui_request') {
      if (frame.method === 'select') {
        if (frame.title.includes('Remote models')) {
          writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'Add connection…' });
        } else if (frame.title.includes('SSH peer')) {
          writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'Enter hostname or SSH alias…' });
        } else if (frame.title.includes('Remote agent')) {
          writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'Pi (pi)' });
        } else if (frame.title.includes('Select model')) {
          const thinkOpt = frame.options.find((o) => o.includes('demo/m-think'));
          assert.ok(thinkOpt, 'Expected demo/m-think in picker: ' + JSON.stringify(frame.options));
          writeCmd({ type: 'extension_ui_response', id: frame.id, value: thinkOpt });
          addedModel = true;
        } else {
          writeCmd({ type: 'extension_ui_response', id: frame.id, cancelled: true });
        }
      } else if (frame.method === 'input') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'remote-pi-host' });
      } else if (frame.method === 'confirm') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      }
    } else if (frame.type === 'response' && frame.command === 'prompt' && addedModel && !prompted) {
      prompted = true;
      writeCmd({ type: 'get_state' });
    } else if (frame.type === 'response' && frame.command === 'get_state') {
      stateAfterSelect = frame.data;
      // Exercise clamped thinking (xhigh -> high) across local tool execution in turn.js.
      writeCmd({ type: 'set_thinking_level', level: 'xhigh' });
    } else if (frame.type === 'response' && frame.command === 'set_thinking_level') {
      writeCmd({ type: 'prompt', message: 'READ_SECRET' });
    } else if (frame.type === 'agent_end' && prompted) {
      const lastAssistant = [...(frame.messages || [])].reverse().find((m) => m.role === 'assistant');
      finalReply = (lastAssistant?.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('');
      break;
    }
  }

  assert.equal(stateAfterSelect?.model?.provider, 'pi', stderr);
  assert.match(stateAfterSelect?.model?.id || '', /^demo\/m-think /, stderr);
  assert.match(finalReply, /PI_REMOTE_LOCAL_SECRET_42/, stderr);
});

test('pi peer enforces bridge HTTP security, cancels extension UI dialogs, handles cancel_tool, invalid model/thinking, and mid-turn crash', posix, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-peer-sec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mockPi = path.join(dir, 'mock-pi');
  const logFile = path.join(dir, 'mock-pi.log');

  await writeFile(
    mockPi,
    `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const argv = process.argv.slice(2);
const mode = process.env.MOCK_PI_MODE || 'normal';
const extIdx = argv.indexOf('-e');
const bridgeDir = extIdx >= 0 ? path.dirname(argv[extIdx + 1]) : null;
const config = bridgeDir ? JSON.parse(fs.readFileSync(path.join(bridgeDir, 'pi-bridge-auth.json'), 'utf8')) : null;
const log = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

function rawReq(url, method, headers, bodyChunks) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (err) => resolve({ status: 0, error: err.code || err.message }));
    for (const chunk of bodyChunks) req.write(chunk);
    req.end();
  });
}

let uiCancelled = false;
const dec = new StringDecoder('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += dec.write(chunk);
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).replace(/\\r$/, '');
    buf = buf.slice(nl + 1);
    if (!line) continue;
    handle(JSON.parse(line)).catch((e) => {
      process.stderr.write(e.stack + '\\n');
      process.exit(1);
    });
  }
});

async function handle(cmd) {
  if (cmd.type === 'extension_ui_response') {
    if (cmd.id === 'ui-1' && cmd.cancelled === true) uiCancelled = true;
    return;
  }
  if (cmd.type === 'get_state') {
    send({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'mock-sess-1', thinkingLevel: 'medium' } });
    return;
  }
  if (cmd.type === 'get_available_models') {
    send({
      id: cmd.id,
      type: 'response',
      command: 'get_available_models',
      success: true,
      data: {
        models: [
          { provider: 'demo', id: 'm1', name: 'M1', reasoning: true, input: ['text'], contextWindow: 64000, maxTokens: 4096 },
        ],
      },
    });
    return;
  }
  if (cmd.type === 'set_auto_compaction' || cmd.type === 'set_model' || cmd.type === 'set_thinking_level' || cmd.type === 'abort') {
    send({ id: cmd.id, type: 'response', command: cmd.type, success: true, data: {} });
    return;
  }
  if (cmd.type === 'get_available_thinking_levels') {
    send({ id: cmd.id, type: 'response', command: 'get_available_thinking_levels', success: true, data: { levels: ['off', 'low', 'medium', 'high'] } });
    return;
  }
  if (cmd.type === 'prompt') {
    if (mode === 'crash-mid-turn') {
      send({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
      process.exit(1);
      return;
    }
    // Check bridge GET /config and POST /tool-call security (401/403/404/413).
    const badCfgAuth = await rawReq(config.configUrl, 'GET', { authorization: 'Bearer wrong' }, []);
    const okCfg = await rawReq(config.configUrl, 'GET', { authorization: 'Bearer ' + config.token }, []);
    const badPath = await rawReq(config.bridgeUrl.replace('/tool-call', '/other'), 'POST', { authorization: 'Bearer ' + config.token }, ['{}']);
    const badAuth = await rawReq(config.bridgeUrl, 'POST', { authorization: 'Bearer wrong' }, ['{}']);
    const badTool = await rawReq(config.bridgeUrl, 'POST', { authorization: 'Bearer ' + config.token }, [JSON.stringify({ name: 'undeclared', args: {} })]);
    const bigChunk = Buffer.alloc(9 * 1024 * 1024, 'a');
    const oversized = await rawReq(config.bridgeUrl, 'POST', { authorization: 'Bearer ' + config.token }, [bigChunk, bigChunk]);
    // Emit a dialog extension_ui_request; peer must auto-cancel it.
    send({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Allow?', message: 'No' });
    await new Promise((r) => setTimeout(r, 40));

    send({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });

    // Start a real tool call and abort the HTTP socket mid-flight -> peer must emit cancel_tool.
    const ac = new AbortController();
    const abortReq = http.request(
      config.bridgeUrl,
      { method: 'POST', agent: false, signal: ac.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.token } },
      () => {},
    );
    abortReq.on('error', () => {});
    abortReq.end(JSON.stringify({ toolCallId: 'tc-abort', name: 'read', args: { path: 'a.txt' } }));
    await new Promise((r) => setTimeout(r, 60));
    ac.abort();
    await new Promise((r) => setTimeout(r, 40));

    log({ badCfgAuth: badCfgAuth.status, okCfg: okCfg.status, okCfgTools: JSON.parse(okCfg.body).tools?.length, badPath: badPath.status, badAuth: badAuth.status, badTool: badTool.status, oversized: oversized.status, uiCancelled });

    send({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'SEC_OK' }], stopReason: 'stop', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 } },
    });
    send({ type: 'agent_settled', aborted: false });
  }
}
`,
    { mode: 0o755 },
  );

  // 1. Bridge 401/403/404/413, UI dialog auto-cancel, aborted bridge -> cancel_tool + admit_tool=false
  {
    const peer = await startPiPeer(t, { XDG_STATE_HOME: path.join(dir, 'state') });
    const profile = { driver: 'pi', host: 'sec-box', command: mockPi, args: [] };
    peer.send({
      type: 'open',
      profile,
      tools: [{ name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } }],
    });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'demo/m1', prompt: [{ type: 'text', text: 'audit' }] });
    let toolId;
    let sawCancel = false;
    let text = '';
    for (;;) {
      const f = await peer.next();
      if (f.type === 'tool') toolId = f.id;
      if (f.type === 'cancel_tool' && f.id === toolId) {
        sawCancel = true;
        peer.send({ type: 'admit_tool', id: toolId });
        assert.deepEqual(await peer.next(), { type: 'tool_admission', id: toolId, allowed: false });
      }
      if (f.type === 'text') text += f.text;
      if (f.type === 'done') break;
    }
    assert.equal(sawCancel, true);
    assert.equal(text, 'SEC_OK');
    const logText = (await import('node:fs')).readFileSync(logFile, 'utf8').trim();
    const record = JSON.parse(logText.split('\n').at(-1));
    assert.equal(record.badCfgAuth, 401);
    assert.equal(record.okCfg, 200);
    assert.equal(record.okCfgTools, 1);
    assert.equal(record.badPath, 404);
    assert.equal(record.badAuth, 401);
    assert.equal(record.badTool, 403);
    assert.ok(record.oversized === 413 || record.oversized === 0, 'Expected 413 or reset on oversized body: ' + record.oversized);
    assert.equal(record.uiCancelled, true);
  }

  // 2. Removed model & invalid thinking level errors
  for (const badPrompt of [
    { model: 'demo/missing', prompt: [{ type: 'text', text: 'x' }], pattern: /Model no longer available/ },
    { model: 'demo/m1', thinking: 'bogus', prompt: [{ type: 'text', text: 'x' }], pattern: /Thinking level "bogus" is unavailable/ },
  ]) {
    const peer = await startPiPeer(t, { XDG_STATE_HOME: path.join(dir, 'state') });
    const profile = { driver: 'pi', host: 'sec-box', command: mockPi, args: [] };
    peer.send({ type: 'open', profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: badPrompt.model, thinking: badPrompt.thinking, prompt: badPrompt.prompt });
    const err = await peer.next();
    assert.equal(err.type, 'error');
    assert.match(err.message, badPrompt.pattern);
  }

  // 3. Mid-turn crash exits cleanly with error frame and zero UnhandledPromiseRejection
  {
    const peer = await startPiPeer(t, { XDG_STATE_HOME: path.join(dir, 'state'), MOCK_PI_MODE: 'crash-mid-turn' });
    const profile = { driver: 'pi', host: 'sec-box', command: mockPi, args: [] };
    peer.send({ type: 'open', profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'demo/m1', prompt: [{ type: 'text', text: 'crash' }] });
    let err;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'error') {
        err = f;
        break;
      }
    }
    await peer.done;
    assert.match(err.message, /Agent exited/);
    assert.equal(peer.stderr().includes('UnhandledPromiseRejection'), false, peer.stderr());
  }
});
