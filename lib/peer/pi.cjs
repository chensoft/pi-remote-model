'use strict';
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { attachLfLineReader } = require('./runtime.cjs');

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const DIALOG_UI_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
const MAX_BRIDGE_BODY_BYTES = 16 * 1024 * 1024;

function isSafeSessionId(value) {
  return typeof value === 'string' && SAFE_SESSION_ID_RE.test(value);
}

function splitPiModelId(compositeId) {
  if (typeof compositeId !== 'string') return undefined;
  const idx = compositeId.indexOf('/');
  if (idx <= 0 || idx >= compositeId.length - 1) return undefined;
  return {
    provider: compositeId.slice(0, idx),
    modelId: compositeId.slice(idx + 1),
  };
}

function piLaunchArgs(profile, { discoverOnly = false, forkFrom, sessionDir, bridgeExtension } = {}) {
  const args = [
    '--mode',
    'rpc',
    '--no-builtin-tools',
    '--no-extensions',
    '--no-mcp',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--no-approve',
  ];
  if (bridgeExtension) {
    args.push('-e', bridgeExtension);
  }
  if (discoverOnly) {
    args.push('--no-session');
  } else {
    if (sessionDir) args.push('--session-dir', sessionDir);
    if (isSafeSessionId(forkFrom)) args.push('--fork', forkFrom);
  }
  if (Array.isArray(profile?.args) && profile.args.length) {
    args.push(...profile.args);
  }
  return args;
}

function isOwnedNonSymlinkDir(dirPath) {
  const st = fs.lstatSync(dirPath);
  if (!st.isDirectory()) return false;
  if (process.platform !== 'win32' && typeof process.geteuid === 'function' && st.uid !== process.geteuid()) {
    return false;
  }
  return true;
}

function resolvePiSessionDir(fallbackRoot) {
  try {
    const rawBase =
      process.platform === 'win32'
        ? process.env.LOCALAPPDATA || (os.homedir() ? path.join(os.homedir(), 'AppData', 'Local') : '')
        : (process.env.XDG_STATE_HOME && path.isAbsolute(process.env.XDG_STATE_HOME)
            ? process.env.XDG_STATE_HOME
            : '') || (os.homedir() ? path.join(os.homedir(), '.local', 'state') : '');
    if (!rawBase || !path.isAbsolute(rawBase)) return path.join(fallbackRoot, 'pi-sessions');
    const parent = path.join(rawBase, 'pi-remote-model');
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!isOwnedNonSymlinkDir(parent)) return path.join(fallbackRoot, 'pi-sessions');
    const dir = path.join(parent, 'pi-sessions');
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!isOwnedNonSymlinkDir(dir)) return path.join(fallbackRoot, 'pi-sessions');
    return dir;
  } catch {
    return path.join(fallbackRoot, 'pi-sessions');
  }
}

function mapPiModel(raw) {
  const provider = typeof raw?.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : '';
  const modelId = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
  if (!provider || !modelId) return undefined;
  const id = provider + '/' + modelId;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : modelId;
  const model = {
    id,
    name,
    image: Array.isArray(raw.input) ? raw.input.includes('image') : false,
  };
  if (Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0) {
    model.contextWindow = raw.contextWindow;
  }
  if (Number.isSafeInteger(raw.maxTokens) && raw.maxTokens > 0) {
    model.maxTokens = raw.maxTokens;
  }
  if (raw.reasoning === true) {
    model.thinking = {
      current: 'medium',
      options: PI_THINKING_LEVELS.map((level) => ({ value: level, name: level })),
    };
  }
  return model;
}

function clampPiThinkingLevel(requested, availableLevels) {
  const levels = Array.isArray(availableLevels)
    ? availableLevels.filter((l) => typeof l === 'string' && l.trim())
    : [];
  if (!levels.length) return undefined;
  if (levels.includes(requested)) return requested;
  const reqIdx = PI_THINKING_LEVELS.indexOf(requested);
  if (reqIdx < 0) return levels[0];
  let best;
  let bestIdx = -1;
  let lowest;
  let lowestIdx = Infinity;
  for (const level of levels) {
    const idx = PI_THINKING_LEVELS.indexOf(level);
    if (idx < 0) continue;
    if (idx <= reqIdx && idx > bestIdx) {
      bestIdx = idx;
      best = level;
    }
    if (idx < lowestIdx) {
      lowestIdx = idx;
      lowest = level;
    }
  }
  return best ?? lowest ?? levels[0];
}

