import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loginRemote } from '../lib/connection.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const peerScript = fileURLToPath(new URL('../lib/peer.cjs', import.meta.url));
const posix = { skip: process.platform === 'win32' };

// Mock codex app-server v2 script supporting discovery, dynamicTools, parallel calls,
// steering, thread/fork, model/rerouted, approval lockdown, and chatgptDeviceCode login.
const mockCodexServer = `
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const logFile = process.env.MOCK_CODEX_LOG;
const authStateFile = process.env.MOCK_CODEX_AUTH_FILE;
const mode = process.env.MOCK_CODEX_MODE || 'normal';
let turnSeq = 0;
let threadSeq = 0;
let reqId = 1000;
let activeTurn = null;
let threadTools = [];
let pendingToolCalls = new Map();
let approvalDecisions = [];
let totalTokens = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
}
function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
}
function isSignedIn() {
  if (!authStateFile) return true;
  return fs.existsSync(authStateFile);
}

log({ event: 'argv', argv: process.argv.slice(2) });

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === undefined && m.id !== undefined) {
    if (pendingToolCalls.has(m.id)) {
      const entry = pendingToolCalls.get(m.id);
      pendingToolCalls.delete(m.id);
      entry.resolve(m.result);
    } else {
      approvalDecisions.push({ id: m.id, result: m.result, error: m.error });
      log({ event: 'server_request_reply', id: m.id, result: m.result, error: m.error });
    }
    return;
  }
  log({ event: 'rpc', method: m.method, params: m.params });

  if (m.method === 'initialize') {
    assertExperimental(m);
    send({ id: m.id, result: { userAgent: 'mock-codex/0.175.0', platformOs: 'linux' } });
    return;
  }
  if (m.method === 'initialized') return;

  if (m.method === 'account/read') {
    if (mode === 'expired-token' && !isSignedIn()) {
      send({
        id: m.id,
        error: { code: -32603, message: 'Your access token could not be refreshed. Please log out and sign in again.' },
      });
      return;
    }
    send({
      id: m.id,
      result: isSignedIn()
        ? { account: { type: 'chatgpt', email: 'dev@example.com', planType: 'pro' }, requiresOpenaiAuth: true }
        : { account: null, requiresOpenaiAuth: true },
    });
    return;
  }

  if (m.method === 'config/read') {
    send({
      id: m.id,
      result: {
        config: {
          mcp_servers: {
            remote_only_mcp: { command: '/bin/false' },
          },
        },
      },
    });
    return;
  }

  if (m.method === 'account/login/start') {
    const loginId = 'login-' + Date.now();
    if (mode === 'login-instant') {
      if (authStateFile) fs.writeFileSync(authStateFile, 'signed-in');
      const startReply = JSON.stringify({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          type: 'chatgptDeviceCode',
          loginId,
          verificationUrl: 'https://auth.openai.com/codex/device',
          userCode: 'INST-9999',
        },
      });
      const completeNote = JSON.stringify({
        jsonrpc: '2.0',
        method: 'account/login/completed',
        params: { loginId, success: true, error: null, onboardingEntrypoint: null },
      });
      process.stdout.write(startReply + '\\n' + completeNote + '\\n');
      return;
    }
    send({
      id: m.id,
      result: {
        type: 'chatgptDeviceCode',
        loginId,
        verificationUrl: 'https://auth.openai.com/codex/device',
        userCode: 'ABCD-1234',
      },
    });
    if (mode === 'login-hang') return;
    setTimeout(() => {
      if (authStateFile) fs.writeFileSync(authStateFile, 'signed-in');
      send({
        method: 'account/login/completed',
        params: { loginId, success: true, error: null, onboardingEntrypoint: null },
      });
    }, 60);
    return;
  }

  if (m.method === 'model/list') {
    if (!m.params?.cursor) {
      send({
        id: m.id,
        result: {
          data: [
            {
              id: 'gpt-5-codex',
              model: 'gpt-5-codex',
              displayName: 'GPT-5 Codex',
              hidden: false,
              isDefault: true,
              inputModalities: ['text', 'image'],
              defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Low' },
                { reasoningEffort: 'medium', description: 'Medium' },
                { reasoningEffort: 'high', description: 'High' },
              ],
            },
          ],
          nextCursor: 'page-2',
        },
      });
    } else {
      send({
        id: m.id,
        result: {
          data: [
            {
              id: 'gpt-5-mini-codex',
              model: 'gpt-5-mini-codex',
              displayName: 'GPT-5 Mini Codex',
              hidden: false,
              isDefault: false,
              inputModalities: ['text'],
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Low' },
                { reasoningEffort: 'high', description: 'High' },
              ],
            },
          ],
          nextCursor: null,
        },
      });
    }
    return;
  }

  if (m.method === 'thread/start') {
    const id = 'thr-' + (++threadSeq);
    threadTools = m.params?.dynamicTools || [];
    send({
      id: m.id,
      result: {
        thread: { id, ephemeral: false, turns: [] },
        model: m.params?.model || 'gpt-5-codex',
        cwd: m.params?.cwd,
        approvalPolicy: m.params?.approvalPolicy,
        sandbox: { type: 'readOnly', networkAccess: false },
      },
    });
    return;
  }

  if (m.method === 'thread/fork') {
    if (mode === 'fork-fail') {
      send({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id' } });
      return;
    }
    const id = 'thr-fork-' + (++threadSeq);
    if (mode === 'fork-early-usage') {
      // Write fork reply + opening usage update in a single stdout chunk to test wire-order handling.
      totalTokens = { inputTokens: 1000, cachedInputTokens: 200, cacheWriteInputTokens: 0, outputTokens: 250, reasoningOutputTokens: 50, totalTokens: 1250 };
      const reply = JSON.stringify({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          thread: { id, forkedFromId: m.params.threadId, ephemeral: false, turns: [] },
          model: 'gpt-5-codex',
          cwd: m.params?.cwd,
        },
      });
      const usageNote = JSON.stringify({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: id,
          turnId: 'turn-prev',
          tokenUsage: {
            modelContextWindow: 258400,
            total: { ...totalTokens },
            last: { ...totalTokens },
          },
        },
      });
      process.stdout.write(reply + '\\n' + usageNote + '\\n');
      return;
    }
    send({
      id: m.id,
      result: {
        thread: { id, forkedFromId: m.params.threadId, ephemeral: false, turns: [] },
        model: 'gpt-5-codex',
        cwd: m.params?.cwd,
      },
    });
    return;
  }

  if (m.method === 'turn/steer') {
    if (!activeTurn || m.params?.expectedTurnId !== activeTurn.turnId) {
      send({ id: m.id, error: { code: -32600, message: 'turn mismatch' } });
      return;
    }
    activeTurn.steered.push(m.params.input);
    send({ id: m.id, result: { turnId: activeTurn.turnId } });
    return;
  }

  if (m.method === 'turn/interrupt') {
    if (activeTurn && m.params?.turnId === activeTurn.turnId) {
      activeTurn.interrupted = true;
    }
    send({ id: m.id, result: {} });
    return;
  }

  if (m.method === 'turn/start') {
    if (mode === 'crash-on-turn-start') {
      process.exit(1);
      return;
    }
    const turnId = 'turn-' + (++turnSeq);
    const threadId = m.params.threadId;
    const text = (m.params.input || []).filter((i) => i.type === 'text').map((i) => i.text).join('\\n');
    const images = (m.params.input || []).filter((i) => i.type === 'image');
    activeTurn = { threadId, turnId, steered: [], interrupted: false };
    send({ id: m.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });

    (async () => {
      if (mode === 'reroute') {
        send({
          method: 'model/rerouted',
          params: { threadId, turnId, fromModel: m.params.model, toModel: 'gpt-other', reason: 'highRiskCyberActivity' },
        });
        return;
      }
      if (mode === 'unauthorized') {
        send({
          method: 'turn/completed',
          params: {
            threadId,
            turn: {
              id: turnId,
              status: 'failed',
              items: [],
              error: { message: 'Token expired.', codexErrorInfo: 'unauthorized', additionalDetails: null },
            },
          },
        });
        activeTurn = null;
        return;
      }
      if (mode === 'interrupted') {
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'interrupted', items: [], error: null } },
        });
        activeTurn = null;
        return;
      }
      if (mode === 'lockdown') {
        // Attempt every forbidden server request; peer must decline/deny all of them.
        const forbidden = [
          { method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'cmd-1' } },
          { method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: 'fc-1' } },
          { method: 'execCommandApproval', params: { callId: 'c1', command: ['rm', '-rf', '/'] } },
          { method: 'applyPatchApproval', params: { callId: 'c2', fileChanges: {} } },
          { method: 'item/permissions/requestApproval', params: { threadId, turnId, itemId: 'p1', permissions: {} } },
          { method: 'mcpServer/elicitation/request', params: { threadId, serverName: 'bad', mode: 'form' } },
          { method: 'item/tool/call', params: { threadId, turnId, callId: 'bad-tool', namespace: null, tool: 'not_allowed', arguments: {} } },
          { method: 'item/tool/call', params: { threadId, turnId: 'stale-turn', callId: 'bad-turn', namespace: null, tool: 'read', arguments: {} } },
          { method: 'item/tool/call', params: { threadId, turnId, callId: 'bad-ns', namespace: 'remote_ns', tool: 'read', arguments: {} } },
        ];
        for (const req of forbidden) {
          send({ id: ++reqId, method: req.method, params: req.params });
        }
        const deadline = Date.now() + 5000;
        while (approvalDecisions.length < forbidden.length && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-lock', delta: 'locked:' + approvalDecisions.length } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [], error: null } } });
        activeTurn = null;
        return;
      }

      // Emit stale notifications from an older turnId — peer must ignore all of them.
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'stale-turn', itemId: 'old-msg', delta: 'STALE_TEXT' } });
      send({ method: 'error', params: { threadId, turnId: 'stale-turn', willRetry: false, error: { message: 'STALE_ERR', codexErrorInfo: 'other', additionalDetails: null } } });
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId: 'stale-turn',
          tokenUsage: {
            modelContextWindow: 1234,
            total: { inputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: 2 },
            last: { inputTokens: 99999, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 99999, reasoningOutputTokens: 0, totalTokens: 199998 },
          },
        },
      });
      // Emit reasoning summary + plan update + dynamic tool call(s) + usage update + answer
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'rs-1', summaryIndex: 0, delta: 'Step one.' } });
      send({ method: 'item/reasoning/summaryPartAdded', params: { threadId, turnId, itemId: 'rs-1', summaryIndex: 1 } });
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'rs-1', summaryIndex: 1, delta: 'Step two.' } });
      send({ method: 'turn/plan/updated', params: { threadId, turnId, explanation: null, plan: [{ step: 'Inspect workspace', status: 'inProgress' }] } });

      let replyText = 'effort=' + (m.params.effort || 'none') + ';images=' + images.length;
      if (text.includes('READ_SECRET') && threadTools.some((t) => t.name === 'read')) {
        const callRpcId = ++reqId;
        const resultPromise = new Promise((resolve) => pendingToolCalls.set(callRpcId, { resolve }));
        send({
          id: callRpcId,
          method: 'item/tool/call',
          params: { threadId, turnId, callId: 'call-read', namespace: null, tool: 'read', arguments: { path: 'secret.txt' } },
        });
        const toolRes = await resultPromise;
        const toolText = (toolRes.contentItems || []).filter((c) => c.type === 'inputText').map((c) => c.text).join('');
        replyText = 'FILE:' + toolText.trim() + ';effort=' + m.params.effort;
      } else if (text.includes('PARALLEL_TOOLS')) {
        const id1 = ++reqId;
        const id2 = ++reqId;
        const p1 = new Promise((resolve) => pendingToolCalls.set(id1, { resolve }));
        const p2 = new Promise((resolve) => pendingToolCalls.set(id2, { resolve }));
        send({ id: id1, method: 'item/tool/call', params: { threadId, turnId, callId: 'c1', namespace: null, tool: 'tool_a', arguments: { k: 1 } } });
        send({ id: id2, method: 'item/tool/call', params: { threadId, turnId, callId: 'c2', namespace: null, tool: 'tool_b', arguments: { k: 2 } } });
        const [r1, r2] = await Promise.all([p1, p2]);
        log({ event: 'parallel_results', r1, r2, steered: activeTurn.steered });
        replyText = 'PAR:' + r1.success + ':' + r2.success + ':steered=' + activeTurn.steered.length;
      }

      totalTokens.inputTokens += 300;
      totalTokens.cachedInputTokens += 50;
      totalTokens.outputTokens += 80;
      totalTokens.reasoningOutputTokens += 20;
      totalTokens.totalTokens += 380;
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            modelContextWindow: 258400,
            total: { ...totalTokens },
            last: { inputTokens: 300, cachedInputTokens: 50, cacheWriteInputTokens: 0, outputTokens: 80, reasoningOutputTokens: 20, totalTokens: 380 },
          },
        },
      });
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-' + turnSeq, delta: replyText } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [], error: null } } });
      activeTurn = null;
    })();
    return;
  }

  send({ id: m.id, error: { code: -32601, message: 'Unknown method: ' + m.method } });
});

function assertExperimental(m) {
  if (m.params?.capabilities?.experimentalApi !== true) {
    throw new Error('Expected experimentalApi: true');
  }
}
`;

