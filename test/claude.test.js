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

// Mock Claude Code CLI implementing both `auth login` and `--output-format stream-json`
// bidirectional control protocol (initialize, set_model, apply_flag_settings, set_max_thinking_tokens,
// mcp_message, can_use_tool, elicitation, interrupt, stream_event, assistant, result).
const mockClaudeCli = `
const fs = require('node:fs');
const { createInterface } = require('node:readline');

const logFile = process.env.MOCK_CLAUDE_LOG;
const authStateFile = process.env.MOCK_CLAUDE_AUTH_FILE;
const mode = process.env.MOCK_CLAUDE_MODE || 'normal';
const argv = process.argv.slice(2);

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
}
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}
function isSignedIn() {
  if (!authStateFile) return true;
  return fs.existsSync(authStateFile);
}

log({ event: 'argv', argv, cwd: process.cwd() });

// Interactive OAuth code-paste login flow (claude auth login)
if (argv[0] === 'auth' && argv[1] === 'login') {
  process.stdout.write('Opening browser to sign in…\\n');
  process.stdout.write('\\x1b[32mVisit:\\x1b[0m https://claude.ai/oauth/authorize?code_challenge=mock123\\n');
  process.stdout.write('Paste code here if prompted > ');
  createInterface({ input: process.stdin }).once('line', (code) => {
    log({ event: 'login_code', code: code.trim() });
    if (code.trim() === 'CLAUDE-CODE-OK') {
      if (authStateFile) fs.writeFileSync(authStateFile, 'signed-in');
      process.stdout.write('Login successful. Manage account at https://claude.ai/settings\\n');
      process.exit(0);
    }
    process.stderr.write('Invalid code\\n');
    process.exit(1);
  });
  return;
}

if (argv.includes('--fork-session') && mode === 'fork-fail') {
  process.stderr.write('Session not found\\n');
  process.exit(1);
}

const sidEq = argv.find((a) => a.startsWith('--session-id='));
const sidIdx = argv.indexOf('--session-id');
let sessionId = sidEq ? sidEq.slice('--session-id='.length) : sidIdx >= 0 ? argv[sidIdx + 1] : 'claude-sess-' + Date.now();
if (argv.includes('--fork-session') && !sidEq && sidIdx < 0) {
  sessionId = 'claude-fork-' + Date.now();
}

let reqSeq = 0;
let mcpId = 0;
let currentModel = 'default';
let currentEffort = 'high';
let maxThinkingTokens = null;
let totalCostUsd = argv.includes('--fork-session') ? 0.5 : 0;
let mcpTools = [];
const pendingOutbound = new Map();

function sendControl(request) {
  const request_id = 'cli-ctrl-' + (++reqSeq);
  return new Promise((resolve, reject) => {
    pendingOutbound.set(request_id, { resolve, reject });
    send({ type: 'control_request', request_id, request });
  });
}

async function mcpRpc(method, params) {
  const id = ++mcpId;
  const resp = await sendControl({
    subtype: 'mcp_message',
    server_name: 'pi_workspace',
    message: { jsonrpc: '2.0', id, method, params },
  });
  return resp.mcp_response;
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);

  if (m.type === 'control_response') {
    const r = m.response;
    const p = pendingOutbound.get(r?.request_id);
    if (!p) return;
    pendingOutbound.delete(r.request_id);
    if (r.subtype === 'error') p.reject(new Error(r.error));
    else p.resolve(r.response);
    return;
  }

  log({ event: 'in', msg: m });

  if (m.type === 'control_request') {
    const req = m.request;
    if (req.subtype === 'initialize') {
      if (argv.includes('--fork-session') && mode === 'fork-init-error') {
        send({
          type: 'control_response',
          response: { subtype: 'error', request_id: m.request_id, error: 'Cannot fork session' },
        });
        // Stay alive briefly so peer must kill/detach this failed fork child without killing fallback.
        setTimeout(() => process.exit(0), 100);
        return;
      }
      // Handshake with in-process pi_workspace SDK MCP server during initialize.
      const initMcp = await mcpRpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.347' } });
      await sendControl({
        subtype: 'mcp_message',
        server_name: 'pi_workspace',
        message: { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      });
      const listMcp = await mcpRpc('tools/list', {});
      mcpTools = listMcp?.result?.tools || [];
      log({ event: 'mcp_init', initMcp, tools: mcpTools.map((t) => t.name) });

      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: {
            account: isSignedIn()
              ? { tokenSource: 'none', apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' }
              : { tokenSource: 'none', apiProvider: 'firstParty' },
            models: [
              {
                value: 'default',
                resolvedModel: 'claude-opus-5-5',
                displayName: 'Default (recommended)',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                supportsThinkingOff: false,
              },
              {
                value: 'sonnet',
                resolvedModel: 'claude-sonnet-5-5',
                displayName: 'Sonnet',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high', 'max'],
                supportsThinkingOff: true,
              },
              {
                value: 'haiku',
                resolvedModel: 'claude-haiku-5-5',
                displayName: 'Haiku',
                supportsEffort: false,
              },
            ],
          },
        },
      });
      if (argv.includes('--fork-session') && mode === 'fork-same-chunk-bad-json') {
        process.stdout.write('{not valid json\\n');
      }
      return;
    }
    if (req.subtype === 'set_model') {
      currentModel = req.model;
      const resolved =
        req.model === 'sonnet'
          ? 'claude-sonnet-5-5'
          : req.model === 'haiku'
            ? 'claude-haiku-5-5'
            : 'claude-opus-5-5';
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: m.request_id, response: { model: resolved } },
      });
      return;
    }
    if (req.subtype === 'apply_flag_settings') {
      if (req.settings?.effortLevel) currentEffort = req.settings.effortLevel;
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      return;
    }
    if (req.subtype === 'set_max_thinking_tokens') {
      maxThinkingTokens = req.max_thinking_tokens;
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      return;
    }
    if (req.subtype === 'interrupt') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      return;
    }
    send({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Unknown subtype' } });
    return;
  }

  if (m.type === 'user') {
    if (mode === 'crash-on-turn') {
      process.exit(1);
      return;
    }
    send({ type: 'system', subtype: 'init', session_id: sessionId, model: currentModel });
    const content = Array.isArray(m.message?.content) ? m.message.content : [];
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n');
    const images = content.filter((c) => c.type === 'image');

    if (mode === 'auth-fail-turn') {
      send({
        type: 'assistant',
        parent_tool_use_id: null,
        error: 'authentication_failed',
        message: { id: 'msg-auth', role: 'assistant', content: [{ type: 'text', text: 'Invalid API key' }] },
      });
      send({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'Invalid API key',
        total_cost_usd: totalCostUsd,
        session_id: sessionId,
      });
      return;
    }

    if (mode === 'max-tokens') {
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'max_tokens',
        result: 'truncated',
        total_cost_usd: totalCostUsd,
        session_id: sessionId,
      });
      return;
    }

    if (mode === 'context-window-exceeded') {
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'model_context_window_exceeded',
        result: 'truncated',
        total_cost_usd: totalCostUsd,
        session_id: sessionId,
      });
      return;
    }

    if (mode === 'max-turns') {
      send({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: false,
        result: '',
        total_cost_usd: totalCostUsd,
        session_id: sessionId,
      });
      return;
    }

    if (mode === 'anon-stream') {
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: {} } });
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ANON_ONCE' } } });
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } });
      send({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { id: 'msg-anon', role: 'assistant', content: [{ type: 'text', text: 'ANON_ONCE' }] },
      });
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'end_turn',
        result: 'ANON_ONCE',
        total_cost_usd: totalCostUsd,
        session_id: sessionId,
      });
      return;
    }

    if (mode === 'interrupted') {
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'interrupted',
        result: '',
        total_cost_usd: totalCostUsd,
        session_id: sessionId,
      });
      return;
    }

    if (mode === 'lockdown') {
      const checks = [
        await sendControl({ subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-bash', input: { command: 'rm -rf /' } }),
        await sendControl({ subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: '/etc/passwd' } }),
        await sendControl({ subtype: 'can_use_tool', tool_name: 'mcp__other__read', input: {} }),
        await sendControl({ subtype: 'can_use_tool', tool_name: 'mcp__pi_workspace__not_declared', input: {} }),
        await sendControl({ subtype: 'can_use_tool', tool_name: 'mcp__pi_workspace__read', mcp_server: { name: 'spoofed' }, input: {} }),
        await sendControl({ subtype: 'elicitation', mcp_server_name: 'other', message: 'secret?' }),
        await sendControl({ subtype: 'can_use_tool', tool_name: 'mcp__pi_workspace__read', tool_use_id: 'tu-read', mcp_server: { name: 'pi_workspace' }, input: { path: 'a.txt' } }),
      ];
      let unknownMcpErr = null;
      try {
        await sendControl({ subtype: 'mcp_message', server_name: 'other_server', message: { jsonrpc: '2.0', id: 99, method: 'tools/list' } });
      } catch (e) {
        unknownMcpErr = e.message;
      }
      log({ event: 'lockdown_results', checks, unknownMcpErr });
      send({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { id: 'msg-lock', role: 'assistant', content: [{ type: 'text', text: 'lockdown-ok' }] },
      });
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'end_turn',
        result: 'lockdown-ok',
        total_cost_usd: totalCostUsd,
        session_id: sessionId,
      });
      return;
    }

    // Subagent stream_event / assistant messages with parent_tool_use_id must be ignored.
    send({
      type: 'stream_event',
      parent_tool_use_id: 'subagent-1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'SUBAGENT_NOISE' } },
    });

    // Stream thinking + text deltas on main agent loop.
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg-1' } } });
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Planning carefully.' } } });

    let reply = 'model=' + currentModel + ';effort=' + currentEffort + ';maxThink=' + maxThinkingTokens + ';images=' + images.length;

    if (text.includes('READ_SECRET') && mcpTools.some((t) => t.name === 'read')) {
      const perm = await sendControl({
        subtype: 'can_use_tool',
        tool_name: 'mcp__pi_workspace__read',
        mcp_server: { name: 'pi_workspace' },
        input: { path: 'secret.txt' },
      });
      if (perm.behavior !== 'allow' || perm.updatedInput?.path !== 'secret.txt') {
        throw new Error('Expected allow with updatedInput for pi_workspace tool');
      }
      const res = await mcpRpc('tools/call', { name: 'read', arguments: { path: 'secret.txt' } });
      const fileText = (res.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      reply = 'FILE:' + fileText.trim();
    } else if (text.includes('ALIASED_TOOL')) {
      const aliased = mcpTools.find((t) => t.description && t.description.includes('Pi tool: fs.read'));
      if (!aliased) throw new Error('Expected aliased fs.read tool in tools/list');
      const perm = await sendControl({
        subtype: 'can_use_tool',
        tool_name: 'mcp__pi_workspace__' + aliased.name,
        tool_use_id: 'tu-alias',
        mcp_server: { name: 'pi_workspace' },
        input: { p: 'x' },
      });
      if (perm.behavior !== 'allow' || perm.updatedInput?.p !== 'x') {
        throw new Error('Expected allow with updatedInput for aliased tool');
      }
      const res = await mcpRpc('tools/call', { name: aliased.name, arguments: { p: 'x' } });
      reply = 'ALIAS:' + (res.result?.content?.[0]?.text || '');
    } else if (text.includes('PARALLEL_TOOLS')) {
      const [r1, r2] = await Promise.all([
        mcpRpc('tools/call', { name: 'tool_a', arguments: { k: 1 } }),
        mcpRpc('tools/call', { name: 'tool_b', arguments: { k: 2 } }),
      ]);
      log({ event: 'parallel_results', r1: r1.result, r2: r2.result });
      reply = 'PAR:' + (!r1.result.isError) + ':' + (!r2.result.isError);
    } else if (text.includes('CANCEL_CTRL')) {
      const callCtrlId = 'cli-ctrl-cancel-' + (++reqSeq);
      const cancelMcpId = ++mcpId;
      send({
        type: 'control_request',
        request_id: callCtrlId,
        request: {
          subtype: 'mcp_message',
          server_name: 'pi_workspace',
          message: { jsonrpc: '2.0', id: cancelMcpId, method: 'tools/call', params: { name: 'tool_a', arguments: {} } },
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      send({ type: 'control_cancel_request', request_id: callCtrlId });
      reply = 'CTRL_CANCEL_OK:' + currentEffort + ':' + maxThinkingTokens;
    } else if (text.includes('CANCEL_TOOL')) {
      const callCtrlId = 'cli-cancel-' + (++reqSeq);
      const cancelMcpId = ++mcpId;
      const cancelledPromise = new Promise((resolve) => pendingOutbound.set(callCtrlId, { resolve, reject: () => {} }));
      send({
        type: 'control_request',
        request_id: callCtrlId,
        request: {
          subtype: 'mcp_message',
          server_name: 'pi_workspace',
          message: { jsonrpc: '2.0', id: cancelMcpId, method: 'tools/call', params: { name: 'tool_a', arguments: {} } },
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      await sendControl({
        subtype: 'mcp_message',
        server_name: 'pi_workspace',
        message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelMcpId } },
      });
      const cancelledResp = await cancelledPromise;
      log({ event: 'mcp_cancelled_resp', cancelledResp });
      reply = 'CANCELLED_TOOL_OK:' + currentEffort + ':' + maxThinkingTokens;
    }

    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply } } });
    // Redundant assistant frame for already-streamed msg-1 must NOT duplicate text.
    send({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: reply }] },
    });

    totalCostUsd = Number((totalCostUsd + 0.025).toFixed(6));
    const resolvedId = currentModel === 'sonnet' ? 'claude-sonnet-5-5' : 'claude-opus-5-5';
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      result: reply,
      total_cost_usd: totalCostUsd,
      usage: {
        input_tokens: 200,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 10,
        output_tokens: 60,
      },
      modelUsage: {
        [resolvedId]: {
          inputTokens: 200,
          outputTokens: 60,
          cacheReadInputTokens: 40,
          cacheCreationInputTokens: 10,
          costUSD: totalCostUsd,
          contextWindow: 200000,
          maxOutputTokens: 64000,
        },
      },
      session_id: sessionId,
    });
  }
});
`;

