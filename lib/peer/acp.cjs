'use strict';
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');

const initialCatalogWait = 500;
const catalogTimeout = 5000;
const selectionTimeout = 2000;
// These Streamable HTTP revisions use one JSON-RPC message per POST.
const mcpVersions = ['2025-11-25', '2025-06-18'];
const toolListNotification = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
const eventHeaders = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' };

function selectValues(option) {
  return (option?.options ?? []).flatMap((item) => item.options ?? [item]);
}

function configSelector(options, category) {
  return (
    options?.find((o) => o.type === 'select' && o.category === category) ??
    options?.find((o) => o.type === 'select' && o.category == null && o.id === category)
  );
}

function setting(id, options) {
  return options.find(
    (option) =>
      option.id === id &&
      (option.type === 'select' || option.type === 'boolean') &&
      (option.category == null || option.category === 'model_config' || option.category === 'speed'),
  );
}

function parameterValue(option, requested) {
  if (option.type === 'boolean') return typeof requested === 'boolean' ? requested : undefined;
  return selectValues(option).find(({ value }) => {
    if (typeof value !== 'string') return false;
    if (typeof requested === 'boolean') return value === String(requested);
    if (typeof requested !== 'number') return value === requested;
    return value.trim() !== '' && Number(value) === requested;
  })?.value;
}