async function startCodexPeer(t, extraEnv = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-codex-peer-'));
  const logFile = path.join(dir, 'codex.log');
  const scriptPath = path.join(dir, 'mock-codex.cjs');
  await writeFile(scriptPath, mockCodexServer, 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const env = { ...process.env, MOCK_CODEX_LOG: logFile, ...extraEnv };
  const child = spawn(process.execPath, [peerScript], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'close');
  const timeout = setTimeout(() => child.kill(), 15_000);
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c;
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

  // Wrapper executable invoking node mock-codex.cjs
  const wrapper = path.join(dir, 'codex-bin');
  await writeFile(wrapper, '#!/bin/sh\nexec "' + process.execPath + '" "' + scriptPath + '" "$@"\n', 'utf8');
  await chmod(wrapper, 0o755);

  const profile = { host: 'codex-box', driver: 'codex', command: wrapper, args: [] };
  const readLog = async () => {
    try {
      const raw = await readFile(logFile, 'utf8');
      return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  return { dir, profile, next, send, done, readLog, stderr: () => stderr };
}

test('codex peer handles model pagination, parallel dynamicTools, steering, workspaceInstructions, and usage deltas', posix, async (t) => {
  const peer = await startCodexPeer(t);
  peer.send({
    type: 'open',
    profile: peer.profile,
    system: 'Custom Pi system prompt.',
    tools: [
      { name: 'tool_a', description: 'Tool A', inputSchema: { type: 'object', properties: {} } },
      { name: 'tool_b', description: 'Tool B', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  const ready = await peer.next();
  assert.equal(ready.type, 'ready');
  assert.equal(ready.models.length, 2);
  assert.equal(ready.models[0].id, 'gpt-5-codex');
  assert.equal(ready.models[0].image, true);
  assert.deepEqual(ready.models[0].thinking.options.map((o) => o.value), ['low', 'medium', 'high']);
  assert.equal(ready.models[1].id, 'gpt-5-mini-codex');
  assert.equal(ready.systemApplied, true);
  assert.equal(ready.supportsSteering, true);
  assert.ok(ready.forkSource);

  // Prompt with parallel tools + steering + image tool result + workspaceInstructions
  peer.send({
    type: 'prompt',
    model: 'gpt-5-codex',
    thinking: 'high',
    prompt: [{ type: 'text', text: 'PARALLEL_TOOLS' }],
  });
  const frames = [];
  const toolCalls = [];
  while (toolCalls.length < 2) {
    const f = await peer.next();
    frames.push(f);
    if (f.type === 'tool') toolCalls.push(f);
  }
  assert.ok(frames.some((f) => f.type === 'thinking_level' && f.value === 'high'));
  assert.ok(frames.some((f) => f.type === 'thinking' && f.text === 'Step one.'));
  assert.ok(frames.some((f) => f.type === 'thinking' && f.text === '\n\n'));
  assert.ok(frames.some((f) => f.type === 'thinking' && f.text === 'Step two.'));
  assert.ok(frames.some((f) => f.type === 'plan' && f.entries[0].status === 'in_progress'));

  // Admit and steer while both tools are in flight.
  peer.send({ type: 'admit_tool', id: toolCalls[0].id });
  const adm = await peer.next();
  assert.deepEqual(adm, { type: 'tool_admission', id: toolCalls[0].id, allowed: true });

  peer.send({
    type: 'steer',
    id: toolCalls[0].id,
    ids: toolCalls.map((c) => c.id),
    prompt: [{ type: 'text', text: 'Focus on tests.' }],
  });
  const steerAck = await peer.next();
  assert.deepEqual(steerAck, { type: 'steer_ack', id: toolCalls[0].id, injected: true });

  peer.send({
    type: 'result',
    id: toolCalls[0].id,
    result: {
      isError: false,
      content: [
        { type: 'text', text: 'res-a' },
        { type: 'image', mimeType: 'image/png', data: 'QUJD' },
      ],
      workspaceInstructions: 'New workspace rules.',
    },
  });
  peer.send({
    type: 'result',
    id: toolCalls[1].id,
    result: { isError: false, content: [{ type: 'text', text: 'res-b' }] },
  });

  let doneFrame;
  let answer = '';
  for (;;) {
    const f = await peer.next();
    if (f.type === 'text') answer += f.text;
    if (f.type === 'done') {
      doneFrame = f;
      break;
    }
  }
  assert.equal(answer, 'PAR:true:true:steered=1');
  assert.equal(doneFrame.reason, 'end_turn');
  assert.equal(doneFrame.contextWindow, 258400);
  assert.deepEqual(doneFrame.usage, {
    inputTokens: 300,
    cachedReadTokens: 50,
    cachedWriteTokens: 0,
    outputTokens: 80,
    thoughtTokens: 20,
    totalTokens: 380,
  });

  // Verify tool lockdown flags & image contentItem & workspaceInstructions on server log.
  const entries = await peer.readLog();
  const argv = entries.find((e) => e.event === 'argv').argv;
  assert.equal(argv[0], 'app-server');
  assert.ok(argv.includes('features.shell_tool=false'));
  assert.ok(argv.includes('web_search="disabled"'));
  assert.ok(argv.includes('approvals_reviewer="user"'));
  const threadStartRpc = entries.find((e) => e.event === 'rpc' && e.method === 'thread/start');
  assert.equal(threadStartRpc.params.approvalsReviewer, 'user');
  assert.deepEqual(threadStartRpc.params.config, { mcp_servers: { remote_only_mcp: { enabled: false } } });
  const turnStartRpc = entries.find((e) => e.event === 'rpc' && e.method === 'turn/start');
  assert.equal(turnStartRpc.params.approvalsReviewer, 'user');
  const par = entries.find((e) => e.event === 'parallel_results');
  assert.deepEqual(par.r1.contentItems, [
    { type: 'inputText', text: 'res-a' },
    { type: 'inputImage', imageUrl: 'data:image/png;base64,QUJD' },
    {
      type: 'inputText',
      text: 'Updated instructions from the Pi workspace (replace the previous instructions):\nNew workspace rules.',
    },
  ]);

  // Second turn on the same thread computes exact per-turn usage delta (not cumulative double count).
  peer.send({
    type: 'prompt',
    model: 'gpt-5-codex',
    prompt: [{ type: 'text', text: 'Second turn' }],
  });
  let secondDone;
  for (;;) {
    const f = await peer.next();
    if (f.type === 'done') {
      secondDone = f;
      break;
    }
  }
  assert.deepEqual(secondDone.usage, {
    inputTokens: 300,
    cachedReadTokens: 50,
    cachedWriteTokens: 0,
    outputTokens: 80,
    thoughtTokens: 20,
    totalTokens: 380,
  });
});

test('codex peer declines all remote approval/elicitation requests and rejects unauthorized dynamic tools', posix, async (t) => {
  const peer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'lockdown' });
  peer.send({
    type: 'open',
    profile: peer.profile,
    tools: [{ name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } }],
  });
  assert.equal((await peer.next()).type, 'ready');
  peer.send({ type: 'prompt', model: 'gpt-5-codex', prompt: [{ type: 'text', text: 'try' }] });
  let text = '';
  for (;;) {
    const f = await peer.next();
    if (f.type === 'text') text += f.text;
    if (f.type === 'done') break;
  }
  assert.equal(text, 'locked:9');
  const replies = (await peer.readLog()).filter((e) => e.event === 'server_request_reply');
  assert.equal(replies.length, 9);
  assert.deepEqual(replies[0].result, { decision: 'decline' });
  assert.deepEqual(replies[1].result, { decision: 'decline' });
  assert.ok(replies[2].result.decision.denied);
  assert.ok(replies[3].result.decision.denied);
  assert.deepEqual(replies[4].result, { permissions: {}, scope: 'turn' });
  assert.equal(replies[5].result.action, 'decline');
  assert.equal(replies[6].result.success, false);
  assert.equal(replies[7].result.success, false);
  assert.equal(replies[8].result.success, false);
});

test('codex peer detects model/rerouted mismatch, unauthorized errors, interrupted turns, and fork fallback', posix, async (t) => {
  // 1. model/rerouted
  {
    const peer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'reroute' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'gpt-5-codex', prompt: [{ type: 'text', text: 'hi' }] });
    let err;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'error') {
        err = f;
        break;
      }
    }
    assert.match(err.message, /rerouted to "gpt-other"/);
  }
  // 2. unauthorized turn failure -> AUTH_REQUIRED
  {
    const peer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'unauthorized' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'gpt-5-codex', prompt: [{ type: 'text', text: 'hi' }] });
    let err;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'error') {
        err = f;
        break;
      }
    }
    assert.equal(err.code, 'AUTH_REQUIRED');
  }
  // 3. interrupted turn -> reason: cancelled
  {
    const peer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'interrupted' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'gpt-5-codex', prompt: [{ type: 'text', text: 'hi' }] });
    let doneFrame;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'done') {
        doneFrame = f;
        break;
      }
    }
    assert.equal(doneFrame.reason, 'cancelled');
  }
  // 4. thread/fork succeeds when available, falls back to thread/start on error
  {
    const peer = await startCodexPeer(t);
    peer.send({ type: 'open', profile: peer.profile, tools: [], forkFrom: 'thr-parent' });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forked, true);
    assert.notEqual(ready.forkSource, 'thr-parent');
  }
  {
    const peer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'fork-fail' });
    peer.send({ type: 'open', profile: peer.profile, tools: [], forkFrom: 'thr-missing' });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forked, false);
    assert.ok(ready.forkSource);
  }
});