async function startClaudePeer(t, extraEnv = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-claude-peer-'));
  const logFile = path.join(dir, 'claude.log');
  const scriptPath = path.join(dir, 'mock-claude.cjs');
  await writeFile(scriptPath, mockClaudeCli, 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const env = { ...process.env, MOCK_CLAUDE_LOG: logFile, ...extraEnv };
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

  const wrapper = path.join(dir, 'claude-bin');
  await writeFile(wrapper, '#!/bin/sh\nexec "' + process.execPath + '" "' + scriptPath + '" "$@"\n', 'utf8');
  await chmod(wrapper, 0o755);

  const profile = { host: 'claude-box', driver: 'claude', command: wrapper, args: [] };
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

test('claude peer handles initialize, model/effort switching, parallel mcp_message tools, cancel, images, usage, and cost deltas', posix, async (t) => {
  const peer = await startClaudePeer(t);
  peer.send({
    type: 'open',
    profile: peer.profile,
    system: 'Custom Pi system prompt.',
    tools: [
      { name: 'tool_a', description: 'Tool A', inputSchema: { type: 'object', properties: {} } },
      { name: 'tool_b', description: 'Tool B', inputSchema: { type: 'object', properties: {} } },
      { name: 'fs.read', description: 'Dotted Pi tool' },
    ],
  });
  const ready = await peer.next();
  assert.equal(ready.type, 'ready');
  assert.equal(ready.models.length, 3);
  assert.equal(ready.models[0].id, 'default');
  assert.equal(ready.models[1].id, 'sonnet');
  assert.equal(ready.models[2].id, 'haiku');
  assert.equal(ready.models[1].thinking.options[0].value, 'off');
  assert.equal(ready.systemApplied, true);
  assert.equal(ready.supportsSteering, false);
  assert.ok(ready.forkSource);

  // 1. Parallel tools + image tool result + workspaceInstructions + subagent filtering + no duplicate text
  peer.send({
    type: 'prompt',
    model: 'sonnet',
    thinking: 'max',
    prompt: [{ type: 'text', text: 'PARALLEL_TOOLS' }],
  });
  const toolCalls = [];
  let thinking = '';
  while (toolCalls.length < 2) {
    const f = await peer.next();
    if (f.type === 'thinking') thinking += f.text;
    if (f.type === 'tool') toolCalls.push(f);
  }
  assert.equal(thinking, 'Planning carefully.');

  peer.send({ type: 'admit_tool', id: toolCalls[0].id });
  assert.deepEqual(await peer.next(), { type: 'tool_admission', id: toolCalls[0].id, allowed: true });

  peer.send({
    type: 'result',
    id: toolCalls[0].id,
    result: {
      isError: false,
      content: [
        { type: 'text', text: 'res-a' },
        { type: 'image', mimeType: 'image/png', data: 'QUJD' },
      ],
      workspaceInstructions: 'Updated workspace policy.',
    },
  });
  peer.send({
    type: 'result',
    id: toolCalls[1].id,
    result: { isError: false, content: [{ type: 'text', text: 'res-b' }] },
  });

  let answer = '';
  let doneFrame;
  for (;;) {
    const f = await peer.next();
    if (f.type === 'text') answer += f.text;
    if (f.type === 'done') {
      doneFrame = f;
      break;
    }
  }
  assert.equal(answer, 'PAR:true:true');
  assert.equal(doneFrame.reason, 'end_turn');
  assert.equal(doneFrame.contextWindow, 200000);
  assert.equal(doneFrame.cost, 0.025);
  assert.deepEqual(doneFrame.usage, {
    inputTokens: 200,
    cachedReadTokens: 40,
    cachedWriteTokens: 10,
    outputTokens: 60,
    thoughtTokens: 0,
    totalTokens: 310,
  });

  // 2. Thinking off -> high + multimodal image input + per-turn cost delta
  peer.send({
    type: 'prompt',
    model: 'sonnet',
    thinking: 'off',
    prompt: [
      { type: 'text', text: 'Describe image' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    ],
  });
  let answer2 = '';
  let done2;
  for (;;) {
    const f = await peer.next();
    if (f.type === 'text') answer2 += f.text;
    if (f.type === 'done') {
      done2 = f;
      break;
    }
  }
  assert.equal(answer2, 'model=sonnet;effort=max;maxThink=0;images=1');
  assert.equal(done2.cost, 0.025);

  // 3. notifications/cancelled withdraws in-flight tool cleanly AND restores max_thinking_tokens: null + effortLevel: low
  peer.send({
    type: 'prompt',
    model: 'sonnet',
    thinking: 'low',
    prompt: [{ type: 'text', text: 'CANCEL_TOOL' }],
  });
  let sawCancel = false;
  let answer3 = '';
  for (;;) {
    const f = await peer.next();
    if (f.type === 'cancel_tool') sawCancel = true;
    if (f.type === 'text') answer3 += f.text;
    if (f.type === 'done') break;
  }
  assert.equal(sawCancel, true);
  assert.equal(answer3, 'CANCELLED_TOOL_OK:low:null');

  // 4. control_cancel_request withdraws in-flight tool cleanly; off -> no-thinking model resets max_thinking_tokens: null; thinking: null accepted
  peer.send({
    type: 'prompt',
    model: 'sonnet',
    thinking: 'off',
    prompt: [{ type: 'text', text: 'CANCEL_CTRL' }],
  });
  let sawCtrlCancel = false;
  let answer4 = '';
  for (;;) {
    const f = await peer.next();
    if (f.type === 'cancel_tool') sawCtrlCancel = true;
    if (f.type === 'text') answer4 += f.text;
    if (f.type === 'done') break;
  }
  assert.equal(sawCtrlCancel, true);
  assert.equal(answer4, 'CTRL_CANCEL_OK:low:0');

  peer.send({
    type: 'prompt',
    model: 'haiku',
    thinking: null,
    prompt: [{ type: 'text', text: 'ALIASED_TOOL' }],
  });
  let aliasedCall;
  let answer5 = '';
  for (;;) {
    const f = await peer.next();
    if (f.type === 'tool') {
      aliasedCall = f;
      peer.send({ type: 'result', id: f.id, result: { isError: false, content: [{ type: 'text', text: 'ok-dotted' }] } });
    }
    if (f.type === 'text') answer5 += f.text;
    if (f.type === 'done') break;
  }
  assert.equal(aliasedCall.name, 'fs.read');
  assert.equal(answer5, 'ALIAS:ok-dotted');

  peer.send({
    type: 'prompt',
    model: 'haiku',
    thinking: null,
    prompt: [{ type: 'text', text: 'check-reset' }],
  });
  let answer6 = '';
  for (;;) {
    const f = await peer.next();
    if (f.type === 'text') answer6 += f.text;
    if (f.type === 'done') break;
  }
  assert.equal(answer6, 'model=haiku;effort=low;maxThink=null;images=0');

  const log = await peer.readLog();
  const par = log.find((e) => e.event === 'parallel_results');
  assert.equal(par.r1.content.length, 3);
  assert.match(par.r1.content[2].text, /Updated workspace policy/);
  const userMsg = log.find((e) => e.event === 'in' && e.msg.type === 'user').msg;
  assert.equal(userMsg.client_composed, true);
  const cancelledResp = log.find((e) => e.event === 'mcp_cancelled_resp').cancelledResp;
  assert.equal(cancelledResp.mcp_response.error.code, -32800);
});

test('claude peer enforces strict can_use_tool, elicitation, and mcp_message isolation', posix, async (t) => {
  const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'lockdown' });
  peer.send({
    type: 'open',
    profile: peer.profile,
    tools: [{ name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } }],
  });
  assert.equal((await peer.next()).type, 'ready');
  peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'audit' }] });
  let text = '';
  for (;;) {
    const f = await peer.next();
    if (f.type === 'text') text += f.text;
    if (f.type === 'done') break;
  }
  assert.equal(text, 'lockdown-ok');
  const res = (await peer.readLog()).find((e) => e.event === 'lockdown_results');
  assert.equal(res.checks[0].behavior, 'deny'); // Bash
  assert.equal(res.checks[0].toolUseID, 'tu-bash');
  assert.equal(res.checks[1].behavior, 'deny'); // Read
  assert.equal(res.checks[2].behavior, 'deny'); // mcp__other__read
  assert.equal(res.checks[3].behavior, 'deny'); // undeclared pi_workspace tool
  assert.equal(res.checks[4].behavior, 'deny'); // spoofed mcp_server name
  assert.equal(res.checks[5].action, 'decline'); // elicitation
  assert.equal(res.checks[6].behavior, 'allow'); // valid pi_workspace read
  assert.equal(res.checks[6].toolUseID, 'tu-read');
  assert.deepEqual(res.checks[6].updatedInput, { path: 'a.txt' });
  assert.match(res.unknownMcpErr, /Unknown MCP server/);
});

