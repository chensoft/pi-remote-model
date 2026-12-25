'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { stripVTControlCharacters } = require('node:util');

const MCP_VERSIONS = ['2025-11-25', '2025-06-18'];
const MCP_SERVER_NAME = 'pi_workspace';
const MCP_TOOL_PREFIX = 'mcp__' + MCP_SERVER_NAME + '__';
const CLAUDE_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,45}$/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const WORKSPACE_TOOL_DIRECTIVE =
  'Pi tool names refer to tools on the pi_workspace MCP server. Use only pi_workspace tools for project operations. Pi resolves relative paths in its project directory and absolute paths on the Pi client.';

const CLAUDE_LOGIN_ALLOWED_ORIGINS = new Set([
  'https://claude.ai',
  'https://claude.com',
  'https://platform.claude.com',
  'https://console.anthropic.com',
]);

function isSafeSessionId(value) {
  return typeof value === 'string' && SAFE_SESSION_ID_RE.test(value);
}

function extractClaudeLoginUrl(line) {
  if (typeof line !== 'string' || !line) return undefined;
  const cleaned = stripVTControlCharacters(line);
  const matches = cleaned.match(/https:\/\/\S+/g);
  if (!matches) return undefined;
  for (const raw of matches) {
    const candidate = raw.replace(/[.,;)>\]'"]+$/, '');
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:') continue;
      if (!CLAUDE_LOGIN_ALLOWED_ORIGINS.has(parsed.origin)) continue;
      if (parsed.username || parsed.password) continue;
      if (/[\u0000-\u001f\u007f]/.test(parsed.href)) continue;
      return parsed.href;
    } catch {
      // Ignore malformed URL-like tokens.
    }
  }
  return undefined;
}

function normalizeInputSchema(schema) {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    return typeof schema.type === 'string' ? schema : { ...schema, type: 'object' };
  }
  return { type: 'object', properties: {} };
}

function aliasClaudeTools(tools) {
  const aliases = new Map();
  const input = Array.isArray(tools) ? tools : [];
  // Claude exposes SDK MCP tools as "mcp__pi_workspace__<name>" (19-char prefix) within a 64-char limit.
  const reserved = new Set(
    input.map((tool) => tool?.name).filter((name) => typeof name === 'string' && CLAUDE_TOOL_NAME_RE.test(name)),
  );
  let nextAlias = 0;
  const list = [];
  for (const tool of input) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
    const description = typeof tool.description === 'string' ? tool.description : '';
    const inputSchema = normalizeInputSchema(tool.inputSchema);
    if (CLAUDE_TOOL_NAME_RE.test(tool.name)) {
      list.push({ name: tool.name, description, inputSchema });
      continue;
    }
    let alias;
    do {
      alias = 'pi_tool_' + ++nextAlias;
    } while (reserved.has(alias));
    reserved.add(alias);
    aliases.set(alias, tool.name);
    list.push({
      name: alias,
      description: 'Pi tool: ' + tool.name + (description ? '\n' + description : ''),
      inputSchema,
    });
  }
  return { list, aliases };
}

function isOwnedNonSymlinkDir(dirPath) {
  const st = fs.lstatSync(dirPath);
  if (!st.isDirectory()) return false;
  if (process.platform !== 'win32' && typeof process.geteuid === 'function' && st.uid !== process.geteuid()) {
    return false;
  }
  return true;
}

function resolveClaudeWorkingDir(fallbackRoot) {
  try {
    const rawBase =
      process.platform === 'win32'
        ? process.env.LOCALAPPDATA || (os.homedir() ? path.join(os.homedir(), 'AppData', 'Local') : '')
        : (process.env.XDG_STATE_HOME && path.isAbsolute(process.env.XDG_STATE_HOME)
            ? process.env.XDG_STATE_HOME
            : '') || (os.homedir() ? path.join(os.homedir(), '.local', 'state') : '');
    if (!rawBase || !path.isAbsolute(rawBase)) return fallbackRoot;
    const parent = path.join(rawBase, 'pi-remote-model');
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!isOwnedNonSymlinkDir(parent)) return fallbackRoot;
    const dir = path.join(parent, 'claude-cwd');
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!isOwnedNonSymlinkDir(dir)) return fallbackRoot;
    return dir;
  } catch {
    return fallbackRoot;
  }
}