test('Pi /remote-model adds Codex peer, runs device-code login on AUTH_REQUIRED, selects model, and executes local read tool', posix, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-codex-e2e-'));
  const bin = path.join(root, 'bin');
  const agentDir = path.join(root, 'agent');
  const authFile = path.join(root, 'codex-signed-in');
  const mockScript = path.join(root, 'mock-codex.cjs');
  await mkdir(bin, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(root, 'secret.txt'), 'CODEX_LOCAL_WORKSPACE_SECRET_42\n', 'utf8');
  await writeFile(mockScript, mockCodexServer, 'utf8');

  // Fake codex executable on PATH.
  const codexBin = path.join(bin, 'codex');
  await writeFile(codexBin, '#!/bin/sh\nexec "' + process.execPath + '" "' + mockScript + '" "$@"\n', 'utf8');
  await chmod(codexBin, 0o755);

  // Fake ssh executable executing the remote node command locally.
  const sshBin = path.join(bin, 'ssh');
  await writeFile(
    sshBin,
    '#!/bin/sh\nfor arg do command=$arg; done\nexec sh -c "$command"\n',
    'utf8',
  );
  await chmod(sshBin, 0o755);

  t.after(() => rm(root, { recursive: true, force: true }));

  const env = {
    ...process.env,
    PATH: bin + ':' + process.env.PATH,
    HOME: root,
    PI_CODING_AGENT_DIR: agentDir,
    MOCK_CODEX_AUTH_FILE: authFile,
  };

  const child = spawn('pi', ['-ne', '-e', project, '--no-skills', '--mode', 'rpc'], {
    cwd: root,
    env,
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

  const notifications = [];
  const rpcLines = createInterface({ input: child.stdout });
  const writeCmd = (cmd) => child.stdin.write(JSON.stringify(cmd) + '\n');

  let addedModel = false;
  let prompted = false;
  let finalReply = '';
  let stateAfterSelect;

  writeCmd({ type: 'prompt', message: '/remote-model' });

  for await (const line of rpcLines) {
    const frame = JSON.parse(line);
    if (frame.type === 'extension_ui_request') {
      if (frame.method === 'notify') {
        notifications.push(frame.message);
        continue;
      }
      if (frame.method === 'setStatus') continue;
      if (frame.method === 'select' && frame.title === 'Remote models') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'Add connection…' });
      } else if (frame.method === 'input' && frame.title === 'SSH destination') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'codex-host' });
      } else if (frame.method === 'select' && frame.title === 'Remote agent') {
        assert.ok(frame.options.includes('Codex (codex)'));
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'Codex (codex)' });
      } else if (frame.method === 'confirm' && frame.title === 'Sign in to Codex?') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      } else if (frame.method === 'select' && frame.title?.startsWith('Select model')) {
        const opt = frame.options.find((o) => o.includes('GPT-5 Codex'));
        assert.ok(opt, 'Expected GPT-5 Codex in model picker: ' + JSON.stringify(frame.options));
        addedModel = true;
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: opt });
      }
    } else if (frame.type === 'response' && frame.command === 'prompt' && addedModel && !prompted) {
      prompted = true;
      writeCmd({ type: 'get_state' });
    } else if (frame.type === 'agent_end' && prompted) {
      const lastAssistant = [...(frame.messages || [])].reverse().find((m) => m.role === 'assistant');
      finalReply = (lastAssistant?.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('');
      break;
    } else if (frame.type === 'response' && frame.command === 'get_state') {
      stateAfterSelect = frame.data;
      writeCmd({ type: 'prompt', message: 'READ_SECRET' });
    }
  }

  assert.ok(
    notifications.some((n) => n.includes('ABCD-1234') && n.includes('https://auth.openai.com/codex/device')),
    'Expected device code notification: ' + JSON.stringify(notifications),
  );
  assert.equal(stateAfterSelect?.model?.provider, 'codex', stderr);
  assert.match(stateAfterSelect?.model?.id || '', /^gpt-5-codex /, stderr);
  assert.match(finalReply, /FILE:CODEX_LOCAL_WORKSPACE_SECRET_42/, stderr);
});