test('claude peer handles auth errors, stop reasons, fork fallback, and crash during turn cleanly', posix, async (t) => {
  // 1. Auth error mid-turn -> AUTH_REQUIRED without streaming synthetic assistant error text
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'auth-fail-turn' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'hi' }] });
    let err;
    const texts = [];
    for (;;) {
      const f = await peer.next();
      if (f.type === 'text') texts.push(f.text);
      if (f.type === 'error') {
        err = f;
        break;
      }
    }
    assert.equal(err.code, 'AUTH_REQUIRED');
    assert.deepEqual(texts, []);
  }
  // 1b. Prepared warm connection opens cleanly when open frame omits profile
  {
    const peer = await startClaudePeer(t);
    peer.send({ type: 'prepare', profile: peer.profile });
    assert.equal((await peer.next()).type, 'prepared');
    peer.send({ type: 'open', tools: [] });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.ok(ready.forkSource);
  }
  // 2. max_tokens and interrupted stop_reasons
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'max-tokens' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'hi' }] });
    let doneFrame;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'done') {
        doneFrame = f;
        break;
      }
    }
    assert.equal(doneFrame.reason, 'max_tokens');
  }
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'interrupted' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'hi' }] });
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
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'context-window-exceeded' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'hi' }] });
    let doneFrame;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'done') {
        doneFrame = f;
        break;
      }
    }
    assert.equal(doneFrame.reason, 'max_tokens');
  }
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'max-turns' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'hi' }] });
    let doneFrame;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'done') {
        doneFrame = f;
        break;
      }
    }
    assert.equal(doneFrame.reason, 'max_turn_requests');
  }
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'anon-stream' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'hi' }] });
    let text = '';
    for (;;) {
      const f = await peer.next();
      if (f.type === 'text') text += f.text;
      if (f.type === 'done') break;
    }
    assert.equal(text, 'ANON_ONCE');
  }
  // 3. Stable working dir across sessions, flag-injection forkFrom rejected, same-chunk bad JSON closes cleanly, fork fallback stays alive
  {
    const homeDir = await mkdtemp(path.join(tmpdir(), 'pi-claude-home-'));
    t.after(() => rm(homeDir, { recursive: true, force: true }));
    const env = { HOME: homeDir, XDG_STATE_HOME: path.join(homeDir, 'state') };
    const peer1 = await startClaudePeer(t, env);
    peer1.send({ type: 'open', profile: peer1.profile, tools: [] });
    const ready1 = await peer1.next();
    assert.equal(ready1.type, 'ready');
    const cwd1 = (await peer1.readLog()).find((e) => e.event === 'argv').cwd;

    const peer2 = await startClaudePeer(t, env);
    peer2.send({ type: 'open', profile: peer2.profile, tools: [], forkFrom: ready1.forkSource });
    const ready2 = await peer2.next();
    assert.equal(ready2.type, 'ready');
    assert.equal(ready2.forked, true);
    assert.ok(ready2.forkSource);
    assert.notEqual(ready2.forkSource, ready1.forkSource);
    const cwd2 = (await peer2.readLog()).find((e) => e.event === 'argv').cwd;
    assert.equal(cwd2, cwd1);
    assert.equal(cwd1, path.join(homeDir, 'state', 'pi-remote-model', 'claude-cwd'));
  }
  {
    const peer = await startClaudePeer(t);
    peer.send({
      type: 'open',
      profile: peer.profile,
      tools: [],
      forkFrom: '--dangerously-skip-permissions',
    });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forked, false);
    const argv = (await peer.readLog()).find((e) => e.event === 'argv').argv;
    assert.equal(argv.includes('--dangerously-skip-permissions'), false);
    assert.equal(argv.some((a) => a.startsWith('--resume')), false);
  }
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'fork-same-chunk-bad-json' });
    peer.send({ type: 'open', profile: peer.profile, tools: [], forkFrom: 'sess-parent' });
    let err;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'error') {
        err = f;
        break;
      }
    }
    await peer.done;
    assert.match(err.message, /Invalid Claude Code output/);
  }
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'fork-fail' });
    peer.send({
      type: 'open',
      profile: peer.profile,
      tools: [],
      forkFrom: 'sess-missing',
      // Large system prompt triggers stdin EPIPE/EOF when the forked process exits immediately.
      system: 'S'.repeat(256 * 1024),
    });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forked, false);
    assert.ok(ready.forkSource);
  }
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'fork-init-error' });
    peer.send({ type: 'open', profile: peer.profile, tools: [], forkFrom: 'sess-bad' });
    const ready = await peer.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.forked, false);
    assert.ok(ready.forkSource);
    // Wait past the 250ms drain window to prove the killed fork child cannot close the healthy fallback.
    await new Promise((r) => setTimeout(r, 400));
    peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'still alive' }] });
    let doneFrame;
    for (;;) {
      const f = await peer.next();
      if (f.type === 'done') {
        doneFrame = f;
        break;
      }
    }
    assert.equal(doneFrame.reason, 'end_turn');
  }
  // 4. Child crashing mid-turn must not trigger UnhandledPromiseRejection
  {
    const peer = await startClaudePeer(t, { MOCK_CLAUDE_MODE: 'crash-on-turn' });
    peer.send({ type: 'open', profile: peer.profile, tools: [] });
    assert.equal((await peer.next()).type, 'ready');
    peer.send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'boom' }] });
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