function claudeLaunchArgs(profile, { login = false, discoverOnly = false, forkFrom, sessionId } = {}) {
  if (login) return ['auth', 'login'];
  const mcpConfig = JSON.stringify({
    mcpServers: {
      [MCP_SERVER_NAME]: { type: 'sdk', name: MCP_SERVER_NAME },
    },
  });
  const args = [
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool=stdio',
    '--tools=',
    '--strict-mcp-config',
    '--mcp-config',
    mcpConfig,
    '--setting-sources=',
    '--disable-slash-commands',
    '--no-chrome',
  ];
  if (discoverOnly) {
    args.push('--no-session-persistence');
  } else if (isSafeSessionId(forkFrom)) {
    args.push('--resume=' + forkFrom, '--fork-session');
    if (isSafeSessionId(sessionId)) args.push('--session-id=' + sessionId);
  } else if (isSafeSessionId(sessionId)) {
    args.push('--session-id=' + sessionId);
  }
  if (Array.isArray(profile?.args) && profile.args.length) {
    args.push(...profile.args);
  }
  return args;
}

function isClaudeAuthenticated(account) {
  if (!account || typeof account !== 'object') return true;
  if (account.apiProvider && account.apiProvider !== 'firstParty') return true;
  if (account.email || account.subscriptionType) return true;
  if (account.apiKeySource && account.apiKeySource !== 'none') return true;
  if (account.tokenSource && account.tokenSource !== 'none') return true;
  return false;
}

function mapClaudeModel(raw) {
  const id = typeof raw?.value === 'string' && raw.value.trim() ? raw.value.trim() : '';
  if (!id) return undefined;
  const name =
    typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : id;
  const model = { id, name, image: true };
  const options = [];
  const seen = new Set();
  if (raw.supportsThinkingOff === true) {
    seen.add('off');
    options.push({ value: 'off', name: 'off' });
  }
  if (Array.isArray(raw.supportedEffortLevels)) {
    for (const level of raw.supportedEffortLevels) {
      if (typeof level !== 'string' || !level.trim() || seen.has(level)) continue;
      seen.add(level);
      options.push({ value: level, name: level });
    }
  }
  if (options.length) {
    const current = options.some((o) => o.value === 'high')
      ? 'high'
      : options.some((o) => o.value === 'medium')
        ? 'medium'
        : options[0].value;
    model.thinking = { current, options };
  }
  return model;
}

function mapClaudePromptContent(blocks) {
  const content = [];
  for (const block of blocks || []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      content.push({ type: 'text', text: block.text });
    } else if (
      block?.type === 'image' &&
      typeof block.mimeType === 'string' &&
      typeof block.data === 'string'
    ) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: block.mimeType,
          data: block.data,
        },
      });
    }
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return content;
}

function mapClaudeUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const pick = (key) => (Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] : 0);
  const inputTokens = pick('input_tokens');
  const cachedReadTokens = pick('cache_read_input_tokens');
  const cachedWriteTokens = pick('cache_creation_input_tokens');
  const outputTokens = pick('output_tokens');
  const rawThought = usage.output_tokens_details?.thinking_tokens;
  const thoughtTokens = Number.isSafeInteger(rawThought) && rawThought >= 0 ? rawThought : 0;
  const totalTokens = inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens;
  if (totalTokens === 0 && usage.input_tokens === undefined && usage.output_tokens === undefined) {
    return undefined;
  }
  return {
    inputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    outputTokens,
    thoughtTokens,
    totalTokens,
  };
}