test('codex peer handles crash during turn/start cleanly, expired-token re-auth, and fork early usage totals', posix, async (t) => {
  // 1. Child exiting during turn/start must not cause UnhandledPromiseRejection.
  {
    const peer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'crash-on-turn-start' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'gpt-5-codex', prompt: [{ type: 'text', text: 'boom' }] });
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

  // 2. Expired token (-32603) on account/read maps to AUTH_REQUIRED in open(), and login() still starts device-code login.
  {
    const authFile = path.join(await mkdtemp(path.join(tmpdir(), 'pi-codex-reauth-')), 'auth');
    t.after(() => rm(path.dirname(authFile), { recursive: true, force: true }));
    const openPeer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'expired-token', MOCK_CODEX_AUTH_FILE: authFile });
    openPeer.send({ type: 'open', profile: openPeer.profile, tools: [] });
    const err = await openPeer.next();
    assert.equal(err.type, 'error');
    assert.equal(err.code, 'AUTH_REQUIRED');

    const loginPeer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'expired-token', MOCK_CODEX_AUTH_FILE: authFile });
    loginPeer.send({ type: 'open', profile: loginPeer.profile, login: true });
    const codeFrame = await loginPeer.next();
    assert.equal(codeFrame.type, 'login_device_code');
    assert.equal(codeFrame.code, 'ABCD-1234');
    const doneFrame = await loginPeer.next();
    assert.equal(doneFrame.type, 'login_done');

    // Explicit re-auth when already signed in still runs device-code login (not a silent no-op).
    const reauthPeer = await startCodexPeer(t, { MOCK_CODEX_AUTH_FILE: authFile });
    reauthPeer.send({ type: 'open', profile: reauthPeer.profile, login: true });
    const reauthCode = await reauthPeer.next();
    assert.equal(reauthCode.type, 'login_device_code');
    assert.equal((await reauthPeer.next()).type, 'login_done');
  }

  // 3. thread/fork opening usage in the same stdout chunk is preserved as startTotal for the fork's first turn.
  {
    const peer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'fork-early-usage' });
    peer.send({ type: 'open', profile: peer.profile, tools: [], forkFrom: 'thr-parent' });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forked, true);
    peer.send({ type: 'prompt', model: 'gpt-5-codex', prompt: [{ type: 'text', text: 'After fork' }] });
    let doneFrame;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'done') {
        doneFrame = f;
        break;
      }
    }
    // Delta from 1250 -> 1630 is 380 totalTokens (300 input, 50 cached, 80 output, 20 thought).
    assert.deepEqual(doneFrame.usage, {
      inputTokens: 300,
      cachedReadTokens: 50,
      cachedWriteTokens: 0,
      outputTokens: 80,
      thoughtTokens: 20,
      totalTokens: 380,
    });
  }
});