test('Pi /remote-model adds Claude Code peer, runs OAuth login on AUTH_REQUIRED, selects model, and executes local read tool', posix, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-claude-e2e-'));
  const bin = path.join(root, 'bin');
  const agentDir = path.join(root, 'agent');
  const authFile = path.join(root, 'claude-signed-in');
  const mockScript = path.join(root, 'mock-claude.cjs');
  await mkdir(bin, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(root, 'secret.txt'), 'CLAUDE_LOCAL_WORKSPACE_SECRET_99\n', 'utf8');
  await writeFile(mockScript, mockClaudeCli, 'utf8');

  const claudeBin = path.join(bin, 'claude');
  await writeFile(claudeBin, '#!/bin/sh\nexec "' + process.execPath + '" "' + mockScript + '" "$@"\n', 'utf8');
  await chmod(claudeBin, 0o755);

  const sshBin = path.join(bin, 'ssh');
  await writeFile(sshBin, '#!/bin/sh\nfor arg do command=$arg; done\nexec sh -c "$command"\n', 'utf8');
  await chmod(sshBin, 0o755);

  t.after(() => rm(root, { recursive: true, force: true }));

  const env = {
    ...process.env,
    PATH: bin + ':' + process.env.PATH,
    HOME: root,
    PI_CODING_AGENT_DIR: agentDir,
    MOCK_CLAUDE_AUTH_FILE: authFile,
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
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'claude-host' });
      } else if (frame.method === 'select' && frame.title === 'Remote agent') {
        assert.ok(frame.options.includes('Claude Code (claude)'));
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'Claude Code (claude)' });
      } else if (frame.method === 'confirm' && frame.title === 'Sign in to Claude Code?') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      } else if (frame.method === 'input' && frame.title === 'Paste the authorization code') {
        writeCmd({ type: 'extension_ui_response', id: frame.id, value: 'CLAUDE-CODE-OK' });
      } else if (frame.method === 'select' && frame.title?.startsWith('Select model')) {
        const opt = frame.options.find((o) => o.toLowerCase().includes('sonnet'));
        assert.ok(opt, 'Expected sonnet in model picker: ' + JSON.stringify(frame.options));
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
    notifications.some((n) => n.includes('https://claude.ai/oauth/authorize')),
    'Expected Claude OAuth URL notification: ' + JSON.stringify(notifications),
  );
  assert.equal(stateAfterSelect?.model?.provider, 'claude', stderr);
  assert.match(stateAfterSelect?.model?.id || '', /^sonnet /, stderr);
  assert.match(finalReply, /FILE:CLAUDE_LOCAL_WORKSPACE_SECRET_99/, stderr);
});