function extractContextWindow(modelUsage, resolvedModelId, modelId) {
  if (!modelUsage || typeof modelUsage !== 'object') return undefined;
  const entries = Object.entries(modelUsage).filter(
    ([, v]) => Number.isSafeInteger(v?.contextWindow) && v.contextWindow > 0,
  );
  if (!entries.length) return undefined;
  for (const key of [resolvedModelId, modelId]) {
    if (typeof key === 'string' && key && Object.hasOwn(modelUsage, key)) {
      const windowSize = modelUsage[key]?.contextWindow;
      if (Number.isSafeInteger(windowSize) && windowSize > 0) return windowSize;
    }
  }
  if (entries.length === 1) return entries[0][1].contextWindow;
  for (const key of [resolvedModelId, modelId]) {
    if (typeof key !== 'string' || !key) continue;
    const lower = key.toLowerCase();
    const matches = entries.filter(([name]) => {
      const candidate = name.toLowerCase();
      return candidate.startsWith(lower) || lower.startsWith(candidate) || candidate.includes(lower);
    });
    if (matches.length === 1) return matches[0][1].contextWindow;
  }
  return undefined;
}

function isAllowedClaudeTool(request, toolNames) {
  if (!request || typeof request.tool_name !== 'string') return false;
  if (!request.tool_name.startsWith(MCP_TOOL_PREFIX)) return false;
  const shortName = request.tool_name.slice(MCP_TOOL_PREFIX.length);
  if (!toolNames.has(shortName)) return false;
  if (request.mcp_server && request.mcp_server.name !== MCP_SERVER_NAME) return false;
  return true;
}

function buildAppendSystemPrompt(system, hasTools) {
  const parts = [];
  if (typeof system === 'string' && system.trim()) parts.push(system);
  if (hasTools) parts.push(WORKSPACE_TOOL_DIRECTIVE);
  return parts.length ? parts.join('\n\n') : undefined;
}

function authRequiredError(hostName, message) {
  const prefix = message ? message + ' ' : '';
  return Object.assign(
    new Error(prefix + 'Sign in to Claude Code on ' + hostName + ' using Pi /login or /remote-model.'),
    { code: 'AUTH_REQUIRED' },
  );
}