test('Pi /remote-model allows cancelling a pending Codex device-code sign-in immediately', posix, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-codex-cancel-'));
  const bin = path.join(root, 'bin');
  const agentDir = path.join(root, 'agent');
  const authFile = path.join(root, 'never-signed-in');
  const mockScript = path.join(root, 'mock-codex.cjs');
  await mkdir(bin, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(mockScript, mockCodexServer, 'utf8');

  const codexBin = path.join(bin, 'codex');
  await writeFile(codexBin, '#!/bin/sh\nexec "' + process.execPath + '" "' + mockScript + '" "$@"\n', 'utf8');
  await chmod(codexBin, 0o755);

  const sshBin = path.join(bin, 'ssh');
  await writeFile(sshBin, '#!/bin/sh\nfor arg do command=$arg; done\nexec sh -c "$command"\n', 'utf8');
  await chmod(sshBin, 0o755);

  t.after(() => rm(root, { recursive: true, force: true }));

  const env = {
    ...process.env,
    PATH: bin + ':' + process.env.PATH,
    HOME: root,
    PI_CODING_AGENT_DIR: agentDir,
    MOCK_CODEX_AUTH_FILE: authFile,
    MOCK_CODEX_MODE: 'login-hang',
  };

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

  const notifications = [];
  const rpcLines = createInterface({ input: child.stdout });
  const writeCmd = (cmd) => child.stdin.write(JSON.stringify(cmd) + '\n');
  let cancelled = false;
  let reopenedAfterCancel = false;

  writeCmd({ type: 'prompt', message: '/remote-model' });

  for await (const line of rpcLines) {
    const frame = JSON.parse(line);
    if (frame.type === 'extension_ui_request') {
      if (frame.method === 'notify') {
        notifications.push(frame.message);
        continue;
      }
      if (frame.method === 'setStatus') continue;
      if (frame.method === 'input' && frame.title === 'SSH destination') {
        if (cancelled) {
          reopenedAfterCancel = true;
          writeCmd({ type: 'extension_ui_response', id: frame.id, value: undefined });
          break;
        }
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'codex-host' });
      } else if (frame.method === 'select' && frame.title === 'Remote agent') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'Codex (codex)' });
      } else if (frame.method === 'confirm' && frame.title === 'Sign in to Codex?') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      } else if (frame.method === 'select' && frame.title?.startsWith('Waiting for sign-in')) {
        cancelled = true;
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'Cancel sign-in' });
      }
    } else if (frame.type === 'response' && frame.command === 'prompt' && cancelled && !reopenedAfterCancel) {
      // Immediately reopen /remote-model to verify the managing lock was released.
      writeCmd({ type: 'prompt', message: '/remote-model' });
    }
  }

  assert.equal(cancelled, true);
  assert.equal(reopenedAfterCancel, true);
  assert.ok(notifications.some((n) => n.includes('Sign-in cancelled.')));
});