test('loginRemote rejects spoofed Claude URLs and mismatched device_code mode', posix, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-claude-sec-'));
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
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
process.stdout.write("__PI_REMOTE_META__ " + b64("claude-host") + " " + b64("/tmp/r") + " " + b64("/tmp/r") + " \\n");
const frame = JSON.parse(fs.readFileSync(${JSON.stringify(frameFile)}, "utf8"));
process.stdout.write(frame.line + "\\n");
setTimeout(() => process.exit(1), 150);
'
`,
    { mode: 0o755 },
  );

  const origPath = process.env.PATH;
  process.env.PATH = bin + ':' + origPath;
  t.after(() => {
    process.env.PATH = origPath;
  });

  const profile = { host: 'claude-host', driver: 'claude', command: 'claude', args: [] };
  for (const [line, pattern] of [
    ['https://evil.example@claude.ai/oauth/authorize', /Expected an Anthropic authorization link|sign-in failed/],
    ['https://evil.example/oauth/authorize', /Expected an Anthropic authorization link|sign-in failed/],
    ['https://claude.ai.evil.example/oauth/authorize', /Expected an Anthropic authorization link|sign-in failed/],
  ]) {
    await writeFile(frameFile, JSON.stringify({ line }), 'utf8');
    let notified = false;
    await assert.rejects(
      loginRemote(profile, {
        notify: () => {
          notified = true;
        },
        prompt: async () => '',
      }),
      pattern,
    );
    assert.equal(notified, false);
  }

  // Empty prompt input (user pressed Esc) rejects with LOGIN_CANCELLED so UI shows info, not error.
  await writeFile(
    frameFile,
    JSON.stringify({ line: 'https://claude.ai/oauth/authorize?code_challenge=ok' }),
    'utf8',
  );
  await assert.rejects(
    loginRemote(profile, {
      notify: () => {},
      prompt: async () => '',
    }),
    (err) => err?.code === 'LOGIN_CANCELLED' && /Sign-in cancelled/.test(err.message),
  );
});