function mapPiPromptInput(blocks) {
  const texts = [];
  const images = [];
  for (const block of blocks || []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    } else if (
      block?.type === 'image' &&
      typeof block.mimeType === 'string' &&
      typeof block.data === 'string'
    ) {
      images.push({
        type: 'image',
        data: block.data,
        mimeType: block.mimeType,
      });
    }
  }
  return {
    message: texts.join('\n'),
    images,
  };
}

function mapPiUsage(assistantMessages) {
  if (!Array.isArray(assistantMessages) || !assistantMessages.length) {
    return { usage: undefined, cost: undefined };
  }
  let inputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let outputTokens = 0;
  let thoughtTokens = 0;
  let sawUsage = false;
  let sawReasoning = false;
  let totalCost = 0;
  let sawCost = false;

  const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);

  for (const msg of assistantMessages) {
    const u = msg?.usage;
    if (!u || typeof u !== 'object') continue;
    const inp = nonNegInt(u.input);
    const out = nonNegInt(u.output);
    const cr = nonNegInt(u.cacheRead);
    const cw = nonNegInt(u.cacheWrite);
    const hasReasoning = Number.isSafeInteger(u.reasoning) && u.reasoning >= 0;
    const reas = hasReasoning ? u.reasoning : 0;
    if (inp || out || cr || cw || u.input !== undefined || u.output !== undefined) {
      sawUsage = true;
    }
    inputTokens += inp;
    outputTokens += out;
    cachedReadTokens += cr;
    cachedWriteTokens += cw;
    if (hasReasoning) {
      sawReasoning = true;
      thoughtTokens += reas;
    }
    const c = u.cost?.total;
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0) {
      if (c > 0 || u.cost?.totalFromProvider === true) sawCost = true;
      totalCost += c;
    }
  }

  if (!sawUsage) return { usage: undefined, cost: sawCost ? totalCost : undefined };
  const totalTokens =
    inputTokens +
    cachedReadTokens +
    cachedWriteTokens +
    outputTokens +
    (thoughtTokens > outputTokens ? thoughtTokens : 0);
  const usage = {
    inputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    outputTokens,
    totalTokens,
    ...(sawReasoning ? { thoughtTokens } : {}),
  };
  return { usage, cost: sawCost ? totalCost : undefined };
}

function normalizeTools(tools) {
  const list = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
    const schema =
      tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
        ? typeof tool.inputSchema.type === 'string'
          ? tool.inputSchema
          : { ...tool.inputSchema, type: 'object' }
        : { type: 'object', properties: {} };
    list.push({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: schema,
    });
  }
  return list;
}