test('codex same-chunk login completion succeeds and loginRemote rejects spoofed URLs/codes and wrong auth modes', posix, async (t) => {
  // 1. Same-chunk account/login/start + account/login/completed never drops login_completed.
  {
    const peer = await startCodexPeer(t, { MOCK_CODEX_MODE: 'login-instant' });
    peer.send({ type: 'open', profile: peer.profile, login: true });
    const code = await peer.next();
    assert.deepEqual(code, {
      type: 'login_device_code',
      url: 'https://auth.openai.com/codex/device',
      code: 'INST-9999',
    });
    assert.deepEqual(await peer.next(), { type: 'login_done' });
  }

  // 2. loginRemote rejects spoofed auth URLs (newline/ANSI/array), control-char codes, and mismatched driver auth modes.
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-login-sec-'));
  const bin = path.join(dir, 'bin');
  const frameFile = path.join(dir, 'frame.json');
  await mkdir(bin, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeSsh = path.join(bin, 'ssh');
  await writeFile(
    fakeSsh,
    `#!/bin/sh
exec "${process.execPath}" -e '
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
process.stdout.write("__PI_REMOTE_META__ " + b64("login-host") + " " + b64("/tmp/r") + " " + b64("/tmp/r") + " \\n");
const spec = JSON.parse(fs.readFileSync(${JSON.stringify(frameFile)}, "utf8"));
if (spec.mode === "agy") {
  process.stdout.write(spec.line + "\\n");
  setTimeout(() => process.exit(1), 150);
} else {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: m.id, result: { userAgent: "fake-codex" } }) + "\\n");
    } else if (m.method === "account/read") {
      process.stdout.write(JSON.stringify({ id: m.id, result: { account: null, requiresOpenaiAuth: true } }) + "\\n");
    } else if (m.method === "account/login/start") {
      process.stdout.write(JSON.stringify({ id: m.id, result: spec.result }) + "\\n");
      setTimeout(() => process.exit(0), 150);
    }
  });
}
'
`,
    { mode: 0o755 },
  );

  const origPath = process.env.PATH;
  process.env.PATH = bin + ':' + origPath;
  t.after(() => {
    process.env.PATH = origPath;
  });

  const cases = [
    {
      profile: { host: 'codex-host', driver: 'codex', command: 'codex', args: [] },
      spec: { mode: 'codex', result: { type: 'chatgptDeviceCode', verificationUrl: 'https://auth.openai.com/codex/device\nhttps://evil.example/phish', userCode: 'ABCD-1234', loginId: 'l1' } },
    },
    {
      profile: { host: 'codex-host', driver: 'codex', command: 'codex', args: [] },
      spec: { mode: 'codex', result: { type: 'chatgptDeviceCode', verificationUrl: 'https://evil.example@auth.openai.com/codex/device', userCode: 'ABCD-1234', loginId: 'l1' } },
    },
    {
      profile: { host: 'codex-host', driver: 'codex', command: 'codex', args: [] },
      spec: { mode: 'codex', result: { type: 'chatgptDeviceCode', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD\x1b[2K1234', loginId: 'l1' } },
    },
    {
      profile: { host: 'agy-host', driver: 'agy', command: 'agy', args: [] },
      spec: { mode: 'agy', line: 'https://evil.example@accounts.google.com/o/oauth2/auth' },
    },
  ];
  for (const { profile, spec } of cases) {
    await writeFile(frameFile, JSON.stringify(spec), 'utf8');
    let notified = false;
    await assert.rejects(
      loginRemote(profile, {
        notify: () => {
          notified = true;
        },
        prompt: async () => '',
      }),
      /Expected a (?:Codex device|Google) (?:sign-in|authorization) link|sign-in failed/,
    );
    assert.equal(notified, false);
  }
});