function tokenCount(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// A model can be reselected after another model was active. Compare the new
// selector against the size at observation time, even across intervening switches.
function checkWindow(windows, model, options) {
  // Usage can precede the first snapshot naming the model.
  if (model && windows.has(undefined)) {
    windows.set(model, windows.get(undefined));
    windows.delete(undefined);
  }
  const observation = windows.get(model);
  if (!observation) return;
  const size = setting('context_size', options)?.currentValue;
  if (size === undefined) return;
  if (observation.usageSize !== undefined && observation.usageSize !== size) windows.delete(model);
  else observation.usageSize = size;
}

// Pi assistant blocks carry text and thinking. Keep resource contents and references
// readable there without fetching a peer URI or putting binary data in the transcript.
function outputText(block) {
  switch (block?.type) {
    case 'text':
      return block.text;
    case 'resource_link':
      return [block.title || block.name, block.uri, block.description].filter(Boolean).join('\n');
    case 'resource': {
      const resource = block.resource;
      if (!resource) return;
      return typeof resource.text === 'string'
        ? resource.uri + '\n' + resource.text
        : '[Binary resource' +
            (resource.mimeType ? ' (' + resource.mimeType + ')' : '') +
            '] ' +
            resource.uri;
    }
    case 'image':
    case 'audio':
      return '[' + block.type + ' (' + block.mimeType + ')]' + (block.uri ? ' ' + block.uri : '');
  }
}

function usd(cost) {
  if (cost?.currency === 'USD' && Number.isFinite(cost.amount) && cost.amount >= 0) return cost.amount;
}

function acceptsEvents(req) {
  return (req.headers.accept ?? '').split(',').some((range) => {
    const [type, ...params] = range
      .toLowerCase()
      .split(';')
      .map((part) => part.trim());
    return type === 'text/event-stream' && !params.some((p) => /^q\s*=\s*0(?:\.0*)?$/.test(p));
  });
}

function eventData(message) {
  return 'event: message\ndata: ' + JSON.stringify(message) + '\n\n';
}

function createAcpAdapter(hooks = {}) {
  const requireHttpMcp = hooks.requireHttpMcp !== false;
  const requireModelCatalog = hooks.requireModelCatalog === true;
  const allowImplicitDefault = hooks.allowImplicitDefault !== false;
  const discoveryUsageTimeoutMs = hooks.discoveryUsageTimeoutMs ?? initialCatalogWait;

  return function attachAcp(host) {
    let child, server, session, profile, initialization, selector, currentModel, thoughtSelector;
    let hasLegacySelector = false;
    let advertisedDefault = false;
    let configRevision = 0;
    let openingSessions;
    let effortOverride;
    let firstPromptCatalogDeadline;
    let selectingModel = false;
    let resultQueue = Promise.resolve();
    let configOptions = [];
    let sessionCost;
    let catalog = [];
    let toolList = [];
    let toolNames = new Set();
    let prefixedToolNames = new Set();
    let pendingWorkspaceUpdate;
    let promptModel;
    let nextId = 0;
    let toolEvents;
    let toolListChanged = false;

    const modelWaiters = new Set();
    const contextWindows = new Map();
    const parameterOverrides = new Map();
    const calls = new Map();
    const toolsInFlight = new Map();
    const piToolNames = new Map();
    const secret = randomUUID();

    function notifyModelWaiters() {
      for (const wake of [...modelWaiters]) wake();
    }

    function writeAcp(data) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
    }

    function rpc(method, params, onResult) {
      if (host.isClosed()) return Promise.reject(new Error('Connection closed'));
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        calls.set(id, { resolve, reject, onResult });
        writeAcp({ id, method, params });
      });
    }

    function modelMismatch(requested) {
      return new Error(
        'Requested model "' +
          requested +
          '", but the remote agent reports ' +
          (currentModel ? '"' + currentModel + '"' : 'no selected model') +
          '.',
      );
    }

    function currentSetting(id) {
      return setting(id, configOptions);
    }

    function outputSetting() {
      return (
        currentSetting('max_output_tokens') ??
        currentSetting('max_tokens') ??
        currentSetting('max_completion_tokens')
      );
    }

    function verifyParameters(applied, duringPrompt = false) {
      for (const [id, value] of applied) {
        if (currentSetting(id)?.currentValue === value) continue;
        if (duringPrompt) throw new Error('The remote agent changed the requested ' + id + ' during the prompt.');
        throw new Error('The remote agent did not confirm ' + id + ' = ' + value);
      }
    }

    function parameterOption(id) {
      const option = id === 'max_output_tokens' ? outputSetting() : currentSetting(id);
      if (![selector, thoughtSelector, configSelector(configOptions, 'mode')].includes(option)) return option;
    }

    // Effort and sampling can change which settings the agent offers.
    // Remember requested options as they appear so a later change cannot silently drop one.
    function advertisedParameters(parameters, advertised = new Set()) {
      for (const id of Object.keys(parameters ?? {})) {
        if (parameterOption(id)) advertised.add(id);
      }
      return advertised;
    }

    function applyConfigOptions(options) {
      if (!Array.isArray(options)) throw new Error('The agent did not return its configuration options.');
      configOptions = options;
      thoughtSelector = configSelector(options, 'thought_level');
      const model = configSelector(options, 'model');
      checkWindow(contextWindows, model ? model.currentValue : currentModel, options);
      if (promptModel?.thinking !== undefined && thoughtSelector?.currentValue !== promptModel.thinking)
        throw new Error('The remote agent changed the requested thinking level during the prompt.');
      if (promptModel?.parameters) verifyParameters(promptModel.parameters, true);
      // An unrelated configuration update does not change a legacy or default model.
      configRevision++;
      if (!model && !selector) {
        notifyModelWaiters();
        return;
      }
      selector = model;
      currentModel = model?.currentValue;
      catalog = selectValues(model).map((o) => ({ id: o.value, name: o.name ?? o.value }));
      notifyModelWaiters();
      if (promptModel) {
        if (promptModel.id && currentModel !== promptModel.id) throw modelMismatch(promptModel.id);
        // A default turn can receive its first concrete model identity after it starts.
        promptModel.id = currentModel;
      }
    }

    // Both the initial catalog and selection acknowledgments can arrive as notifications.
    function waitForModelSnapshot(timeout, matches) {
      if (host.isClosed() || (timeout !== undefined && timeout <= 0)) return;
      return new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          modelWaiters.delete(onUpdate);
          resolve();
        };
        const onUpdate = () => {
          if (host.isClosed() || matches()) finish();
        };
        const timer = timeout === undefined ? undefined : setTimeout(finish, timeout).unref();
        modelWaiters.add(onUpdate);
      });
    }

    async function setSelection(kind, value, option) {
      const timer = setTimeout(
        () => host.close('The remote agent did not confirm requested ' + kind + ' "' + value + '".'),
        selectionTimeout,
      ).unref();
      try {
        if (option) {
          const before = configRevision;
          const answer = await rpc(
            'session/set_config_option',
            {
              sessionId: session,
              configId: option.id,
              value,
              ...(option.type === 'boolean' ? { type: 'boolean' } : {}),
            },
            (result) => {
              if (result?.configOptions !== undefined) applyConfigOptions(result.configOptions);
            },
          );
          if (!host.isClosed() && answer?.configOptions === undefined && before === configRevision)
            await waitForModelSnapshot(undefined, () => configRevision !== before);
        } else {
          await rpc('session/set_model', { sessionId: session, modelId: value }, () => {
            if (!selector) currentModel = value;
          });
        }
        if (host.isClosed()) return;
        if (kind === 'model') {
          if (currentModel !== value) throw modelMismatch(value);
          parameterOverrides.clear();
          effortOverride = undefined;
        }
        if (
          kind !== 'model' &&
          kind !== 'thinking level' &&
          configOptions.find((o) => o.id === option.id)?.currentValue !== value
        )
          throw new Error('The remote agent did not confirm ' + kind + ' = ' + value);
        if (kind === 'thinking level' && thoughtSelector?.currentValue !== value)
          throw new Error('The remote agent did not confirm requested thinking level "' + value + '".');
      } finally {
        clearTimeout(timer);
      }
    }

    async function applyEffort(requested) {
      if (requested === undefined) {
        if (
          effortOverride &&
          thoughtSelector?.id === effortOverride.id &&
          thoughtSelector.currentValue === effortOverride.applied
        ) {
          const original = effortOverride.original;
          effortOverride = undefined;
          if (selectValues(thoughtSelector).some((o) => o.value === original)) {
            await setSelection('thinking level', original, thoughtSelector);
          }
        } else {
          effortOverride = undefined;
        }
        return;
      }
      if (thoughtSelector?.currentValue !== requested) {
        if (!selectValues(thoughtSelector).some((o) => o.value === requested))
          throw new Error(
            'Thinking level "' +
              requested +
              '" is unavailable for this model. Refresh the connection in /remote-model.',
          );
        const original =
          effortOverride?.id === thoughtSelector.id && effortOverride.applied === thoughtSelector.currentValue
            ? effortOverride.original
            : thoughtSelector.currentValue;
        await setSelection('thinking level', requested, thoughtSelector);
        if (!host.isClosed() && thoughtSelector) {
          effortOverride = original === requested ? undefined : { id: thoughtSelector.id, original, applied: requested };
        }
      }
    }

    async function applyParameters(parameters, advertised) {
      advertisedParameters(parameters, advertised);
      for (const [key, prior] of parameterOverrides) {
        const option = currentSetting(prior.id);
        if (option?.currentValue !== prior.applied) {
          // A change of effort supplied a new default.
          parameterOverrides.delete(key);
        } else if (parameters?.[key] === undefined) {
          await setSelection(key, prior.original, option);
          if (host.isClosed()) return new Map();
          advertisedParameters(parameters, advertised);
          parameterOverrides.delete(key);
        }
      }
      const applied = new Map();
      // Set iteration includes options exposed by an earlier selection.
      for (const id of advertised) {
        const requested = parameters[id];
        const option = parameterOption(id);
        if (!option) throw new Error('The remote agent did not confirm ' + id + ' = ' + requested);
        const value = parameterValue(option, requested);
        if (value === undefined) throw new Error('Unsupported ' + id + ' value: ' + requested);
        if (option.currentValue !== value) {
          const original = parameterOverrides.get(id)?.original ?? option.currentValue;
          await setSelection(id, value, option);
          if (host.isClosed()) return new Map();
          advertisedParameters(parameters, advertised);
          parameterOverrides.set(id, { id: option.id, original, applied: value });
        }
        applied.set(option.id, value);
      }
      verifyParameters(applied);
      return applied;
    }

    function contextWindow() {
      return contextWindows.get(currentModel)?.contextWindow ?? tokenCount(currentSetting('context_size')?.currentValue);
    }

    function modelCapabilities() {
      const result = {};
      const context = contextWindow();
      if (context) result.contextWindow = context;
      const output = selectValues(outputSetting()).map((o) => tokenCount(o.value));
      if (output.length && output.every((n) => n !== undefined)) result.maxTokens = Math.max(...output);
      if (thoughtSelector) {
        const options = selectValues(thoughtSelector).map(({ value, name }) => ({
          value,
          ...(typeof name === 'string' ? { name } : {}),
        }));
        if (
          options.every((o) => typeof o.value === 'string' && o.value.trim().length > 0) &&
          options.some((o) => o.value === thoughtSelector.currentValue)
        )
          result.thinking = { current: thoughtSelector.currentValue, options };
      }
      return result;
    }

    // Permission requests contain ToolCallUpdate, which may repeat only the ID.
    function recordToolCallIdentity(tool, initial = false) {
      if (typeof tool?.toolCallId !== 'string') return;
      const identities = promptModel.toolCalls;
      if (tool.status === 'completed' || tool.status === 'failed') {
        identities.delete(tool.toolCallId);
        return;
      }
      const identity = (!initial && identities.get(tool.toolCallId)) || {};
      if (tool.name != null) identity.name = tool.name;
      if (tool._meta?.is_mcp_tool_call !== undefined) identity.codexMcp = tool._meta.is_mcp_tool_call === true;
      if (tool.rawInput != null) {
        // rawInput is replaced as a whole. Keep only the MCP routing fields.
        identity.server = tool.rawInput.ServerName;
        identity.tool = tool.rawInput.ToolName;
        identity.codexServer = tool.rawInput.server;
        identity.codexTool = tool.rawInput.tool;
      }
      identities.set(tool.toolCallId, identity);
      return identity;
    }

    function isWorkspaceToolCall(tool, codexApproval = false) {
      const identity = recordToolCallIdentity(tool, false);
      if (!identity) return false;
      const hasRoute = identity.server !== undefined || identity.tool !== undefined;
      if (hasRoute && (identity.server !== 'pi_workspace' || !toolNames.has(identity.tool))) return false;
      // codex-acp can also correlate ordinary elicitation with the same running tool.
      if (
        identity.codexMcp &&
        (!codexApproval || identity.codexServer !== 'pi_workspace' || !toolNames.has(identity.codexTool))
      )
        return false;
      const named = identity.name !== undefined && prefixedToolNames.has(identity.name);
      if (named) {
        const shortName = identity.name.startsWith('mcp__pi_workspace__')
          ? identity.name.slice('mcp__pi_workspace__'.length)
          : identity.name.slice('mcp_pi_workspace_'.length);
        if (hasRoute && identity.tool !== shortName) return false;
        if (identity.codexMcp && identity.codexTool !== shortName) return false;
        return true;
      }
      const wrapper = identity.name === undefined || identity.name === 'call_mcp_tool';
      return (
        (hasRoute || identity.codexMcp) &&
        wrapper &&
        (!hasRoute || !identity.codexMcp || identity.tool === identity.codexTool)
      );
    }

    function setTools(tools) {
      const { list, aliases } = hooks.aliasTools ? hooks.aliasTools(tools) : { list: tools, aliases: new Map() };
      piToolNames.clear();
      for (const [alias, original] of aliases) piToolNames.set(alias, original);
      toolList = list;
      toolNames = new Set(list.map((tool) => tool.name));
      prefixedToolNames = new Set();
      for (const tool of list) {
        prefixedToolNames.add('mcp_pi_workspace_' + tool.name);
        prefixedToolNames.add('mcp__pi_workspace__' + tool.name);
      }
    }

    function notifyToolListChanged() {
      if (toolListChanged && toolEvents && !toolEvents.destroyed && !toolEvents.writableNeedDrain) {
        toolListChanged = false;
        toolEvents.write(eventData(toolListNotification));
      }
    }

    function sendMcpResult(res, id, data) {
      const message = { jsonrpc: '2.0', id, ...data };
      // A client can receive notifications on its tool response without opening a GET stream.
      if (toolListChanged && res.acceptsToolEvents) {
        toolListChanged = false;
        res.writeHead(200, eventHeaders);
        return res.end(eventData(toolListNotification) + eventData(message));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(message));
    }

    function cancelTool(id) {
      const res = toolsInFlight.get(id);
      if (!res) return;
      toolsInFlight.delete(id);
      host.send({ type: 'cancel_tool', id });
      if (!res.destroyed && !res.writableEnded) {
        sendMcpResult(res, res.toolRequestId, { error: { code: -32800, message: 'Tool request cancelled' } });
      }
    }

    async function onHttp(req, res) {
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== 'http://' + req.socket.localAddress + ':' + req.socket.localPort) {
        return res.writeHead(403).end('Invalid MCP request origin.');
      }
      if (req.url !== '/' + secret) return res.writeHead(404).end();
      const version = req.headers['mcp-protocol-version'];
      if (version !== undefined && !mcpVersions.includes(version)) {
        return res.writeHead(400).end('Unsupported MCP protocol version.');
      }
      if (req.method === 'GET') {
        if (!acceptsEvents(req)) return res.writeHead(406).end();
        if (toolEvents && !toolEvents.destroyed) return res.writeHead(409).end('MCP event stream already open.');
        toolEvents = res;
        res.once('close', () => {
          if (toolEvents === res) toolEvents = undefined;
        });
        res.on('drain', notifyToolListChanged);
        res.writeHead(200, eventHeaders).flushHeaders();
        notifyToolListChanged();
        return;
      }
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'GET, POST' }).end();
      let size = 0;
      const parts = [];
      for await (const chunk of req) {
        if ((size += chunk.length) > 8 * 1024 * 1024) {
          req.resume();
          return res.writeHead(413, { Connection: 'close' }).end();
        }
        parts.push(chunk);
      }
      const rawBody = parts.length === 1 ? parts[0].toString() : Buffer.concat(parts).toString();
      const m = JSON.parse(rawBody);
      if (!m || typeof m !== 'object' || Array.isArray(m)) {
        return res.writeHead(400).end('Expected a single JSON-RPC message.');
      }
      if (m.id === undefined) {
        if (m.method === 'notifications/cancelled') {
          for (const [id, pending] of toolsInFlight) {
            if (pending.toolRequestId === m.params?.requestId) cancelTool(id);
          }
        }
        return res.writeHead(202).end();
      }
      switch (m.method) {
        case 'initialize':
          return sendMcpResult(res, m.id, {
            result: {
              protocolVersion: mcpVersions.includes(m.params.protocolVersion)
                ? m.params.protocolVersion
                : mcpVersions[0],
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: 'pi_workspace', version: '1.0' },
            },
          });
        case 'ping':
          return sendMcpResult(res, m.id, { result: {} });
        case 'tools/list':
          toolListChanged = false;
          return sendMcpResult(res, m.id, { result: { tools: toolList } });
        case 'tools/call': {
          res.acceptsToolEvents = acceptsEvents(req);
          const name = m.params?.name;
          if (!promptModel || !toolNames.has(name))
            return sendMcpResult(res, m.id, { error: { code: -32602, message: 'Tool unavailable' } });
          for (const pending of toolsInFlight.values()) {
            if (pending.toolRequestId === m.id)
              return sendMcpResult(res, m.id, { error: { code: -32600, message: 'Duplicate active request ID' } });
          }
          hooks.resetStepWarning?.();
          const id = 'pi-remote-model-' + randomUUID();
          toolsInFlight.set(id, res);
          res.once('close', () => cancelTool(id));
          res.toolRequestId = m.id;
          host.send({ type: 'tool', id, name: piToolNames.get(name) ?? name, args: m.params.arguments || {} });
          return;
        }
        default:
          return sendMcpResult(res, m.id, { error: { code: -32601, message: 'Unknown MCP method' } });
      }
    }

    function onAcp(message) {
      if (!message.method) {
        const pending = calls.get(message.id);
        if (!pending) return;
        calls.delete(message.id);
        if (message.error) {
          const base = new Error(message.error.message || 'ACP request failed');
          const decorated = hooks.decorateError ? hooks.decorateError(base, message.error, profile) : base;
          pending.reject(decorated);
        } else {
          try {
            // Apply snapshots in wire order, including notifications in this same stdout read.
            pending.onResult?.(message.result);
            pending.resolve(message.result);
          } catch (error) {
            pending.reject(error);
          }
        }
        return;
      }
      if (message.method === 'session/update') {
        const sessionId = message.params?.sessionId;
        if (!sessionId) return;
        const u = message.params.update;
        if (openingSessions && ['config_option_update', 'usage_update'].includes(u?.sessionUpdate)) {
          const early = openingSessions.get(sessionId) ?? { windows: new Map() };
          if (u.sessionUpdate === 'config_option_update') {
            if (Array.isArray(u.configOptions)) {
              early.model = configSelector(u.configOptions, 'model')?.currentValue;
              checkWindow(early.windows, early.model, u.configOptions);
            }
            early.config = u.configOptions;
          } else {
            if (Number.isSafeInteger(u.size) && u.size > 0) {
              const usageSize = Array.isArray(early.config)
                ? setting('context_size', early.config)?.currentValue
                : undefined;
              early.windows.set(early.model, { contextWindow: u.size, usageSize });
            }
            if (u.cost != null) early.cost = u.cost;
          }
          openingSessions.set(sessionId, early);
          return;
        }
        if (sessionId !== session) return;
        if (u?.sessionUpdate === 'usage_update') {
          if (Number.isSafeInteger(u.size) && u.size > 0) {
            contextWindows.set(currentModel, {
              contextWindow: u.size,
              usageSize: currentSetting('context_size')?.currentValue,
            });
            notifyModelWaiters();
          }
          if (promptModel) {
            promptModel.cost = usd(u.cost);
            host.send({ type: 'usage_update', used: u.used, size: u.size, cost: u.cost });
          } else if (u.cost != null) sessionCost = usd(u.cost);
          return;
        }
        if (u?.sessionUpdate === 'config_option_update') {
          applyConfigOptions(u.configOptions);
          return;
        }
        if (!promptModel) return;
        if (u?.sessionUpdate === 'plan') host.send({ type: 'plan', entries: u.entries });
        if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
          recordToolCallIdentity(u, u.sessionUpdate === 'tool_call');
          host.send({
            type: 'tool_update',
            toolCallId: u.toolCallId,
            title: u.title,
            name: u.name,
            status: u.status,
            rawInput: u.rawInput,
          });
        }
        hooks.onSessionUpdate?.(u);
        if (u?.sessionUpdate === 'agent_message_chunk' || u?.sessionUpdate === 'agent_thought_chunk') {
          const text = outputText(u.content);
          if (text) {
            host.send({
              type: u.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking',
              text,
              messageId: u.messageId ?? undefined,
              standalone: u.content.type === 'text' ? undefined : true,
            });
          }
        }
      } else if (message.id !== undefined) {
        if (message.method === 'session/request_permission') {
          const option =
            promptModel &&
            message.params?.sessionId === session &&
            isWorkspaceToolCall(
              message.params.toolCall,
              message.params._meta?.is_mcp_tool_approval === true,
            ) &&
            message.params.options?.find((x) => x.kind === 'allow_once');
          writeAcp({
            id: message.id,
            result: {
              outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
            },
          });
        } else {
          writeAcp({
            id: message.id,
            error: { code: -32601, message: 'Use the pi_workspace MCP server for project operations.' },
          });
        }
      }
    }

    async function initialize(agentProfile, login = false, skipVersionCheck = false) {
      profile = agentProfile;
      if (login && !hooks.attachLogin) {
        throw new Error('This agent does not support remote login.');
      }
      const args = hooks.spawnArgs ? hooks.spawnArgs(profile, { login }) : profile.args || [];
      if (!host.isRemote && process.platform === 'win32') {
        host.resolveWindowsCommand(profile.command, args);
      }
      if (!host.isRemote) {
        host.ensureScratch();
      }
      const spawnExtras = hooks.remoteSpawnOptions
        ? hooks.remoteSpawnOptions(profile, { login, skipVersionCheck })
        : {};

      if (!login) {
        server = http.createServer((req, res) =>
          onHttp(req, res).catch(() => {
            if (!res.headersSent) res.writeHead(400);
            res.end();
          }),
        );
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', resolve);
        });
        if (host.isClosed()) {
          server.close();
          return;
        }
      }

      child = await host.spawnChild(profile.command, args, {
        ...spawnExtras,
        reversePort: server?.address()?.port,
        captureDiagnostics: !login,
        pipeStderr: Boolean(login),
        onExit: login
          ? (info) => hooks.onLoginExit(profile, info, host)
          : ({ status, outputClosed, diagnostics }) => {
              const reason = outputClosed
                ? 'ACP protocol output closed.'
                : 'Agent exited (' + status + ')';
              host.close([reason, diagnostics].filter(Boolean).join(' '));
            },
      });
      if (!child || host.isClosed()) return;

      if (login) {
        hooks.attachLogin(child, host);
        return;
      }

      createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          onAcp(JSON.parse(line));
        } catch (e) {
          host.close(e instanceof SyntaxError ? 'Invalid ACP output: ' + e.message : e.message);
        }
      });

      const init = await rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: { session: { configOptions: { boolean: {} } } },
        clientInfo: { name: 'pi-remote-model', version: host.clientVersion },
      });
      if (init.protocolVersion !== 1) throw new Error('Agent does not support ACP v1');
      if (requireHttpMcp && !init.agentCapabilities?.mcpCapabilities?.http) {
        throw new Error('Custom ACP agent must support HTTP MCP.');
      }
      return init;
    }

    async function handleResult(m) {
      if (host.isClosed()) return;
      if (m.tools) {
        setTools(m.tools);
        toolListChanged = true;
        notifyToolListChanged();
      }
      if (promptModel && toolsInFlight.size > 0 && (m.thinking !== undefined || m.parameters)) {
        const active = promptModel;
        const advertised = advertisedParameters(m.parameters);
        // An effort change can temporarily reset sampling options before we reapply them.
        const clearedParameters = Boolean(m.parameters);
        if (clearedParameters) active.parameters = undefined;
        if (m.thinking !== undefined) {
          const requestedThinking = m.thinking === null ? undefined : m.thinking;
          if (requestedThinking === undefined) {
            active.thinking = undefined;
            const before = thoughtSelector?.currentValue;
            await applyEffort(undefined);
            if (host.isClosed()) return;
            if (promptModel === active && thoughtSelector && thoughtSelector.currentValue !== before) {
              host.send({ type: 'thinking_level', value: thoughtSelector.currentValue });
            }
          } else if (requestedThinking !== thoughtSelector?.currentValue) {
            active.thinking = undefined;
            await applyEffort(requestedThinking);
            if (host.isClosed()) return;
            if (promptModel === active) {
              active.thinking = requestedThinking;
              host.send({ type: 'thinking_level', value: requestedThinking });
            }
          } else {
            active.thinking = requestedThinking;
          }
        }
        if (clearedParameters && promptModel === active) {
          active.parameters = await applyParameters(m.parameters, advertised);
          if (host.isClosed()) return;
        }
      }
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
      const res = toolsInFlight.get(m.id);
      toolsInFlight.delete(m.id);
      if (res && !res.destroyed && !res.writableEnded) {
        if (pendingWorkspaceUpdate) {
          toolResult.content.push(pendingWorkspaceUpdate);
          pendingWorkspaceUpdate = undefined;
        }
        sendMcpResult(res, res.toolRequestId, { result: toolResult });
      }
    }

    return {
      async prepare(frame) {
        initialization = initialize(frame.profile, false, frame.skipVersionCheck === true);
        await initialization;
      },

      async login(frame) {
        await initialize(frame.profile, true);
      },

      loginCode(frame) {
        hooks.submitLoginCode?.(frame.code, child);
      },

      async open(frame) {
        const init = await (initialization ?? initialize(frame.profile, false, frame.skipVersionCheck === true));
        if (host.isClosed()) return;
        if (openingSessions || session) throw new Error('Session already opened');
        setTools(frame.tools);
        // Config updates are complete snapshots. Before the reply identifies our session,
        // keep just the latest for each candidate and discard them when the session opens.
        openingSessions = new Map();
        const capabilities = init.agentCapabilities;
        const nativeSystem = Boolean(frame.system && capabilities?.sessionCapabilities?.systemPrompt);
        const { meta, systemApplied: hookSystemApplied } = hooks.sessionMeta
          ? hooks.sessionMeta(frame, capabilities, nativeSystem)
          : { meta: undefined, systemApplied: false };
        const sessionParams = {
          cwd: host.root(),
          mcpServers: [
            {
              type: 'http',
              name: 'pi_workspace',
              url: 'http://127.0.0.1:' + host.remotePort(server.address().port) + '/' + secret,
              headers: [],
            },
          ],
          ...(nativeSystem
            ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: frame.system }] } }
            : {}),
          ...(meta && Object.keys(meta).length ? { _meta: meta } : {}),
        };
        const onOpen = (opened, isFork = false) => {
          session = opened.sessionId;
          if (!session) throw new Error('Agent did not open an ACP session');
          const early = openingSessions.get(session);
          openingSessions = undefined;
          if (opened.configOptions) applyConfigOptions(opened.configOptions);
          else if (!opened.models && early?.config !== undefined) applyConfigOptions(early.config);
          if (!catalog.length && opened.models?.availableModels?.length) {
            hasLegacySelector = true;
            selector = undefined;
            currentModel = opened.models.currentModelId;
            catalog = opened.models.availableModels.map((o) => ({ id: o.modelId, name: o.name ?? o.modelId }));
          }
          if (!selector && !hasLegacySelector) currentModel = opened.models?.currentModelId;
          if (early) {
            for (const [model, observation] of early.windows) contextWindows.set(model, observation);
            checkWindow(contextWindows, currentModel, configOptions);
          }
          // Forks can inherit an existing bill. Only a fresh session starts at a known zero.
          sessionCost = early?.cost != null ? usd(early.cost) : undefined;
          if (!isFork && early?.cost == null) sessionCost = 0;
        };
        let opened;
        let forked = false;
        if (frame.forkFrom && capabilities?.sessionCapabilities?.fork) {
          try {
            opened = await rpc('session/fork', { ...sessionParams, sessionId: frame.forkFrom }, (res) => {
              if (res.sessionId === frame.forkFrom) throw new Error('The agent did not create an independent fork.');
              onOpen(res, true);
            });
            forked = true;
          } catch (error) {
            if (host.isClosed() || session) throw error;
            openingSessions.clear();
          }
        }
        if (!forked) opened = await rpc('session/new', sessionParams, onOpen);
        if (frame.refreshCatalog) {
          // ACP has no final-catalog marker. Even a populated selector can gain or
          // lose models, so an explicit refresh samples the full bounded window.
          await waitForModelSnapshot(catalogTimeout, () => false);
        } else if (!catalog.length) {
          firstPromptCatalogDeadline = performance.now() + catalogTimeout;
          const hasCatalog = () => catalog.length > 0;
          await waitForModelSnapshot(initialCatalogWait, hasCatalog);
          if (!host.isClosed() && !hasCatalog() && (requireModelCatalog || selector || opened.models?.availableModels))
            await waitForModelSnapshot(firstPromptCatalogDeadline - performance.now(), hasCatalog);
        }
        if (host.isClosed()) return;
        if (
          frame.discoverCapabilities &&
          !frame.refreshCatalog &&
          (catalog.length || !requireModelCatalog) &&
          !contextWindow()
        ) {
          await waitForModelSnapshot(discoveryUsageTimeoutMs, () => contextWindow() !== undefined);
        }
        if (host.isClosed()) return;
        let models = catalog;
        if (!models.length && allowImplicitDefault && !selector && !opened.models?.availableModels) {
          if (currentModel) {
            catalog = [{ id: currentModel, name: currentModel }];
            models = catalog;
          } else {
            advertisedDefault = true;
            models = [{ id: 'default', name: init.agentInfo?.name || 'Default' }];
          }
        }
        if (!models.length)
          throw new Error('The remote agent returned an empty model catalog. Try refreshing again.');
        const image = init.agentCapabilities?.promptCapabilities?.image === true;
        const initial = currentModel;
        const inspectModels =
          frame.discoverCapabilities && (selector || hasLegacySelector) && models.some((m) => m.id === initial);
        const featuresById = new Map();
        // Inspect the already-active model first to avoid a redundant round-trip switch.
        const probeOrder = inspectModels
          ? [...models.filter((m) => m.id === initial), ...models.filter((m) => m.id !== initial)]
          : models;
        const usageDeadline = performance.now() + catalogTimeout;
        for (const model of probeOrder) {
          if (host.isClosed()) return;
          if (inspectModels && currentModel !== model.id) {
            await setSelection('model', model.id, selector);
            if (host.isClosed()) return;
            if (!contextWindow()) {
              await waitForModelSnapshot(
                Math.min(initialCatalogWait, usageDeadline - performance.now()),
                () => contextWindow() !== undefined,
              );
              if (host.isClosed()) return;
            }
          }
          const features = currentModel === model.id || advertisedDefault ? modelCapabilities() : {};
          if (image) features.image = true;
          featuresById.set(model.id, features);
        }
        const annotated = models.map((model) => ({ ...model, ...featuresById.get(model.id) }));
        if (host.isClosed()) return;
        if (inspectModels && frame.restoreModel !== false && currentModel !== initial) {
          await setSelection('model', initial, selector);
          if (host.isClosed()) return;
        }
        host.send({
          type: 'ready',
          hostname: host.hostname(),
          models: annotated,
          agentDefault: advertisedDefault,
          systemApplied: Boolean(nativeSystem || hookSystemApplied),
          forked,
          supportsSteering: init._meta?.steering?.supported === true,
          forkSource: capabilities?.sessionCapabilities?.fork ? session : undefined,
        });
      },

      async prompt(m) {
        if (!session || selectingModel || promptModel) throw new Error('Invalid turn state');
        // Discovery and prompting open independent sessions. Keep the meaning of a saved
        // default even if this agent publishes its selector on a different schedule.
        const legacyDefault =
          profile.agentDefault === undefined &&
          advertisedDefault &&
          (!profile.models || (profile.models.length === 1 && profile.models[0].id === 'default'));
        const useDefault =
          allowImplicitDefault && m.model === 'default' && (profile.agentDefault === true || legacyDefault);
        selectingModel = true;
        const hasRequestedModel = () => catalog.some((v) => v.id === m.model);
        if (!useDefault && !hasRequestedModel()) {
          const remaining =
            firstPromptCatalogDeadline === undefined
              ? catalogTimeout
              : firstPromptCatalogDeadline - performance.now();
          await waitForModelSnapshot(remaining, hasRequestedModel);
          if (host.isClosed()) return;
          if (!hasRequestedModel())
            throw new Error('Model no longer available; refresh the connection in /remote-model.');
        }
        firstPromptCatalogDeadline = undefined;
        if (!useDefault && m.model !== currentModel && (selector || hasLegacySelector)) {
          await setSelection('model', m.model, selector);
          if (host.isClosed()) return;
          if (currentModel !== m.model || !hasRequestedModel()) throw modelMismatch(m.model);
        }
        const advertised = advertisedParameters(m.parameters);
        await applyEffort(m.thinking);
        if (host.isClosed()) return;
        const parameters = await applyParameters(m.parameters, advertised);
        if (host.isClosed()) return;
        if (m.thinking !== undefined && thoughtSelector?.currentValue !== m.thinking)
          throw new Error('The remote agent did not confirm requested thinking level "' + m.thinking + '".');
        // A later effort or sampling change can withdraw the model selector entirely.
        // Only the agent-default route may proceed without a confirmed identity.
        if (!useDefault && currentModel !== m.model) throw modelMismatch(m.model);
        selectingModel = false;
        promptModel = {
          thinking: m.thinking,
          parameters,
          id: useDefault ? currentModel : m.model,
          toolCalls: new Map(),
        };
        if (thoughtSelector) host.send({ type: 'thinking_level', value: thoughtSelector.currentValue });
        hooks.resetStepWarning?.();
        // A withdrawn MCP request could not carry the update. Apply it to the next prompt.
        if (pendingWorkspaceUpdate) {
          m.prompt.unshift(pendingWorkspaceUpdate);
          pendingWorkspaceUpdate = undefined;
        }
        let completedWindow;
        let cost;
        const answer = await rpc('session/prompt', { sessionId: session, prompt: m.prompt }, () => {
          completedWindow = contextWindow();
          const endCost = promptModel.cost;
          if (endCost !== undefined && sessionCost !== undefined && endCost >= sessionCost) cost = endCost - sessionCost;
          // Without a closing snapshot the next cumulative difference could span two prompts.
          sessionCost = endCost;
          promptModel = undefined;
        });
        for (const id of toolsInFlight.keys()) cancelTool(id);
        const warning = hooks.checkTerminalWarning?.(answer.stopReason);
        host.send({
          type: 'done',
          reason: answer.stopReason,
          usage: answer.usage,
          cost,
          contextWindow: completedWindow,
          warning,
        });
      },

      toolResult(m) {
        const task = resultQueue.then(() => handleResult(m));
        resultQueue = task.catch(() => {});
        return task;
      },

      admitTool(m) {
        const res = toolsInFlight.get(m.id);
        host.send({
          type: 'tool_admission',
          id: m.id,
          allowed: Boolean(promptModel && res && !res.destroyed && !res.writableEnded),
        });
      },

      async steer(m) {
        let injected = false;
        const expectedIds = new Set(Array.isArray(m.ids) && m.ids.length ? m.ids : [m.id]);
        const matchesInFlight = () =>
          Boolean(promptModel) &&
          toolsInFlight.size === expectedIds.size &&
          [...expectedIds].every((id) => toolsInFlight.has(id));
        if (matchesInFlight()) {
          try {
            const reply = await rpc('_session/steering', {
              sessionId: session,
              prompt: m.prompt,
              _meta: { steering: { idleBehavior: 'promptRequired' } },
            });
            injected = reply?.outcome === 'injected' && matchesInFlight();
          } catch {
            // Pi can continue from its transcript while the original MCP call is still paused.
          }
        }
        host.send({ type: 'steer_ack', id: m.id, injected });
      },

      onClose(message) {
        notifyModelWaiters();
        for (const call of calls.values()) call.reject(new Error(message || 'Connection closed'));
        calls.clear();
        for (const res of toolsInFlight.values()) res.destroy();
        toolsInFlight.clear();
        server?.closeAllConnections();
        server?.close();
      },
    };
  };
}

module.exports = {
  acceptsEvents,
  checkWindow,
  configSelector,
  createAcpAdapter,
  outputText,
  parameterValue,
  selectValues,
  tokenCount,
};