function bridgeExtensionSource() {
  return `import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(dir, 'pi-bridge-config.json');

export default function piRemoteBridge(pi) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  let currentSystemPrompt = config.systemPrompt;
  let configVersion = typeof config.version === 'number' ? config.version : 0;
  const activeToolNames = new Set();

  // Use node:http directly with agent:false and timeout:0 so long-running local tools never
  // hit undici's 5-minute headersTimeout and loopback requests never route through HTTP_PROXY.
  function postBridge(payload, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('Aborted'));
        return;
      }
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const req = http.request(
        config.bridgeUrl,
        {
          method: 'POST',
          agent: false,
          timeout: 0,
          signal,
          headers: {
            'content-type': 'application/json',
            'content-length': body.length,
            authorization: 'Bearer ' + config.token,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(text || 'Local Pi tool bridge returned HTTP ' + res.statusCode));
              return;
            }
            try {
              resolve(JSON.parse(text));
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.setTimeout(0);
      req.on('error', reject);
      req.end(body);
    });
  }

  function registerOne(tool) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description || '',
      parameters: tool.inputSchema || { type: 'object', properties: {} },
      async execute(toolCallId, params, signal) {
        const data = await postBridge(
          {
            toolCallId,
            name: tool.name,
            args: params && typeof params === 'object' && !Array.isArray(params) ? params : {},
          },
          signal,
        );
        if (typeof data.configVersion === 'number' && data.configVersion > configVersion) {
          configVersion = data.configVersion;
          if (data.systemPrompt !== undefined) {
            currentSystemPrompt = data.systemPrompt;
          }
          if (Array.isArray(data.tools)) {
            syncTools(data.tools, true);
          }
        }
        const items = [];
        for (const block of Array.isArray(data.content) ? data.content : []) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            items.push({ type: 'text', text: block.text });
          } else if (
            block?.type === 'image' &&
            typeof block.data === 'string' &&
            typeof block.mimeType === 'string'
          ) {
            items.push({ type: 'image', data: block.data, mimeType: block.mimeType });
          }
        }
        if (!items.length) items.push({ type: 'text', text: '' });
        return {
          content: items,
          details: data.isError ? { __piRemoteError: true } : {},
        };
      },
    });
  }

  function syncTools(tools, activate) {
    activeToolNames.clear();
    const names = [];
    for (const tool of Array.isArray(tools) ? tools : []) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
      registerOne(tool);
      activeToolNames.add(tool.name);
      names.push(tool.name);
    }
    if (activate) pi.setActiveTools(names);
  }

  function reloadConfigIfUpdated() {
    try {
      const latest = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const nextVersion = typeof latest.version === 'number' ? latest.version : 0;
      if (nextVersion > configVersion) {
        configVersion = nextVersion;
        if (latest.systemPrompt !== undefined) currentSystemPrompt = latest.systemPrompt;
        if (Array.isArray(latest.tools)) syncTools(latest.tools, true);
      }
    } catch {
      // Ignore transient read errors if the scratch directory is being torn down.
    }
  }

  syncTools(config.tools, false);

  pi.on('session_start', async () => {
    pi.setActiveTools([...activeToolNames]);
  });

  pi.on('before_agent_start', async () => {
    reloadConfigIfUpdated();
    if (typeof currentSystemPrompt === 'string') {
      return { systemPrompt: currentSystemPrompt };
    }
  });

  pi.on('tool_call', async (event) => {
    if (!activeToolNames.has(event.toolName)) {
      return { block: true, reason: 'Only Pi workspace tools are allowed.' };
    }
  });

  pi.on('tool_result', async (event) => {
    if (event.details && event.details.__piRemoteError) {
      return { content: event.content, isError: true, details: {} };
    }
  });
}
`;
}