function createClaudeAdapter() {
  return function attachClaude(host) {
    let child;
    let profile;
    let opened = false;
    let sessionId;
    let activeModel;
    let activeEffort;
    let thinkingDisabled = false;
    let sessionCost;
    let toolList = [];
    let toolNames = new Set();
    let toolAliases = new Map();
    let catalog = [];
    let catalogById = new Map();
    let resolvedModels = new Map();
    let nextControlId = 0;
    let startingTurn = false;
    let activeTurn;
    let awaitingLoginCode = false;
    let loginUrlSent = false;
    let pendingWorkspaceUpdate;
    let resultQueue = Promise.resolve();
    let scratchReady = false;

    const pendingControls = new Map();
    const toolsInFlight = new Map();

    function writeFrame(frame) {
      if (!child?.stdin || child.stdin.destroyed) return;
      child.stdin.write(JSON.stringify(frame) + '\n');
    }

    function sendControlSuccess(requestId, response) {
      writeFrame({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      });
    }

    function sendControlError(requestId, error) {
      writeFrame({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error },
      });
    }

    function controlRequest(request, onResult) {
      if (host.isClosed()) return Promise.reject(new Error('Connection closed'));
      const requestId = 'pi-ctrl-' + ++nextControlId;
      return new Promise((resolve, reject) => {
        pendingControls.set(requestId, { resolve, reject, onResult });
        writeFrame({ type: 'control_request', request_id: requestId, request });
      });
    }

    function setTools(tools) {
      ({ list: toolList, aliases: toolAliases } = aliasClaudeTools(tools));
      toolNames = new Set(toolList.map((t) => t.name));
    }

    function cancelTool(id) {
      if (!toolsInFlight.has(id)) return;
      toolsInFlight.delete(id);
      host.send({ type: 'cancel_tool', id });
    }

    function handleMcpMessage(controlRequestId, request) {
      if (request.server_name !== MCP_SERVER_NAME) {
        sendControlError(controlRequestId, 'Unknown MCP server: ' + request.server_name);
        return;
      }
      const msg = request.message;
      if (!msg || typeof msg !== 'object') {
        sendControlError(controlRequestId, 'Invalid MCP JSON-RPC message.');
        return;
      }
      if (msg.id === undefined) {
        if (msg.method === 'notifications/cancelled') {
          for (const [id, pending] of [...toolsInFlight]) {
            if (pending.mcpId === msg.params?.requestId) {
              cancelTool(id);
              sendControlSuccess(pending.controlRequestId, {
                mcp_response: {
                  jsonrpc: '2.0',
                  id: pending.mcpId,
                  error: { code: -32800, message: 'Tool request cancelled' },
                },
              });
            }
          }
        }
        sendControlSuccess(controlRequestId, {
          mcp_response: { jsonrpc: '2.0', result: {}, id: 0 },
        });
        return;
      }
      switch (msg.method) {
        case 'initialize': {
          const requestedVersion = msg.params?.protocolVersion;
          sendControlSuccess(controlRequestId, {
            mcp_response: {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: MCP_VERSIONS.includes(requestedVersion)
                  ? requestedVersion
                  : MCP_VERSIONS[0],
                capabilities: { tools: { listChanged: true } },
                serverInfo: { name: MCP_SERVER_NAME, version: '1.0' },
              },
            },
          });
          return;
        }
        case 'ping':
          sendControlSuccess(controlRequestId, {
            mcp_response: { jsonrpc: '2.0', id: msg.id, result: {} },
          });
          return;
        case 'tools/list':
          sendControlSuccess(controlRequestId, {
            mcp_response: { jsonrpc: '2.0', id: msg.id, result: { tools: toolList } },
          });
          return;
        case 'tools/call': {
          const name = msg.params?.name;
          if (!activeTurn || !toolNames.has(name)) {
            sendControlSuccess(controlRequestId, {
              mcp_response: {
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: 'Tool unavailable' },
              },
            });
            return;
          }
          for (const pending of toolsInFlight.values()) {
            if (pending.mcpId === msg.id) {
              sendControlSuccess(controlRequestId, {
                mcp_response: {
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32600, message: 'Duplicate active request ID' },
                },
              });
              return;
            }
          }
          const id = 'pi-remote-model-' + randomUUID();
          toolsInFlight.set(id, { controlRequestId, mcpId: msg.id });
          const args =
            msg.params?.arguments &&
            typeof msg.params.arguments === 'object' &&
            !Array.isArray(msg.params.arguments)
              ? msg.params.arguments
              : {};
          host.send({ type: 'tool', id, name: toolAliases.get(name) ?? name, args });
          return;
        }
        default:
          sendControlSuccess(controlRequestId, {
            mcp_response: {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: 'Unknown MCP method' },
            },
          });
      }
    }

    function handleIncomingControlRequest(message) {
      const requestId = message.request_id;
      const req = message.request;
      if (!requestId || !req || typeof req !== 'object') return;
      if (req.subtype === 'mcp_message') {
        handleMcpMessage(requestId, req);
        return;
      }
      if (req.subtype === 'can_use_tool') {
        const toolUse = req.tool_use_id ? { toolUseID: req.tool_use_id } : {};
        if (activeTurn && isAllowedClaudeTool(req, toolNames)) {
          const updatedInput =
            req.input && typeof req.input === 'object' && !Array.isArray(req.input) ? req.input : {};
          sendControlSuccess(requestId, { behavior: 'allow', updatedInput, ...toolUse });
        } else {
          sendControlSuccess(requestId, {
            behavior: 'deny',
            message: WORKSPACE_TOOL_DIRECTIVE,
            ...toolUse,
          });
        }
        return;
      }
      if (req.subtype === 'elicitation') {
        sendControlSuccess(requestId, { action: 'decline' });
        return;
      }
      sendControlError(requestId, 'Unsupported control request: ' + req.subtype);
    }

    function onStreamMessage(msg) {
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'control_response') {
        const resp = msg.response;
        const pending = pendingControls.get(resp?.request_id);
        if (!pending) return;
        pendingControls.delete(resp.request_id);
        if (resp.subtype === 'error') {
          pending.reject(new Error(resp.error || 'Claude Code control request failed'));
        } else {
          try {
            pending.onResult?.(resp.response);
            pending.resolve(resp.response);
          } catch (error) {
            pending.reject(error);
          }
        }
        return;
      }

      if (msg.type === 'control_request') {
        handleIncomingControlRequest(msg);
        return;
      }

      if (msg.type === 'control_cancel_request') {
        for (const [id, pending] of toolsInFlight) {
          if (pending.controlRequestId === msg.request_id) cancelTool(id);
        }
        return;
      }

      if (msg.type === 'system' && msg.subtype === 'init') {
        if (typeof msg.session_id === 'string' && msg.session_id) sessionId = msg.session_id;
        return;
      }

      if (!activeTurn) return;

      if (msg.type === 'stream_event') {
        if (msg.parent_tool_use_id) return;
        const event = msg.event;
        if (!event || typeof event !== 'object') return;
        if (event.type === 'message_start') {
          activeTurn.currentMessageId = event.message?.id ?? undefined;
          activeTurn.streamedCurrentMessage = false;
          activeTurn.streamedAnonymous = false;
          return;
        }
        if (event.type === 'message_stop') {
          activeTurn.currentMessageId = undefined;
          return;
        }
        if (event.type === 'content_block_delta') {
          const messageId = activeTurn.currentMessageId;
          if (event.delta?.type === 'text_delta' && typeof event.delta.text === 'string' && event.delta.text) {
            activeTurn.streamedCurrentMessage = true;
            if (messageId) activeTurn.streamedMessageIds.add(messageId);
            else activeTurn.streamedAnonymous = true;
            host.send({ type: 'text', text: event.delta.text, messageId });
          } else if (
            event.delta?.type === 'thinking_delta' &&
            typeof event.delta.thinking === 'string' &&
            event.delta.thinking
          ) {
            activeTurn.streamedCurrentMessage = true;
            if (messageId) activeTurn.streamedMessageIds.add(messageId);
            else activeTurn.streamedAnonymous = true;
            host.send({ type: 'thinking', text: event.delta.thinking, messageId });
          }
        }
        return;
      }

      if (msg.type === 'assistant') {
        if (msg.parent_tool_use_id) return;
        if (msg.error === 'authentication_failed' || msg.error === 'oauth_org_not_allowed') {
          activeTurn.authError = msg.error;
        }
        if (msg.error) return;
        const messageId = msg.message?.id ?? undefined;
        // Fallback when partial streaming was not emitted for a message block.
        const alreadyStreamed =
          (messageId && activeTurn.streamedMessageIds.has(messageId)) ||
          (!messageId && activeTurn.streamedCurrentMessage) ||
          activeTurn.streamedAnonymous;
        activeTurn.streamedCurrentMessage = false;
        activeTurn.streamedAnonymous = false;
        if (alreadyStreamed) return;
        if (!Array.isArray(msg.message?.content)) return;
        for (const block of msg.message.content) {
          if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
            host.send({ type: 'thinking', text: block.thinking, messageId });
          } else if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
            host.send({ type: 'text', text: block.text, messageId });
          }
        }
        return;
      }

      if (msg.type === 'result') {
        if (typeof msg.session_id === 'string' && msg.session_id) sessionId = msg.session_id;
        const finished = activeTurn;
        activeTurn = undefined;
        for (const id of [...toolsInFlight.keys()]) cancelTool(id);

        const endCost =
          typeof msg.total_cost_usd === 'number' && Number.isFinite(msg.total_cost_usd) && msg.total_cost_usd >= 0
            ? msg.total_cost_usd
            : undefined;
        let cost;
        if (endCost !== undefined && sessionCost !== undefined && endCost >= sessionCost) {
          cost = endCost - sessionCost;
        }
        sessionCost = endCost;

        const resolvedId = resolvedModels.get(finished.model) ?? finished.model;
        const contextWindow = extractContextWindow(msg.modelUsage, resolvedId, finished.model);
        const usage = mapClaudeUsage(msg.usage);

        if (msg.is_error || (msg.subtype && msg.subtype !== 'success')) {
          const errorDetails = Array.isArray(msg.errors)
            ? msg.errors.filter((x) => typeof x === 'string' && x.trim()).join(' ')
            : '';
          const errMessage =
            errorDetails ||
            (typeof msg.result === 'string' && msg.result.trim()) ||
            'Claude Code turn failed (' + (msg.subtype || 'error') + ').';
          if (msg.subtype === 'error_max_turns' && !msg.is_error) {
            finished.resolve({ reason: 'max_turn_requests', usage, cost, contextWindow });
            return;
          }
          if (
            finished.authError ||
            /not logged in|please run \/login|authentication_failed|invalid api key|oauth_org_not_allowed|oauth\b.*(?:expired|invalid|failed|revoked|required)|oauth token/i.test(
              errMessage,
            )
          ) {
            finished.reject(authRequiredError(profile.host, errMessage));
            return;
          }
          finished.reject(new Error(errMessage));
          return;
        }

        const reason =
          msg.stop_reason === 'max_tokens' || msg.stop_reason === 'model_context_window_exceeded'
            ? 'max_tokens'
            : msg.stop_reason === 'interrupted'
              ? 'cancelled'
              : 'end_turn';
        finished.resolve({ reason, usage, cost, contextWindow });
      }
    }

    function rejectPendingControls(error) {
      for (const pending of pendingControls.values()) pending.reject(error);
      pendingControls.clear();
    }

    async function spawnAndInitialize({ discoverOnly, forkFrom, appendSystemPrompt }) {
      const generatedSessionId = !discoverOnly ? randomUUID() : undefined;
      const args = claudeLaunchArgs(profile, {
        discoverOnly,
        forkFrom,
        sessionId: generatedSessionId,
      });
      if (!host.isRemote && process.platform === 'win32') {
        host.resolveWindowsCommand(profile.command, args);
      }
      if (!host.isRemote && !scratchReady) {
        host.ensureScratch();
        scratchReady = true;
      }

      let suppressExitClose = Boolean(forkFrom);
      const cwd = !host.isRemote ? (discoverOnly ? host.root() : resolveClaudeWorkingDir(host.root())) : undefined;
      let spawned;
      spawned = await host.spawnChild(profile.command, args, {
        captureDiagnostics: true,
        cwd,
        cwdMode: discoverOnly ? 'scratch' : 'state',
        stateSubdir: discoverOnly ? '' : 'claude-cwd',
        onExit: ({ status, outputClosed, diagnostics }) => {
          if (child !== spawned) return;
          const reason = outputClosed
            ? 'Claude Code stream-json output closed.'
            : 'Agent exited (' + status + ')';
          const message = [reason, diagnostics].filter(Boolean).join(' ');
          if (suppressExitClose) {
            rejectPendingControls(new Error(message));
            return;
          }
          host.close(message);
        },
      });
      if (!spawned || host.isClosed()) return;
      child = spawned;
      if (generatedSessionId) sessionId = generatedSessionId;

      createInterface({ input: spawned.stdout }).on('line', (line) => {
        if (child !== spawned) return;
        if (!line.trim()) return;
        try {
          onStreamMessage(JSON.parse(line));
        } catch (e) {
          if (suppressExitClose) {
            rejectPendingControls(e);
            return;
          }
          host.close(
            e instanceof SyntaxError ? 'Invalid Claude Code output: ' + e.message : e.message,
          );
        }
      });

      try {
        const initResp = await controlRequest(
          {
            subtype: 'initialize',
            sdkMcpServers: [MCP_SERVER_NAME],
            ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
          },
          (resp) => {
            if (resp && typeof resp === 'object') suppressExitClose = false;
          },
        );
        if (!initResp || typeof initResp !== 'object') {
          throw new Error('Claude Code did not return an initialize response.');
        }
        suppressExitClose = false;
        return initResp;
      } catch (error) {
        if (suppressExitClose) {
          // Detach and fully terminate the failed fork child before releasing control to fallback.
          if (child === spawned) child = undefined;
          rejectPendingControls(error);
          host.killChild(spawned);
        }
        throw error;
      }
    }

    async function handleResult(m) {
      if (host.isClosed()) return;
      if (m.tools) setTools(m.tools);
      const { workspaceInstructions, ...toolResult } = m.result;
      if (workspaceInstructions !== undefined) {
        pendingWorkspaceUpdate = {
          type: 'text',
          text: workspaceInstructions
            ? 'Updated instructions from the Pi workspace (replace the previous instructions):\n' +
              workspaceInstructions
            : 'The Pi workspace has cleared its previous instructions.',
        };
      }
      const pending = toolsInFlight.get(m.id);
      toolsInFlight.delete(m.id);
      if (pending) {
        if (pendingWorkspaceUpdate) {
          toolResult.content = [...(toolResult.content || []), pendingWorkspaceUpdate];
          pendingWorkspaceUpdate = undefined;
        }
        sendControlSuccess(pending.controlRequestId, {
          mcp_response: {
            jsonrpc: '2.0',
            id: pending.mcpId,
            result: toolResult,
          },
        });
      }
    }

    return {
      async prepare(frame) {
        profile = frame.profile;
        if (!host.isRemote && process.platform === 'win32') {
          host.resolveWindowsCommand(profile.command, ['--version']);
        }
      },

      async login(frame) {
        profile = frame.profile;
        const args = claudeLaunchArgs(profile, { login: true });
        if (!host.isRemote && process.platform === 'win32') {
          host.resolveWindowsCommand(profile.command, args);
        }
        if (!host.isRemote && !scratchReady) {
          host.ensureScratch();
          scratchReady = true;
        }
        child = await host.spawnChild(profile.command, args, {
          captureDiagnostics: false,
          pipeStderr: true,
          onExit: ({ status, outputClosed }) => {
            if (status === 0 && !outputClosed) {
              host.send({ type: 'login_done' });
              return host.close();
            }
            return host.close(
              'Claude Code sign-in failed on ' + profile.host + '. Try signing in again.',
            );
          },
        });
        if (!child || host.isClosed()) return;
        const readLoginLine = (line) => {
          const url = extractClaudeLoginUrl(line);
          if (url && !loginUrlSent) {
            loginUrlSent = true;
            awaitingLoginCode = true;
            host.send({ type: 'login_url', url });
          }
        };
        for (const pipe of [child.stdout, child.stderr]) {
          createInterface({ input: pipe }).on('line', readLoginLine);
        }
      },

      loginCode(frame) {
        if (!awaitingLoginCode) return;
        if (typeof frame.code !== 'string' || !frame.code.trim() || /[\r\n]/.test(frame.code)) {
          throw new Error('Invalid authorization code.');
        }
        awaitingLoginCode = false;
        child.stdin.end(frame.code + '\n');
      },

      async open(frame) {
        if (opened) throw new Error('Session already opened');
        opened = true;
        if (frame.profile) profile = frame.profile;
        if (!profile) throw new Error('Missing peer profile.');
        setTools(frame.tools);

        const discoverOnly = Boolean(frame.discoverCapabilities || frame.refreshCatalog);
        const appendSystemPrompt = buildAppendSystemPrompt(frame.system, toolList.length > 0);

        let initResp;
        let forked = false;
        if (isSafeSessionId(frame.forkFrom) && !discoverOnly) {
          try {
            initResp = await spawnAndInitialize({
              discoverOnly: false,
              forkFrom: frame.forkFrom,
              appendSystemPrompt,
            });
            if (host.isClosed()) return;
            forked = true;
            sessionCost = undefined;
          } catch (error) {
            if (host.isClosed()) return;
            if (
              error &&
              (String(error.code || '').startsWith('SSH_') ||
                error.sshExitStatus !== undefined ||
                error.sshDisconnect)
            ) {
              throw error;
            }
            sessionId = undefined;
            initResp = undefined;
          }
        }
        if (!forked) {
          initResp = await spawnAndInitialize({
            discoverOnly,
            forkFrom: undefined,
            appendSystemPrompt,
          });
          if (host.isClosed()) return;
          sessionCost = 0;
        }

        if (!isClaudeAuthenticated(initResp?.account)) {
          throw authRequiredError(profile.host);
        }

        const models = [];
        const seen = new Set();
        resolvedModels = new Map();
        for (const raw of initResp?.models || []) {
          const mapped = mapClaudeModel(raw);
          if (!mapped || seen.has(mapped.id)) continue;
          seen.add(mapped.id);
          if (typeof raw.resolvedModel === 'string' && raw.resolvedModel.trim()) {
            resolvedModels.set(mapped.id, raw.resolvedModel.trim());
          }
          models.push(mapped);
        }
        if (!models.length) {
          throw new Error(
            'The remote Claude Code agent returned an empty model catalog. Try refreshing again.',
          );
        }
        catalog = models;
        catalogById = new Map(models.map((m) => [m.id, m]));

        host.send({
          type: 'ready',
          hostname: host.hostname(),
          models,
          agentDefault: false,
          systemApplied: Boolean(frame.system),
          forked,
          supportsSteering: false,
          forkSource: discoverOnly ? undefined : sessionId,
        });
      },

      async prompt(m) {
        if (!opened || startingTurn || activeTurn) throw new Error('Invalid turn state');
        const modelInfo = catalogById.get(m.model);
        if (!modelInfo) {
          throw new Error('Model no longer available; refresh the connection in /remote-model.');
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
            const setResp = await controlRequest({ subtype: 'set_model', model: m.model });
            if (host.isClosed()) return;
            activeModel = m.model;
            if (typeof setResp?.model === 'string' && setResp.model.trim()) {
              resolvedModels.set(m.model, setResp.model.trim());
            }
          }

          const effectiveEffort = m.thinking ?? modelInfo.thinking?.current;
          if (effectiveEffort === 'off') {
            if (!thinkingDisabled) {
              await controlRequest({ subtype: 'set_max_thinking_tokens', max_thinking_tokens: 0 });
              if (host.isClosed()) return;
              thinkingDisabled = true;
              activeEffort = 'off';
            }
          } else if (effectiveEffort !== undefined) {
            if (thinkingDisabled) {
              await controlRequest({ subtype: 'set_max_thinking_tokens', max_thinking_tokens: null });
              if (host.isClosed()) return;
              thinkingDisabled = false;
            }
            if (effectiveEffort !== activeEffort) {
              await controlRequest({
                subtype: 'apply_flag_settings',
                settings: { effortLevel: effectiveEffort },
              });
              if (host.isClosed()) return;
              activeEffort = effectiveEffort;
            }
          } else if (thinkingDisabled) {
            await controlRequest({ subtype: 'set_max_thinking_tokens', max_thinking_tokens: null });
            if (host.isClosed()) return;
            thinkingDisabled = false;
            activeEffort = undefined;
          }
          if (effectiveEffort !== undefined) {
            host.send({ type: 'thinking_level', value: effectiveEffort });
          }

          const blocks = Array.isArray(m.prompt) ? [...m.prompt] : [];
          if (pendingWorkspaceUpdate) {
            blocks.unshift(pendingWorkspaceUpdate);
            pendingWorkspaceUpdate = undefined;
          }

          const completed = new Promise((resolve, reject) => {
            activeTurn = {
              model: m.model,
              currentMessageId: undefined,
              streamedCurrentMessage: false,
              streamedAnonymous: false,
              streamedMessageIds: new Set(),
              authError: undefined,
              resolve,
              reject,
            };
          });
          completed.catch(() => {});
          startingTurn = false;

          writeFrame({
            type: 'user',
            message: {
              role: 'user',
              content: mapClaudePromptContent(blocks),
            },
            parent_tool_use_id: null,
            client_composed: true,
          });

          const outcome = await completed;
          if (host.isClosed()) return;
          host.send({
            type: 'done',
            reason: outcome.reason,
            usage: outcome.usage,
            cost: outcome.cost,
            contextWindow: outcome.contextWindow,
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
          allowed: Boolean(activeTurn && toolsInFlight.has(m.id)),
        });
      },

      async steer(m) {
        host.send({ type: 'steer_ack', id: m.id, injected: false });
      },

      onClose(message) {
        if (activeTurn) {
          try {
            writeFrame({
              type: 'control_request',
              request_id: 'pi-ctrl-' + ++nextControlId,
              request: { subtype: 'interrupt' },
            });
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
        rejectPendingControls(err);
        toolsInFlight.clear();
      },
    };
  };
}

module.exports = {
  aliasClaudeTools,
  claudeLaunchArgs,
  createClaudeAdapter,
  extractClaudeLoginUrl,
  extractContextWindow,
  isAllowedClaudeTool,
  isClaudeAuthenticated,
  isSafeSessionId,
  mapClaudeModel,
  mapClaudePromptContent,
  mapClaudeUsage,
  resolveClaudeWorkingDir,
};