function createPiAdapter() {
  return function attachPi(host) {
    let child;
    let profile;
    let opened = false;
    let scratchReady = false;
    let sessionId;
    let activeModel;
    let activeThinking;
    let activeThinkingLevels = [];
    let thinkingEventSeq = 0;
    let toolList = [];
    let toolNames = new Set();
    let catalogById = new Map();
    let rawModelTargets = new Map();
    let nextRpcId = 0;
    let nextMessageSeq = 0;
    let startingTurn = false;
    let activeTurn;
    let currentSystemPrompt;
    let pendingWorkspaceUpdate;
    let resultQueue = Promise.resolve();
    let bridgeServer;
    let bridgeUrl;
    let bridgeToken;
    let bridgeExtPath;
    let bridgeConfigVersion = 0;
    let bridgeToolsDirty = false;
    let bridgeSystemPromptDirty = false;

    const pendingRpcs = new Map();
    const toolsInFlight = new Map();

    function isPendingLive(pending) {
      return Boolean(pending && !pending.res.destroyed && !pending.res.writableEnded);
    }

    function writeFrame(frame) {
      if (!child?.stdin || child.stdin.destroyed) return;
      child.stdin.write(JSON.stringify(frame) + '\n');
    }

    function rpcRequest(command, onResult) {
      if (host.isClosed() || !child?.stdin || child.stdin.destroyed) {
        return Promise.reject(new Error('Connection closed'));
      }
      const id = 'pi-rpc-' + ++nextRpcId;
      return new Promise((resolve, reject) => {
        pendingRpcs.set(id, { resolve, reject, onResult });
        writeFrame({ id, ...command });
      });
    }

    function rejectPendingRpcs(error) {
      for (const pending of pendingRpcs.values()) pending.reject(error);
      pendingRpcs.clear();
    }

    function setTools(tools) {
      toolList = normalizeTools(tools);
      toolNames = new Set(toolList.map((t) => t.name));
    }

    function cancelTool(id) {
      const pending = toolsInFlight.get(id);
      if (!pending) return;
      toolsInFlight.delete(id);
      if (!pending.res.writableEnded) {
        try {
          pending.res.writeHead(499, { 'content-type': 'text/plain' });
          pending.res.end('Tool call cancelled.');
        } catch {
          // Ignore socket write errors on cancelled request.
        }
      }
      host.send({ type: 'cancel_tool', id });
    }

    function tokenMatches(authHeader, expectedBuf) {
      if (!expectedBuf || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
      const provided = Buffer.from(authHeader.slice(7), 'utf8');
      return provided.length === expectedBuf.length && timingSafeEqual(provided, expectedBuf);
    }

    async function ensureBridge() {
      if (bridgeServer || host.isClosed()) return;
      const token = randomBytes(32).toString('hex');
      const expectedToken = Buffer.from(token, 'utf8');
      const server = http.createServer((req, res) => {
        req.on('error', () => {});
        if (req.method !== 'POST' || req.url !== '/tool-call') {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('Not found');
          return;
        }
        if (!tokenMatches(req.headers.authorization, expectedToken)) {
          res.writeHead(401, { 'content-type': 'text/plain' });
          res.end('Unauthorized');
          return;
        }
        const chunks = [];
        let totalBytes = 0;
        let oversized = false;
        req.on('data', (chunk) => {
          if (oversized) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_BRIDGE_BODY_BYTES) {
            oversized = true;
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(413, { 'content-type': 'text/plain' });
              res.end('Request too large');
            }
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (oversized || res.writableEnded || res.destroyed || req.aborted) return;
          let payload;
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            res.writeHead(400, { 'content-type': 'text/plain' });
            res.end('Invalid JSON');
            return;
          }
          const name = payload?.name;
          if (!activeTurn || typeof name !== 'string' || !toolNames.has(name)) {
            res.writeHead(403, { 'content-type': 'text/plain' });
            res.end('Tool unavailable');
            return;
          }
          const args =
            payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args)
              ? payload.args
              : {};
          const id = 'pi-remote-model-' + randomUUID();
          toolsInFlight.set(id, { res });
          res.on('close', () => {
            if (!res.writableEnded && toolsInFlight.has(id)) {
              cancelTool(id);
            }
          });
          host.send({ type: 'tool', id, name, args });
        });
      });
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
          });
        });
        if (host.isClosed()) {
          server.closeAllConnections?.();
          server.close();
          return;
        }
        const address = server.address();
        const url = 'http://127.0.0.1:' + address.port + '/tool-call';
        const extPath = path.join(host.root(), 'pi-remote-bridge.mjs');
        fs.writeFileSync(extPath, bridgeExtensionSource(), { encoding: 'utf8', mode: 0o600 });
        bridgeToken = token;
        bridgeUrl = url;
        bridgeExtPath = extPath;
        bridgeServer = server;
      } catch (error) {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // Ignore cleanup errors.
        }
        throw error;
      }
    }

    async function writeBridgeConfig() {
      if (!bridgeUrl || !bridgeToken || host.isClosed()) return;
      bridgeConfigVersion++;
      const configPath = path.join(host.root(), 'pi-bridge-config.json');
      const tmpPath = path.join(host.root(), 'pi-bridge-config-' + randomUUID() + '.tmp');
      const data = JSON.stringify({
        version: bridgeConfigVersion,
        bridgeUrl,
        token: bridgeToken,
        systemPrompt: currentSystemPrompt,
        tools: toolList,
      });
      fs.writeFileSync(tmpPath, data, { encoding: 'utf8', mode: 0o600 });
      const maxAttempts = process.platform === 'win32' ? 10 : 1;
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            fs.renameSync(tmpPath, configPath);
            return;
          } catch (error) {
            const retryable =
              process.platform === 'win32' &&
              (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY');
            if (!retryable || attempt >= maxAttempts || host.isClosed()) throw error;
            await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
          }
        }
      } catch (error) {
        fs.rmSync(tmpPath, { force: true });
        throw error;
      }
    }

    function closeBridge() {
      if (!bridgeServer) return;
      const server = bridgeServer;
      bridgeServer = undefined;
      for (const pending of toolsInFlight.values()) {
        if (!pending.res.writableEnded) {
          try {
            pending.res.writeHead(503, { 'content-type': 'text/plain' });
            pending.res.end('Bridge closed');
          } catch {
            // Ignore shutdown errors.
          }
        }
      }
      toolsInFlight.clear();
      try {
        server.closeAllConnections?.();
        server.close();
      } catch {
        // Ignore shutdown errors.
      }
    }

    function onRpcRecord(msg) {
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'response') {
        const pending = msg.id !== undefined ? pendingRpcs.get(msg.id) : undefined;
        if (!pending) return;
        pendingRpcs.delete(msg.id);
        if (msg.success === false) {
          pending.reject(new Error(msg.error || 'Remote Pi command "' + msg.command + '" failed.'));
        } else {
          try {
            pending.onResult?.(msg.data);
            pending.resolve(msg.data);
          } catch (error) {
            pending.reject(error);
          }
        }
        return;
      }

      if (msg.type === 'extension_ui_request') {
        if (msg.id && DIALOG_UI_METHODS.has(msg.method)) {
          writeFrame({ type: 'extension_ui_response', id: msg.id, cancelled: true });
        }
        return;
      }

      if (msg.type === 'thinking_level_changed') {
        if (typeof msg.level === 'string' && msg.level) {
          thinkingEventSeq++;
          activeThinking = msg.level;
        }
        return;
      }

      if (!activeTurn) return;

      if (msg.type === 'message_start') {
        if (msg.message?.role === 'assistant') {
          activeTurn.currentMessageId = 'pi-msg-' + ++nextMessageSeq;
          activeTurn.streamedInCurrentMessage = false;
        }
        return;
      }

      if (msg.type === 'message_update') {
        const ev = msg.assistantMessageEvent;
        if (!ev || typeof ev !== 'object') return;
        const messageId = (activeTurn.currentMessageId ??= 'pi-msg-' + ++nextMessageSeq);
        if (ev.type === 'text_delta' && typeof ev.delta === 'string' && ev.delta) {
          activeTurn.streamedInCurrentMessage = true;
          host.send({ type: 'text', text: ev.delta, messageId });
        } else if (ev.type === 'thinking_delta' && typeof ev.delta === 'string' && ev.delta) {
          activeTurn.streamedInCurrentMessage = true;
          host.send({ type: 'thinking', text: ev.delta, messageId });
        }
        return;
      }

      if (msg.type === 'message_end') {
        if (msg.message?.role !== 'assistant') return;
        activeTurn.assistantMessages.push(msg.message);
        activeTurn.lastAssistant = msg.message;
        const messageId = activeTurn.currentMessageId ?? 'pi-msg-' + ++nextMessageSeq;
        const alreadyStreamed = activeTurn.streamedInCurrentMessage;
        activeTurn.currentMessageId = undefined;
        activeTurn.streamedInCurrentMessage = false;
        if (!alreadyStreamed && msg.message.stopReason !== 'error' && Array.isArray(msg.message.content)) {
          for (const block of msg.message.content) {
            if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
              host.send({ type: 'thinking', text: block.thinking, messageId });
            } else if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
              host.send({ type: 'text', text: block.text, messageId });
            }
          }
        }
        return;
      }

      if (msg.type === 'agent_settled') {
        const finished = activeTurn;
        activeTurn = undefined;
        for (const id of [...toolsInFlight.keys()]) cancelTool(id);
        const { usage, cost } = mapPiUsage(finished.assistantMessages);
        const last = finished.lastAssistant;
        if (msg.aborted === true || last?.stopReason === 'aborted') {
          finished.resolve({ reason: 'cancelled', usage, cost });
          return;
        }
        if (last?.stopReason === 'error') {
          finished.reject(new Error(last.errorMessage || 'Remote Pi turn failed.'));
          return;
        }
        const reason = last?.stopReason === 'length' ? 'max_tokens' : 'end_turn';
        finished.resolve({ reason, usage, cost });
      }
    }

    async function spawnAndInitialize({ discoverOnly, forkFrom }) {
      if (host.isClosed()) return;
      if (!scratchReady) {
        host.ensureScratch();
        scratchReady = true;
      }
      if (!discoverOnly) {
        await ensureBridge();
        if (host.isClosed()) return;
        await writeBridgeConfig();
        if (host.isClosed()) return;
      }
      const sessionDir = discoverOnly ? undefined : resolvePiSessionDir(host.root());
      const args = piLaunchArgs(profile, {
        discoverOnly,
        forkFrom,
        sessionDir,
        bridgeExtension: discoverOnly ? undefined : bridgeExtPath,
      });
      if (process.platform === 'win32') {
        host.resolveWindowsCommand(profile.command, args);
      }

      let suppressExitClose = Boolean(forkFrom);
      let suppressedError;
      let spawned;
      spawned = await host.spawnChild(profile.command, args, {
        captureDiagnostics: true,
        onExit: ({ status, outputClosed, diagnostics }) => {
          if (child !== spawned) return;
          const reason = outputClosed
            ? 'Remote Pi RPC output closed.'
            : 'Agent exited (' + status + ')';
          const message = [reason, diagnostics].filter(Boolean).join(' ');
          if (suppressExitClose) {
            const error = new Error(message);
            suppressedError ??= error;
            rejectPendingRpcs(error);
            return;
          }
          host.close(message);
        },
      });
      if (!spawned || host.isClosed()) return;
      child = spawned;

      attachLfLineReader(spawned.stdout, (line) => {
        if (child !== spawned) return;
        if (!line.trim()) return;
        try {
          onRpcRecord(JSON.parse(line));
        } catch (e) {
          if (suppressExitClose) {
            suppressedError ??= e;
            rejectPendingRpcs(e);
            return;
          }
          host.close(e instanceof SyntaxError ? 'Invalid remote Pi output: ' + e.message : e.message);
        }
      });

      try {
        const state = await rpcRequest({ type: 'get_state' });
        if (suppressedError) throw suppressedError;
        if (!state || typeof state !== 'object') {
          throw new Error('Remote Pi did not return session state.');
        }
        if (host.isClosed()) return;
        const modelsData = await rpcRequest({ type: 'get_available_models' });
        if (suppressedError) throw suppressedError;
        if (host.isClosed()) return;
        if (!discoverOnly) {
          // Local Pi manages compaction; disable remote auto-compaction so history stays aligned.
          await rpcRequest({ type: 'set_auto_compaction', enabled: false }).catch(() => {});
          if (suppressedError) throw suppressedError;
          if (host.isClosed()) return;
        }
        suppressExitClose = false;
        return { state, models: modelsData?.models || [] };
      } catch (error) {
        if (suppressExitClose) {
          if (child === spawned) child = undefined;
          rejectPendingRpcs(error);
          host.killChild(spawned);
        }
        throw error;
      }
    }

    async function applyThinkingLevel(requestedLevel, modelInfo) {
      if (!modelInfo?.thinking) {
        activeThinking = undefined;
        return;
      }
      const target = requestedLevel ?? modelInfo.thinking.current;
      const clamped = clampPiThinkingLevel(target, activeThinkingLevels) ?? target;
      if (clamped !== activeThinking) {
        const beforeSeq = thinkingEventSeq;
        const resp = await rpcRequest({ type: 'set_thinking_level', level: clamped });
        if (host.isClosed()) return;
        if (thinkingEventSeq === beforeSeq) {
          activeThinking = typeof resp?.level === 'string' && resp.level ? resp.level : clamped;
        }
      }
      host.send({ type: 'thinking_level', value: activeThinking });
    }

    async function handleResult(m) {
      if (host.isClosed()) return;
      if (m.tools) {
        setTools(m.tools);
        bridgeToolsDirty = true;
      }
      const { workspaceInstructions, ...toolResult } = m.result;
      if (workspaceInstructions !== undefined) {
        currentSystemPrompt = workspaceInstructions;
        bridgeSystemPromptDirty = true;
        pendingWorkspaceUpdate = {
          type: 'text',
          text: workspaceInstructions
            ? 'Updated instructions from the Pi workspace (replace the previous instructions):\n' +
              workspaceInstructions
            : 'The Pi workspace has cleared its previous instructions.',
        };
      }
      if (m.tools || workspaceInstructions !== undefined) {
        await writeBridgeConfig();
        if (host.isClosed()) return;
      }
      if (activeTurn && toolsInFlight.size > 0 && m.thinking != null && activeModel) {
        const modelInfo = catalogById.get(activeModel);
        if (modelInfo?.thinking) {
          await applyThinkingLevel(m.thinking, modelInfo);
          if (host.isClosed()) return;
        }
      }
      const pending = toolsInFlight.get(m.id);
      toolsInFlight.delete(m.id);
      if (isPendingLive(pending)) {
        const content = Array.isArray(toolResult.content) ? [...toolResult.content] : [];
        if (pendingWorkspaceUpdate) {
          content.push(pendingWorkspaceUpdate);
          pendingWorkspaceUpdate = undefined;
        }
        const sendConfig = bridgeToolsDirty || bridgeSystemPromptDirty;
        bridgeToolsDirty = false;
        bridgeSystemPromptDirty = false;
        pending.res.writeHead(200, { 'content-type': 'application/json' });
        pending.res.end(
          JSON.stringify({
            content,
            isError: Boolean(toolResult.isError),
            ...(sendConfig
              ? {
                  configVersion: bridgeConfigVersion,
                  tools: toolList,
                  ...(currentSystemPrompt !== undefined ? { systemPrompt: currentSystemPrompt } : {}),
                }
              : {}),
          }),
        );
      }
    }

    return {
      async prepare(frame) {
        profile = frame.profile;
        if (process.platform === 'win32') {
          host.resolveWindowsCommand(profile.command, ['--version']);
        }
      },

      async open(frame) {
        if (opened) throw new Error('Session already opened');
        opened = true;
        if (frame.profile) profile = frame.profile;
        if (!profile) throw new Error('Missing peer profile.');
        setTools(frame.tools);
        currentSystemPrompt = typeof frame.system === 'string' ? frame.system : undefined;

        const discoverOnly = Boolean(frame.discoverCapabilities || frame.refreshCatalog);
        let init;
        let forked = false;
        if (isSafeSessionId(frame.forkFrom) && !discoverOnly) {
          try {
            init = await spawnAndInitialize({ discoverOnly: false, forkFrom: frame.forkFrom });
            if (host.isClosed()) return;
            forked = true;
          } catch {
            if (host.isClosed()) return;
            activeModel = undefined;
            activeThinking = undefined;
            activeThinkingLevels = [];
            init = undefined;
          }
        }
        if (!forked) {
          init = await spawnAndInitialize({ discoverOnly, forkFrom: undefined });
          if (host.isClosed()) return;
        }

        const models = [];
        const seen = new Set();
        rawModelTargets = new Map();
        for (const raw of init?.models || []) {
          const mapped = mapPiModel(raw);
          if (!mapped || seen.has(mapped.id)) continue;
          seen.add(mapped.id);
          rawModelTargets.set(mapped.id, {
            provider: raw.provider.trim(),
            modelId: raw.id.trim(),
          });
          models.push(mapped);
        }
        if (!models.length) {
          throw new Error(
            'No models are configured in remote Pi on ' +
              profile.host +
              '. Run "pi auth login" or configure API keys/models.json on ' +
              profile.host +
              ', then refresh in /remote-model.',
          );
        }

        catalogById = new Map(models.map((m) => [m.id, m]));
        sessionId =
          !discoverOnly && typeof init.state?.sessionId === 'string' && init.state.sessionId
            ? init.state.sessionId
            : undefined;
        if (init.state?.model?.provider && init.state?.model?.id) {
          const stateProvider = init.state.model.provider.trim();
          const stateModelId = init.state.model.id.trim();
          const stateId = stateProvider + '/' + stateModelId;
          const target = rawModelTargets.get(stateId);
          if (target && target.provider === stateProvider && target.modelId === stateModelId) {
            activeModel = stateId;
            activeThinking =
              typeof init.state.thinkingLevel === 'string' ? init.state.thinkingLevel : undefined;
            if (!discoverOnly && catalogById.get(stateId)?.thinking) {
              const lvlData = await rpcRequest({ type: 'get_available_thinking_levels' }).catch(() => undefined);
              if (host.isClosed()) return;
              activeThinkingLevels = Array.isArray(lvlData?.levels) ? lvlData.levels : [];
            }
          }
        }

        host.send({
          type: 'ready',
          hostname: os.hostname(),
          models,
          agentDefault: false,
          systemApplied: Boolean(currentSystemPrompt),
          forked,
          supportsSteering: true,
          forkSource: discoverOnly ? undefined : sessionId,
        });
      },

      async prompt(m) {
        if (!opened || startingTurn || activeTurn) throw new Error('Invalid turn state');
        const modelInfo = catalogById.get(m.model);
        if (!modelInfo) {
          throw new Error('Model no longer available; refresh the connection in /remote-model.');
        }
        const targetModel = rawModelTargets.get(m.model) ?? splitPiModelId(m.model);
        if (!targetModel) {
          throw new Error('Invalid remote Pi model identifier: ' + m.model);
        }
        if (m.thinking != null) {
          const valid = modelInfo.thinking?.options?.some((o) => o.value === m.thinking);
          if (!valid) {
            throw new Error(
              'Thinking level "' +
                m.thinking +
                '" is unavailable for this model. Refresh the connection in /remote-model.',
            );
          }
        }

        startingTurn = true;
        try {
          if (m.model !== activeModel) {
            await rpcRequest({
              type: 'set_model',
              provider: targetModel.provider,
              modelId: targetModel.modelId,
            });
            if (host.isClosed()) return;
            activeModel = m.model;
            activeThinking = undefined;
            if (modelInfo.thinking) {
              const lvlData = await rpcRequest({ type: 'get_available_thinking_levels' }).catch(
                () => undefined,
              );
              if (host.isClosed()) return;
              activeThinkingLevels = Array.isArray(lvlData?.levels) ? lvlData.levels : [];
            } else {
              activeThinkingLevels = [];
            }
          }

          await applyThinkingLevel(m.thinking, modelInfo);
          if (host.isClosed()) return;

          const blocks = Array.isArray(m.prompt) ? [...m.prompt] : [];
          if (pendingWorkspaceUpdate) {
            blocks.unshift(pendingWorkspaceUpdate);
            pendingWorkspaceUpdate = undefined;
          }
          const { message, images } = mapPiPromptInput(blocks);

          const completed = new Promise((resolve, reject) => {
            activeTurn = {
              model: m.model,
              currentMessageId: undefined,
              streamedInCurrentMessage: false,
              assistantMessages: [],
              lastAssistant: undefined,
              resolve,
              reject,
            };
          });
          completed.catch(() => {});

          try {
            const resp = await rpcRequest({
              type: 'prompt',
              message,
              ...(images.length ? { images } : {}),
            });
            if (host.isClosed()) return;
            if (resp?.disposition === 'handled') {
              activeTurn = undefined;
              host.send({ type: 'done', reason: 'end_turn' });
              return;
            }
          } catch (error) {
            activeTurn = undefined;
            throw error;
          } finally {
            startingTurn = false;
          }

          const outcome = await completed;
          if (host.isClosed()) return;
          host.send({
            type: 'done',
            reason: outcome.reason,
            usage: outcome.usage,
            cost: outcome.cost,
            contextWindow: modelInfo.contextWindow,
          });
        } finally {
          startingTurn = false;
        }
      },

      toolResult(m) {
        const task = resultQueue.then(() => handleResult(m));
        resultQueue = task.catch(() => {});
        return task;
      },

      admitTool(m) {
        host.send({
          type: 'tool_admission',
          id: m.id,
          allowed: Boolean(activeTurn && isPendingLive(toolsInFlight.get(m.id))),
        });
      },

      async steer(m) {
        const expectedIds = new Set(
          Array.isArray(m.ids) && m.ids.length ? m.ids : typeof m.id === 'string' && m.id ? [m.id] : [],
        );
        const matchesInFlight = () =>
          Boolean(activeTurn) &&
          expectedIds.size > 0 &&
          toolsInFlight.size === expectedIds.size &&
          [...expectedIds].every((id) => isPendingLive(toolsInFlight.get(id)));
        if (!matchesInFlight() || host.isClosed()) {
          host.send({ type: 'steer_ack', id: m.id, injected: false });
          return;
        }
        const { message, images } = mapPiPromptInput(m.prompt);
        if (!message && !images.length) {
          host.send({ type: 'steer_ack', id: m.id, injected: false });
          return;
        }
        try {
          await rpcRequest({
            type: 'steer',
            message,
            ...(images.length ? { images } : {}),
          });
          if (!host.isClosed()) {
            host.send({ type: 'steer_ack', id: m.id, injected: matchesInFlight() });
          }
        } catch {
          if (!host.isClosed()) {
            host.send({ type: 'steer_ack', id: m.id, injected: false });
          }
        }
      },

      onClose(message) {
        if (activeTurn) {
          try {
            writeFrame({ id: 'pi-rpc-' + ++nextRpcId, type: 'abort' });
          } catch {
            // Ignore write errors during shutdown.
          }
        }
        const err = new Error(message || 'Connection closed');
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = undefined;
          turn.reject(err);
        }
        rejectPendingRpcs(err);
        closeBridge();
      },
    };
  };
}

module.exports = {
  attachLfLineReader,
  clampPiThinkingLevel,
  createPiAdapter,
  isSafeSessionId,
  mapPiModel,
  mapPiPromptInput,
  mapPiUsage,
  piLaunchArgs,
  resolvePiSessionDir,
  splitPiModelId,
};
